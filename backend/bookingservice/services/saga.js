const {transition,command}=require('./bookings');
const {quoteFare}=require('./fares');
function createSaga({prisma,inventory,config,logger,now=()=>new Date()}){
 async function compensate(db,row){
  const released=await inventory.release(row.id,row.userId);if(released.status!=='RELEASED')throw new Error('Release not acknowledged');
  if(['SUCCEEDED','REFUND_PENDING'].includes(row.paymentState)){
   await command(db,row,'payment.refund.requested',config,now());return transition(db,row,'REFUND_PENDING','REFUND_REQUIRED',{paymentState:'REFUND_PENDING',nextAttemptAt:new Date(+now()+5000)});
  }
  if(row.paymentState==='PENDING')await command(db,row,'payment.cancel.requested',config,now());
  return transition(db,row,row.paymentState==='NOT_REQUESTED'&&!row.cancelRequested?'FAILED':'CANCELLED',row.failureCode||'ROLLED_BACK',{nextAttemptAt:now()});
 }
 async function step(db,row){
  if(row.cancelRequested&&!['COMPENSATING','REFUND_PENDING'].includes(row.state))row=await transition(db,row,'COMPENSATING','CANCELLATION_REQUESTED');
  if(row.state==='RESERVING'){
   if(row.deadlineAt<=now()){row=await transition(db,row,'COMPENSATING','HOLD_TIMEOUT',{failureCode:'HOLD_TIMEOUT'});return row;}
   let hold;
   try{hold=await inventory.hold(row.id,{userId:row.userId,runId:row.runId,fromSequence:row.fromSequence,toSequence:row.toSequence,classCode:row.classCode,quantity:row.passengers.length,deadlineAt:row.deadlineAt.toISOString(),...(row.requestedSeatIds?.length?{requestedSeatIds:row.requestedSeatIds}:{})});}
   catch(error){if(error.statusCode>=400&&error.statusCode<500){row=await transition(db,row,'COMPENSATING','HOLD_REJECTED',{failureCode:'HOLD_REJECTED'});return row;}throw error;}
   if(hold.status!=='HELD'||Date.parse(hold.expiresAt)<=+now()){row=await transition(db,row,'COMPENSATING','HOLD_REJECTED',{failureCode:hold.snapshot?.reason||'HOLD_REJECTED'});return row;}
   const snapshot=hold.snapshot;
   if(snapshot.runId!==row.runId||snapshot.classCode!==row.classCode||snapshot.fromSequence!==row.fromSequence||snapshot.toSequence!==row.toSequence||snapshot.seats.length!==row.passengers.length)throw new Error('Inventory hold mismatch');
   if(row.requestedSeatIds?.length&&snapshot.seats.some((seat,index)=>seat.seatId!==row.requestedSeatIds[index]||seat.passengerIndex!==index))throw new Error('Inventory selected-seat mismatch');
   const quote=await quoteFare(db,row.classCode,snapshot.distanceMeters,row.passengers.length,now());
   if(!quote){row=await transition(db,row,'COMPENSATING','FARE_NOT_CONFIGURED',{failureCode:'FARE_NOT_CONFIGURED'});return row;}
   const amount=quote.amountPaise;
   const {seats,...journey}=snapshot;
   row=await transition(db,row,'AWAITING_PAYMENT','SEATS_HELD',{amountPaise:amount,journey:{...journey,fare:quote},seats,holdExpiresAt:new Date(hold.expiresAt),paymentState:'PENDING',nextAttemptAt:new Date(+now()+2000)});
   await command(db,row,'payment.requested',config,now());return row;
  }
  if(row.state==='AWAITING_PAYMENT'){
   if(row.holdExpiresAt<=now()||row.deadlineAt<=now()){row=await transition(db,row,'COMPENSATING','PAYMENT_TIMEOUT',{failureCode:'PAYMENT_TIMEOUT'});return row;}
   return db.booking.update({where:{id:row.id},data:{nextAttemptAt:new Date(+now()+2000)}});
  }
  if(row.state==='CONFIRMING'){
   let hold;
   try{hold=await inventory.confirm(row.id,row.userId);}catch(error){if(error.statusCode>=400&&error.statusCode<500){row=await transition(db,row,'COMPENSATING','CONFIRM_REJECTED',{failureCode:'CONFIRM_REJECTED'});return row;}throw error;}
   if(hold.status==='CONFIRMED')return transition(db,row,'CONFIRMED','INVENTORY_CONFIRMED',{nextAttemptAt:now()});
   row=await transition(db,row,'COMPENSATING','CONFIRM_REJECTED',{failureCode:'CONFIRM_REJECTED'});return row;
  }
  if(row.state==='COMPENSATING')return compensate(db,row);
  if(row.state==='REFUND_PENDING'){
   if(row.paymentState==='REFUNDED')return transition(db,row,'CANCELLED','REFUND_CONFIRMED',{nextAttemptAt:now()});
   const refund=await command(db,row,'payment.refund.requested',config,now());
   if(refund.publishedAt&&+now()-+refund.publishedAt>30000)await db.bookingOutboxEvent.update({where:{id:refund.id},data:{publishedAt:null,nextAttemptAt:now()}});
   return db.booking.update({where:{id:row.id},data:{nextAttemptAt:new Date(+now()+5000)}});
  }
 }
 async function run({limit=10,bookingId=null}={}){let count=0;
  for(let n=0;n<limit;n++){
   const done=await prisma.$transaction(async db=>{
    const [found]=await db.$queryRaw`SELECT id FROM bookings WHERE state NOT IN ('CONFIRMED','CANCELLED','FAILED') AND next_attempt_at<=${now()} AND (${bookingId}::uuid IS NULL OR id=${bookingId}::uuid) ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED`;if(!found)return false;
    const row=await db.booking.findUnique({where:{id:found.id}});await db.$executeRawUnsafe('SAVEPOINT booking_step');
    try{await step(db,row);}catch(error){
     await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT booking_step');const attempts=row.attempts+1;
     await db.booking.update({where:{id:row.id},data:{attempts,lastError:error.code==='EOPENBREAKER'?'INVENTORY_CIRCUIT_OPEN':'STEP_RETRY',nextAttemptAt:new Date(+now()+Math.min(30000,500*2**Math.min(attempts,6)))}});logger.warn('Booking saga step will be retried',{bookingId:row.id,state:row.state,attempts});
    }return true;
   },{timeout:30000,maxWait:10000});if(!done)break;count++;
  }return count;
 }
 return{run};
}
module.exports={createSaga};
