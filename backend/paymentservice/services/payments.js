const {randomUUID}=require('node:crypto');const {z}=require('zod');const {verify,sign}=require('../../shared/paymentContract');const {createProvider,verifyCheckout:verifyCheckoutSignature}=require('./provider');
class PaymentError extends Error{constructor(code){super(code);this.code=code;}}
const command=z.object({id:z.uuid(),version:z.literal(1),type:z.enum(['payment.requested','payment.cancel.requested','payment.refund.requested']),occurredAt:z.iso.datetime({offset:true}),signature:z.string(),data:z.object({bookingId:z.uuid(),attemptId:z.uuid(),commandId:z.uuid(),userId:z.uuid(),amountPaise:z.number().int().min(100).max(2147483647),currency:z.literal('INR'),paymentReference:z.string().nullable(),deadlineAt:z.iso.datetime({offset:true}).nullable()}).strict()}).strict();
function createPayments({prisma,config,provider=createProvider(config),now=()=>new Date()}){
 async function emit(db,row,type){const dedupeKey=row.attemptId+':'+type;const id=randomUUID();const event=sign({id,version:1,type,occurredAt:now().toISOString(),data:{bookingId:row.bookingId,attemptId:row.attemptId,commandId:type.startsWith('payment.refund')?row.refundCommandId:row.commandId,amountPaise:row.amountPaise,currency:row.currency,paymentReference:row.paymentReference}},config.paymentEventSecret);await db.paymentOutbox.upsert({where:{dedupeKey},create:{id,dedupeKey,bookingId:row.bookingId,payload:event},update:{}});}
 async function handle(input){let event;try{event=command.parse(input);if(event.id!==event.data.commandId||!verify(event,config.paymentEventSecret))throw new Error();}catch{throw new PaymentError('INVALID_PAYMENT_COMMAND');}
  return prisma.$transaction(async db=>{const value=event.data;await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${value.bookingId},0))`;if(await db.paymentInbox.findUnique({where:{id:event.id}}))return;
   let row=await db.payment.findUnique({where:{bookingId:value.bookingId}});
   if(row&&row.mode!==config.mode)throw new Error('Payment mode differs from its persisted adapter');
   if(row&&(row.attemptId!==value.attemptId||row.userId!==value.userId||row.amountPaise!==value.amountPaise||row.currency!==value.currency))throw new PaymentError('PAYMENT_COMMAND_CONFLICT');
   if(event.type==='payment.requested'){
    if(!value.deadlineAt)throw new PaymentError('MISSING_PAYMENT_DEADLINE');
    if(!row){const cancelled=Boolean(await db.paymentInbox.findFirst({where:{bookingId:value.bookingId,type:'payment.cancel.requested'}}));row=await db.payment.create({data:{attemptId:value.attemptId,bookingId:value.bookingId,userId:value.userId,commandId:event.id,amountPaise:value.amountPaise,currency:value.currency,deadlineAt:new Date(value.deadlineAt),mode:config.mode,cancelled}});}
    else if(row.commandId!==event.id)throw new PaymentError('PAYMENT_ATTEMPT_ALREADY_EXISTS');
   }else if(event.type==='payment.cancel.requested'){if(row)await db.payment.update({where:{attemptId:row.attemptId},data:{cancelled:true,nextAttemptAt:now()}});}
   else{if(!row||!row.paymentReference||row.paymentReference!==value.paymentReference||!['PAID','REFUND_PENDING','REFUND_PAUSED','REFUNDED'].includes(row.status))throw new PaymentError('REFUND_PAYMENT_MISMATCH');if(row.refundCommandId&&row.refundCommandId!==event.id)throw new PaymentError('REFUND_ALREADY_REQUESTED');await db.payment.update({where:{attemptId:row.attemptId},data:{refundCommandId:event.id,status:['REFUNDED','REFUND_PAUSED'].includes(row.status)?row.status:'REFUND_PENDING',nextAttemptAt:now()}});}
   await db.paymentInbox.create({data:{id:event.id,bookingId:value.bookingId,type:event.type}});
  });
 }
 async function captured(db,row,reference){if(row.paymentReference&&row.paymentReference!==reference)throw new PaymentError('MULTIPLE_CAPTURE_REFERENCES');if(['PAID','REFUND_PENDING','REFUND_PAUSED','REFUNDED'].includes(row.status))return;const paid=await db.payment.update({where:{attemptId:row.attemptId},data:{status:'PAID',paymentReference:reference}});await emit(db,paid,'payment.succeeded');}
 async function setRefundPaused(id,paused){
  z.uuid().parse(id);z.boolean().parse(paused);
  return prisma.$transaction(async db=>{
   await db.$queryRaw`SELECT attempt_id FROM payments WHERE booking_id=${id}::uuid FOR UPDATE`;
   const row=await db.payment.findUnique({where:{bookingId:id}});
   if(!row)throw Object.assign(new Error('Payment not found'),{statusCode:404});
   if(!['REFUND_PENDING','REFUND_PAUSED'].includes(row.status))throw Object.assign(new Error('Only a pending refund can be paused or resumed'),{statusCode:409});
   const status=paused?'REFUND_PAUSED':'REFUND_PENDING';
   if(row.status!==status)await db.payment.update({where:{attemptId:row.attemptId},data:{status,lastError:paused?'REFUND_PAUSED_BY_OPERATOR':null,nextAttemptAt:now()}});
   return{bookingId:id,status};
  });
 }
 async function simulate(userId,id,outcome){if(config.mode!=='MOCK')throw Object.assign(new Error('Mock payments disabled'),{statusCode:404});z.uuid().parse(id);z.enum(['success','failure']).parse(outcome);
  return prisma.$transaction(async db=>{await db.$queryRaw`SELECT attempt_id FROM payments WHERE booking_id=${id}::uuid FOR UPDATE`;const row=await db.payment.findFirst({where:{bookingId:id,userId}});if(!row)throw Object.assign(new Error('Payment not found'),{statusCode:404});if(row.mode!=='MOCK'||row.status!=='READY'||row.cancelled||row.deadlineAt<=now())throw Object.assign(new Error('Payment is not payable'),{statusCode:409});if(outcome==='success')await captured(db,row,'pay_mock_'+row.attemptId);else{const failed=await db.payment.update({where:{attemptId:row.attemptId},data:{status:'FAILED'}});await emit(db,failed,'payment.failed');}return{simulated:true,mode:'MOCK'};});
 }
 // Both verified provider paths serialize on this same payment row and use captured().
 async function acceptProviderPayment(payment,paymentId,{inboxId,type,bookingId,userId}){
  if(!payment.order_id)throw new Error('Missing provider order');
  return prisma.$transaction(async db=>{
   await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${inboxId},0))`;
   await db.$queryRaw`SELECT attempt_id FROM payments WHERE order_id=${payment.order_id} FOR UPDATE`;
   const row=await db.payment.findUnique({where:{orderId:payment.order_id}});
   if(!row)throw new Error('Provider order needs reconciliation');
   if(bookingId&&(row.bookingId!==bookingId||row.userId!==userId))throw Object.assign(new Error('Payment does not match this booking'),{statusCode:409});
   if(row.mode!=='RAZORPAY_TEST')throw new PaymentError('PROVIDER_MODE_MISMATCH');
   if(payment.id!==paymentId||payment.amount!==row.amountPaise||payment.currency!==row.currency)throw new PaymentError('PROVIDER_AMOUNT_MISMATCH');
   const known=await db.paymentInbox.findUnique({where:{id:inboxId}});
   if(!known&&payment.status==='captured'&&payment.captured===true)await captured(db,row,payment.id);
   // Pending callbacks remain retryable with the same signature after capture.
   if(!known&&(type==='razorpay.webhook'||(payment.status==='captured'&&payment.captured===true)))await db.paymentInbox.create({data:{id:inboxId,bookingId:row.bookingId,type}});
   const current=await db.payment.findUnique({where:{attemptId:row.attemptId}});
   return{verified:['PAID','REFUND_PENDING','REFUND_PAUSED','REFUNDED'].includes(current.status)&&current.paymentReference===paymentId,status:current.status};
  });
 }
 async function verifyCheckout(userId,id,body){
  if(config.mode!=='RAZORPAY_TEST')throw Object.assign(new Error('Razorpay checkout verification is disabled'),{statusCode:404});
  z.uuid().parse(id);z.uuid().parse(userId);
  const value=z.object({razorpay_order_id:z.string().regex(/^order_[a-zA-Z0-9]+$/).max(100),razorpay_payment_id:z.string().regex(/^pay_[a-zA-Z0-9]+$/).max(100),razorpay_signature:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(body);
  const row=await prisma.payment.findFirst({where:{bookingId:id,userId}});
  if(!row)throw Object.assign(new Error('Payment not found'),{statusCode:404});
  if(row.mode!=='RAZORPAY_TEST'||!row.orderId||row.orderId!==value.razorpay_order_id)throw Object.assign(new Error('Payment order does not match this booking'),{statusCode:409});
  if(!verifyCheckoutSignature(row.orderId,value.razorpay_payment_id,value.razorpay_signature,config.keySecret))throw Object.assign(new Error('Invalid checkout signature'),{statusCode:400});
  if(row.paymentReference&&row.paymentReference!==value.razorpay_payment_id)throw Object.assign(new Error('A different payment was already recorded for this booking'),{statusCode:409});
  if(['PAID','REFUND_PENDING','REFUND_PAUSED','REFUNDED'].includes(row.status))return{verified:true,status:row.status};
  const payment=await provider.payment(value.razorpay_payment_id);
  // Bind fetched evidence to the server-owned order before opening the transaction.
  if(payment.order_id!==row.orderId)throw Object.assign(new Error('Provider payment belongs to a different order'),{statusCode:409});
  return acceptProviderPayment(payment,value.razorpay_payment_id,{bookingId:id,userId,inboxId:'callback:'+value.razorpay_payment_id,type:'razorpay.callback'});
 }
 async function webhook(input,eventId){const paymentId=input.payload?.payment?.entity?.id;if(!paymentId)return;if(!/^[a-zA-Z0-9_-]{1,120}$/.test(eventId||''))throw Object.assign(new Error('Invalid provider event ID'),{statusCode:400});const inboxId='webhook:'+eventId;if(await prisma.paymentInbox.findUnique({where:{id:inboxId}}))return;return acceptProviderPayment(await provider.payment(paymentId),paymentId,{inboxId,type:'razorpay.webhook'});}
 async function reconcile(attemptId,orderId){if(config.mode!=='RAZORPAY_TEST')throw Object.assign(new Error('Test provider disabled'),{statusCode:404});z.uuid().parse(attemptId);z.string().regex(/^order_[a-zA-Z0-9]+$/).parse(orderId);const order=await provider.getOrder(orderId);return prisma.$transaction(async db=>{await db.$queryRaw`SELECT attempt_id FROM payments WHERE attempt_id=${attemptId}::uuid FOR UPDATE`;const row=await db.payment.findUnique({where:{attemptId}});if(!row||row.mode!=='RAZORPAY_TEST'||!['CREATING','RECONCILIATION_REQUIRED'].includes(row.status))throw Object.assign(new Error('No ambiguous order to reconcile'),{statusCode:409});if(order.receipt!==row.attemptId||order.amount!==row.amountPaise||order.currency!==row.currency||order.notes?.bookingId!==row.bookingId)throw Object.assign(new Error('Order does not match booking'),{statusCode:409});await db.payment.update({where:{attemptId},data:{orderId,status:'READY',lastError:null,nextAttemptAt:now()}});return{reconciled:true};});}
 async function run(){const row=await prisma.payment.findFirst({where:{mode:config.mode,status:{in:['NEW','CREATING','READY','REFUND_PENDING']},nextAttemptAt:{lte:now()}},orderBy:{nextAttemptAt:'asc'}});if(!row)return;
  if(row.status==='NEW'){
   const claimed=await prisma.$transaction(async db=>{await db.$queryRaw`SELECT attempt_id FROM payments WHERE attempt_id=${row.attemptId}::uuid FOR UPDATE`;const current=await db.payment.findUnique({where:{attemptId:row.attemptId}});if(current.status!=='NEW')return false;if(current.cancelled||current.deadlineAt<=now()){const failed=await db.payment.update({where:{attemptId:row.attemptId},data:{status:'FAILED'}});await emit(db,failed,'payment.failed');return false;}await db.payment.update({where:{attemptId:row.attemptId},data:config.mode==='MOCK'?{status:'READY',orderId:'order_mock_'+row.attemptId,nextAttemptAt:new Date(+now()+30000)}:{status:'CREATING',nextAttemptAt:new Date(+now()+60000)}});return true;});
   if(claimed&&config.mode==='RAZORPAY_TEST'){try{const order=await provider.order(row);if(!order.id||order.receipt!==row.attemptId||order.amount!==row.amountPaise||order.currency!==row.currency)throw new Error();await prisma.payment.updateMany({where:{attemptId:row.attemptId,status:'CREATING'},data:{orderId:order.id,status:'READY',nextAttemptAt:now()}});}catch{await prisma.payment.updateMany({where:{attemptId:row.attemptId,status:'CREATING'},data:{status:'RECONCILIATION_REQUIRED',lastError:'ORDER_CREATE_UNKNOWN'}});}}
  }else if(row.status==='CREATING'){await prisma.payment.updateMany({where:{attemptId:row.attemptId,status:'CREATING',nextAttemptAt:{lte:now()}},data:{status:'RECONCILIATION_REQUIRED',lastError:'ORDER_CREATE_UNKNOWN'}});}
  else if(row.status==='READY'){await prisma.$transaction(async db=>{await db.$queryRaw`SELECT attempt_id FROM payments WHERE attempt_id=${row.attemptId}::uuid FOR UPDATE`;const current=await db.payment.findUnique({where:{attemptId:row.attemptId}});if(current.status!=='READY')return;if(current.cancelled||current.deadlineAt<=now()){const failed=await db.payment.update({where:{attemptId:row.attemptId},data:{status:'FAILED'}});await emit(db,failed,'payment.failed');}else await db.payment.update({where:{attemptId:row.attemptId},data:{nextAttemptAt:new Date(+now()+30000)}});});}
  else if(row.status==='REFUND_PENDING'){try{const result=config.mode==='MOCK'?{id:'rfnd_mock_'+row.refundCommandId,status:'processed',amount:row.amountPaise,payment_id:row.paymentReference}:row.refundId?await provider.refundStatus(row.refundId):await provider.refund(row);if(!result.id||result.amount!==row.amountPaise||result.payment_id!==row.paymentReference||result.status==='failed')throw new Error();await prisma.$transaction(async db=>{await db.$queryRaw`SELECT attempt_id FROM payments WHERE attempt_id=${row.attemptId}::uuid FOR UPDATE`;const current=await db.payment.findUnique({where:{attemptId:row.attemptId}});if(!['REFUND_PENDING','REFUND_PAUSED'].includes(current.status))return;const updated=await db.payment.update({where:{attemptId:row.attemptId},data:{refundId:result.id,status:result.status==='processed'?'REFUNDED':current.status,nextAttemptAt:new Date(+now()+5000)}});if(updated.status==='REFUNDED')await emit(db,updated,'payment.refunded');});}catch{await prisma.payment.updateMany({where:{attemptId:row.attemptId,status:'REFUND_PENDING'},data:{attempts:{increment:1},nextAttemptAt:new Date(+now()+5000),lastError:'REFUND_RETRY'}});}}
 }
 async function get(userId,id){z.uuid().parse(id);const row=await prisma.payment.findFirst({where:{bookingId:id,userId}});if(!row)throw Object.assign(new Error('Payment not found'),{statusCode:404});return{bookingId:id,mode:row.mode,status:row.status,amountPaise:row.amountPaise,currency:row.currency,orderId:row.orderId,keyId:config.mode==='RAZORPAY_TEST'?config.keyId:null,deadlineAt:row.deadlineAt};}
 return{handle,simulate,webhook,verifyCheckout,setRefundPaused,reconcile,run,get};
}
module.exports={createPayments,PaymentError};
