const {z}=require('zod');const {createHash}=require('node:crypto');const {sign}=require('../../shared/paymentContract');
const fail=(message,statusCode)=>Object.assign(new Error(message),{statusCode});
const createBody=z.object({runId:z.uuid(),fromSequence:z.number().int().min(1).max(199),toSequence:z.number().int().min(2).max(200),classCode:z.enum(['SL','3A','2A','1A','CC','2S','EC','3E']),passengers:z.array(z.object({name:z.string().trim().min(1).max(100),age:z.number().int().min(1).max(120),gender:z.enum(['MALE','FEMALE','OTHER'])}).strict()).min(1).max(6),requestedSeatIds:z.array(z.uuid().transform(id=>id.toLowerCase())).min(1).max(6).optional()}).strict().refine(value=>value.fromSequence<value.toSequence).refine(value=>!value.requestedSeatIds||(value.requestedSeatIds.length===value.passengers.length&&new Set(value.requestedSeatIds).size===value.passengers.length),'Select one distinct seat per passenger');
async function transition(db,row,state,reason,data={}){
 if(state==='CONFIRMED'&&!row.pnr){const [value]=await db.$queryRaw`SELECT nextval('booking_pnr_sequence')::text AS pnr`;data={...data,pnr:value.pnr};}
 const next=await db.booking.update({where:{id:row.id},data:{...data,state,revision:{increment:1},attempts:0,lastError:null}});
 if(row.state!==state&&['CONFIRMED','CANCELLED'].includes(state)){
  const type=state==='CONFIRMED'?'booking.confirmed.requested':'booking.cancelled.requested';
  await db.bookingNotificationJob.upsert({where:{bookingId_type:{bookingId:row.id,type}},create:{bookingId:row.id,userId:row.userId,type,payload:{bookingId:row.id,pnr:next.pnr,state,amountPaise:next.amountPaise,currency:next.currency,classCode:next.classCode,journey:next.journey,seats:next.seats,passengerCount:next.passengers.length,paymentState:next.paymentState}},update:{}});
 }
 if(row.state!==state)await db.bookingTransition.create({data:{bookingId:row.id,fromState:row.state,toState:state,reason,revision:next.revision}});return next;
}
function publicBooking(row){return{id:row.id,pnr:row.pnr,runId:row.runId,fromSequence:row.fromSequence,toSequence:row.toSequence,classCode:row.classCode,passengers:row.passengers,state:row.state,paymentState:row.paymentState,amountPaise:row.amountPaise,currency:row.currency,journey:row.journey,seats:row.seats,holdExpiresAt:row.holdExpiresAt,deadlineAt:row.deadlineAt,cancelRequested:row.cancelRequested,failureCode:row.failureCode,revision:row.revision,createdAt:row.createdAt,updatedAt:row.updatedAt};}
async function command(db,row,type,config,now){
 const kind=type==='payment.requested'?'payment':type==='payment.refund.requested'?'refund':'cancel';
 const dedupeKey=row.id+':'+kind;const existing=await db.bookingOutboxEvent.findUnique({where:{dedupeKey}});if(existing)return existing;
 const id=kind==='payment'?row.paymentCommandId:kind==='refund'?row.refundCommandId:require('node:crypto').randomUUID();
 const event=sign({id,version:1,type,occurredAt:now.toISOString(),data:{bookingId:row.id,attemptId:row.attemptId,commandId:id,userId:row.userId,amountPaise:row.amountPaise,currency:row.currency,paymentReference:row.paymentReference,deadlineAt:kind==='payment'?(row.holdExpiresAt||row.deadlineAt).toISOString():null}},config.paymentEventSecret);
 return db.bookingOutboxEvent.create({data:{id,bookingId:row.id,dedupeKey,payload:event}});
}
function createBookings({prisma,config,now=()=>new Date()}){
 async function create(userId,key,body){z.uuid().parse(userId);z.uuid().parse(key);const value=createBody.parse(body);const hash=createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return prisma.$transaction(async db=>{
   await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${userId+':'+key},0))`;
   const existing=await db.booking.findUnique({where:{userId_idempotencyKey:{userId,idempotencyKey:key}}});if(existing){if(existing.requestHash!==hash)throw fail('Idempotency key was used for a different booking',409);return{data:publicBooking(existing),meta:{replayed:true}};}
   const row=await db.booking.create({data:{...value,userId,idempotencyKey:key,requestHash:hash,deadlineAt:new Date(+now()+config.holdSeconds*1000),nextAttemptAt:now()}});return{data:publicBooking(row),meta:{replayed:false}};
  });
 }
 async function get(userId,id){z.uuid().parse(id);const row=await prisma.booking.findFirst({where:{id,userId}});if(!row)throw fail('Booking not found',404);return{data:publicBooking(row)};}
 async function list(userId,input){const query=z.object({page:z.coerce.number().int().min(1).max(1000).default(1),limit:z.coerce.number().int().min(1).max(50).default(20)}).strict().parse(input);const rows=await prisma.booking.findMany({where:{userId},orderBy:[{createdAt:'desc'},{id:'desc'}],take:query.limit,skip:(query.page-1)*query.limit});return{data:rows.map(publicBooking),pagination:query};}
 async function cancel(userId,id,body){z.uuid().parse(id);const value=z.object({expectedRevision:z.number().int().positive()}).strict().parse(body);return prisma.$transaction(async db=>{
  await db.$queryRaw`SELECT id FROM bookings WHERE id=${id}::uuid FOR UPDATE`;const row=await db.booking.findFirst({where:{id,userId}});if(!row)throw fail('Booking not found',404);
  if(row.revision!==value.expectedRevision)throw fail('Revision conflict; fetch latest booking',409);if(['CANCELLED','FAILED'].includes(row.state))return{data:publicBooking(row)};
  if(row.state==='CONFIRMED'&&Date.parse(row.journey.boardingAt)<=+now())throw fail('This journey has already departed',409);
  const next=await transition(db,row,'COMPENSATING','USER_CANCELLED',{cancelRequested:true,failureCode:'USER_CANCELLED',nextAttemptAt:now()});return{data:publicBooking(next)};
 });}
 // Called when an account is deleted. Repeating it is safe; departed journeys are kept as history.
 async function cancelAllForUser(userId){z.uuid().parse(userId);let cancelled=0;
  const active=['RESERVING','AWAITING_PAYMENT','CONFIRMING','CONFIRMED'];const rows=await prisma.booking.findMany({where:{userId,state:{in:active}},select:{id:true}});
  for(const {id} of rows)await prisma.$transaction(async db=>{
   await db.$queryRaw`SELECT id FROM bookings WHERE id=${id}::uuid FOR UPDATE`;const row=await db.booking.findUnique({where:{id}});
   if(!active.includes(row.state)||(row.state==='CONFIRMED'&&Date.parse(row.journey.boardingAt)<=+now()))return;
   await transition(db,row,'COMPENSATING','ACCOUNT_DELETED',{cancelRequested:true,failureCode:'ACCOUNT_DELETED',nextAttemptAt:now()});cancelled++;
  },{timeout:10000});
  return{cancelled};
 }
 async function ticket(userId,id){const result=await get(userId,id);if(result.data.state!=='CONFIRMED'||!result.data.pnr)throw fail('Ticket is available only for a confirmed booking',409);return{demo:true,message:'IRCTC Demo ticket. Not valid for travel.',data:result.data};}
 return{create,get,list,cancel,cancelAllForUser,ticket};
}
module.exports={createBookings,transition,command,publicBooking,fail};
