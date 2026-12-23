const {z}=require('zod');const {verify}=require('../../shared/paymentContract');const {transition}=require('./bookings');const {createInventoryValidation}=require('../../shared/inventoryCounts');
const inventoryValidation=createInventoryValidation(z);
class EventError extends Error{constructor(code){super(code);this.code=code;}}
const schema=z.object({id:z.uuid(),version:z.literal(1),type:z.enum(['payment.succeeded','payment.failed','payment.refunded','payment.refund.failed']),occurredAt:z.iso.datetime({offset:true}),signature:z.string(),data:z.object({bookingId:z.uuid(),attemptId:z.uuid(),commandId:z.uuid(),amountPaise:z.number().int().positive(),currency:z.literal('INR'),paymentReference:z.string().min(1).max(150).nullable()}).strict()}).strict();
function createEventHandler({prisma,config,now=()=>new Date()}){
 async function payment(input){let event;try{event=schema.parse(input);if(!verify(event,config.paymentEventSecret))throw new Error();}catch{throw new EventError('INVALID_PAYMENT_EVENT');}
  return prisma.$transaction(async db=>{
   if(await db.processedEvent.findUnique({where:{eventId:event.id}}))return{status:'duplicate'};
   const value=event.data;await db.$queryRaw`SELECT id FROM bookings WHERE id=${value.bookingId}::uuid FOR UPDATE`;const row=await db.booking.findUnique({where:{id:value.bookingId}});
   if(!row||row.amountPaise!==value.amountPaise||row.currency!==value.currency||row.attemptId!==value.attemptId)throw new EventError('PAYMENT_BOOKING_MISMATCH');
   const refund=event.type.startsWith('payment.refund');if(value.commandId!==(refund?row.refundCommandId:row.paymentCommandId)||!await db.bookingOutboxEvent.findUnique({where:{id:value.commandId}}))throw new EventError('UNKNOWN_PAYMENT_COMMAND');
   if(refund&&(!value.paymentReference||row.paymentReference!==value.paymentReference))throw new EventError('REFUND_REFERENCE_MISMATCH');
   if(row.paymentReference&&value.paymentReference&&row.paymentReference!==value.paymentReference)throw new EventError('PAYMENT_REFERENCE_MISMATCH');
   if(value.paymentReference&&await db.booking.findFirst({where:{paymentReference:value.paymentReference,id:{not:row.id}}}))throw new EventError('PAYMENT_REFERENCE_ALREADY_USED');
   if(event.type==='payment.succeeded'&&!value.paymentReference)throw new EventError('MISSING_PAYMENT_REFERENCE');
   if(event.type==='payment.succeeded'&&row.paymentState!=='REFUNDED'){
    if(!['SUCCEEDED','REFUND_PENDING'].includes(row.paymentState))await transition(db,row,row.cancelRequested||['CANCELLED','FAILED','COMPENSATING','REFUND_PENDING'].includes(row.state)?'COMPENSATING':'CONFIRMING','PAYMENT_SUCCEEDED',{paymentState:'SUCCEEDED',paymentReference:value.paymentReference,nextAttemptAt:now()});
   }else if(event.type==='payment.failed'&&row.paymentState==='PENDING')await transition(db,row,'COMPENSATING','PAYMENT_FAILED',{paymentState:'FAILED',failureCode:'PAYMENT_FAILED',nextAttemptAt:now()});
   else if(event.type==='payment.refunded'&&row.paymentState==='REFUND_PENDING')await transition(db,row,'CANCELLED','REFUND_CONFIRMED',{paymentState:'REFUNDED',nextAttemptAt:now()});
   else if(event.type==='payment.refund.failed'&&row.paymentState==='REFUND_PENDING')await db.booking.update({where:{id:row.id},data:{lastError:'REFUND_RETRY_REQUIRED',nextAttemptAt:now()}});
   await db.processedEvent.create({data:{eventId:event.id,source:'PAYMENT'}});return{status:'processed'};
  });
 }
 async function inventory(input){
  if(input?.version===1)return;let event;try{event=inventoryValidation.validateEvent(input);}catch{throw new EventError('INVALID_INVENTORY_EVENT');}
  return prisma.$transaction(async db=>{
   if(await db.processedEvent.findUnique({where:{eventId:event.id}}))return{status:'duplicate'};
   if(event.data.status==='CANCELLED'){
    const rows=await db.booking.findMany({where:{runId:event.data.runId,state:{in:['RESERVING','AWAITING_PAYMENT','CONFIRMING','CONFIRMED']}}});
    for(const item of rows){await db.$queryRaw`SELECT id FROM bookings WHERE id=${item.id}::uuid FOR UPDATE`;const row=await db.booking.findUnique({where:{id:item.id}});if(['RESERVING','AWAITING_PAYMENT','CONFIRMING','CONFIRMED'].includes(row.state))await transition(db,row,'COMPENSATING','RUN_CANCELLED',{cancelRequested:true,failureCode:'RUN_CANCELLED',nextAttemptAt:now()});}
   }
   await db.processedEvent.create({data:{eventId:event.id,source:'INVENTORY'}});return{status:'processed'};
  });
 }
 return{payment,inventory};
}
module.exports={createEventHandler,EventError};
