const {z}=require('zod');const {Prisma}=require('@prisma/client');const {createHash}=require('node:crypto');const {catalogLock}=require('./catalog');const {recordAvailability}=require('./outbox');const {fail}=require('./availability');
const input=z.object({userId:z.uuid(),runId:z.uuid(),fromSequence:z.number().int().min(1).max(199),toSequence:z.number().int().min(2).max(200),classCode:z.enum(['SL','3A','2A','1A','CC','2S','EC','3E']),quantity:z.number().int().min(1).max(6),deadlineAt:z.iso.datetime({offset:true}),requestedSeatIds:z.array(z.uuid().transform(id=>id.toLowerCase())).min(1).max(6).optional()}).strict().refine(value=>value.toSequence>value.fromSequence).refine(value=>!value.requestedSeatIds||(value.requestedSeatIds.length===value.quantity&&new Set(value.requestedSeatIds).size===value.quantity),'Select one distinct seat per passenger');
const owner=z.object({userId:z.uuid()}).strict();
function createHoldService({prisma,holdSeconds=300,now=()=>new Date()}){
 const view=hold=>({holdId:hold.bookingId,status:hold.status,expiresAt:hold.expiresAt,snapshot:hold.snapshot});
 async function lock(db,id){await catalogLock(db);await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${id},0))`;}
 async function runLock(db,id){await db.$queryRaw`SELECT id FROM train_runs WHERE id=${id}::uuid FOR UPDATE`;return db.trainRun.findUnique({where:{id}});}
 async function expireRun(db,runId){
  const due=await db.seatAllocation.findMany({where:{runId,status:'HELD',expiresAt:{lte:now()}},select:{bookingId:true}});if(!due.length)return false;
  await db.seatAllocation.updateMany({where:{runId,status:'HELD',expiresAt:{lte:now()}},data:{status:'EXPIRED'}});
  await db.inventoryHold.updateMany({where:{bookingId:{in:due.map(row=>row.bookingId).filter(Boolean)},status:'HELD'},data:{status:'EXPIRED'}});return true;
 }
 async function changed(db,runId,reason){const run=await db.trainRun.update({where:{id:runId},data:{revision:{increment:1}}});await recordAvailability(db,run,reason,now());}
 async function create(id,body){z.uuid().parse(id);const value=input.parse(body);const hash=createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return prisma.$transaction(async db=>{
   await lock(db,id);const known=await db.inventoryHold.findUnique({where:{bookingId:id}});
   if(known){if(known.userId!==value.userId||(known.requestHash&&known.requestHash!==hash))throw fail('Hold request identity conflict',409);return view(known);}
   const run=await runLock(db,value.runId);if(!run)throw fail('Train run not found',404);
   const stops=await db.runStop.findMany({where:{runId:run.id,sequence:{in:[value.fromSequence,value.toSequence]}},orderBy:{sequence:'asc'}});
   if(stops.length!==2||!stops[0].departureAt||!stops[1].arrivalAt)throw fail('Invalid journey segment',400);
   if(await db.inventoryJob.findUnique({where:{scheduleId_originDate:{scheduleId:run.scheduleId,originDate:run.originDate}}}))throw fail('Inventory update pending',503);
   const expiresAt=new Date(Math.min(+now()+holdSeconds*1000,Date.parse(value.deadlineAt),+stops[0].departureAt));
   const expired=await expireRun(db,run.id);
   let seats=[];
   const seatFilter=value.requestedSeatIds?Prisma.sql`AND s.id IN (${Prisma.join(value.requestedSeatIds.map(id=>Prisma.sql`${id}::uuid`))})`:Prisma.empty;
   if(run.status==='OPEN'&&expiresAt>now())seats=await db.$queryRaw`SELECT s.id,s.coach_code,s.seat_number,s.seat_type FROM seat_inventory s JOIN run_coaches c ON c.run_id=s.run_id AND c.coach_code=s.coach_code
    WHERE s.run_id=${run.id}::uuid AND s.is_bookable AND c.class_code=${value.classCode} ${seatFilter} AND NOT EXISTS(SELECT 1 FROM seat_allocations a WHERE a.seat_id=s.id AND a.status IN ('HELD','BOOKED') AND a.from_sequence<${value.toSequence} AND a.to_sequence>${value.fromSequence})
    ORDER BY c.position,s.seat_number,s.id LIMIT ${value.quantity} FOR UPDATE OF s SKIP LOCKED`;
   if(seats.length!==value.quantity){
    const rejected=await db.inventoryHold.create({data:{bookingId:id,userId:value.userId,runId:run.id,requestHash:hash,status:'REJECTED',snapshot:{reason:run.status!=='OPEN'?'RUN_UNAVAILABLE':expiresAt<=now()?'HOLD_DEADLINE':value.requestedSeatIds?'SELECTED_SEATS_UNAVAILABLE':'SEATS_UNAVAILABLE'}}});if(expired)await changed(db,run.id,'HOLDS_EXPIRED');return view(rejected);
   }
   if(value.requestedSeatIds){const byId=new Map(seats.map(seat=>[seat.id,seat]));seats=value.requestedSeatIds.map(id=>byId.get(id));}
   const snapshot={runId:run.id,scheduleId:run.scheduleId,originDate:run.originDate.toISOString().slice(0,10),trainNumber:run.trainNumber,classCode:value.classCode,fromSequence:value.fromSequence,toSequence:value.toSequence,boardingAt:stops[0].departureAt.toISOString(),arrivalAt:stops[1].arrivalAt.toISOString(),fromCode:stops[0].code,toCode:stops[1].code,distanceMeters:stops[1].distanceMeters-stops[0].distanceMeters,seats:seats.map((seat,index)=>({seatId:seat.id,coachCode:seat.coach_code,seatNumber:seat.seat_number,seatType:seat.seat_type,passengerIndex:index}))};
   const hold=await db.inventoryHold.create({data:{bookingId:id,userId:value.userId,runId:run.id,requestHash:hash,status:'HELD',expiresAt,snapshot}});
   await db.seatAllocation.createMany({data:seats.map(seat=>({runId:run.id,seatId:seat.id,fromSequence:value.fromSequence,toSequence:value.toSequence,userId:value.userId,bookingId:id,status:'HELD',expiresAt}))});await changed(db,run.id,'SEATS_HELD');return view(hold);
  },{timeout:30000,maxWait:10000});
 }
 async function operate(id,body,action){z.uuid().parse(id);const {userId}=owner.parse(body);
  return prisma.$transaction(async db=>{
   await lock(db,id);let hold=await db.inventoryHold.findUnique({where:{bookingId:id}});
   if(!hold){if(action==='release')return view(await db.inventoryHold.create({data:{bookingId:id,userId,status:'RELEASED'}}));throw fail('Hold not found',404);}
   if(hold.userId!==userId)throw fail('Hold owner conflict',409);
   const run=hold.runId?await runLock(db,hold.runId):null;
   if(action==='release'){
    const count=await db.seatAllocation.updateMany({where:{bookingId:id,status:{in:['HELD','BOOKED']}},data:{status:'RELEASED'}});hold=await db.inventoryHold.update({where:{bookingId:id},data:{status:'RELEASED'}});if(count.count)await changed(db,run.id,'SEATS_RELEASED');return view(hold);
   }
   if(hold.status==='CONFIRMED'){if(run.status!=='OPEN')return{...view(hold),status:'RUN_UNAVAILABLE'};return view(hold);}
   if(hold.status!=='HELD')return view(hold);
   if(hold.expiresAt<=now()){
    await db.seatAllocation.updateMany({where:{bookingId:id,status:'HELD'},data:{status:'EXPIRED'}});hold=await db.inventoryHold.update({where:{bookingId:id},data:{status:'EXPIRED'}});await changed(db,run.id,'HOLDS_EXPIRED');return view(hold);
   }
   if(run.status!=='OPEN'||await db.inventoryJob.findUnique({where:{scheduleId_originDate:{scheduleId:run.scheduleId,originDate:run.originDate}}}))return{...view(hold),status:'RUN_UNAVAILABLE'};
   const expected=hold.snapshot.seats.length;const allocations=await db.seatAllocation.updateMany({where:{bookingId:id,status:'HELD',expiresAt:{gt:now()}},data:{status:'BOOKED',expiresAt:null}});if(allocations.count!==expected)throw fail('Hold allocation conflict',409);
   hold=await db.inventoryHold.update({where:{bookingId:id},data:{status:'CONFIRMED'}});await changed(db,run.id,'SEATS_BOOKED');return view(hold);
  },{timeout:30000,maxWait:10000});
 }
 async function get(id,userId){z.uuid().parse(id);z.uuid().parse(userId);const hold=await prisma.inventoryHold.findUnique({where:{bookingId:id}});if(!hold||hold.userId!==userId)throw fail('Hold not found',404);return view(hold);}
 return{create,get,confirm:(id,body)=>operate(id,body,'confirm'),release:(id,body)=>operate(id,body,'release')};
}
module.exports={createHoldService};
