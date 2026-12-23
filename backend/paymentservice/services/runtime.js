const {createPayments}=require('./payments');
const {createConsumer}=require('./consumer');
function createRuntime({prisma,kafka,config,logger}){
 const payments=createPayments({prisma,config});const consumer=createConsumer({kafka,config,logger,handler:payments});
 const producer=kafka.producer({allowAutoTopicCreation:false,idempotent:true,maxInFlightRequests:1});let stopped=false,timer,pending;
 async function publish(){await prisma.$transaction(async db=>{const [row]=await db.$queryRaw`SELECT * FROM payment_outbox WHERE published_at IS NULL AND next_attempt_at<=now() ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED`;if(!row)return;try{await producer.send({topic:config.eventTopic,acks:-1,messages:[{key:row.booking_id,value:JSON.stringify(row.payload)}]});await db.paymentOutbox.update({where:{id:row.id},data:{publishedAt:new Date()}});}catch{await db.paymentOutbox.update({where:{id:row.id},data:{attempts:{increment:1},nextAttemptAt:new Date(Date.now()+5000)}});}},{timeout:25000});}
 function tick(){pending=Promise.allSettled([payments.run(),publish()]).then(results=>{if(results.some(r=>r.status==='rejected'))logger.error('Payment background cycle will be retried');}).finally(()=>{if(!stopped)timer=setTimeout(tick,500);});}
 async function start(){if(!config.paymentEventSecret||config.paymentEventSecret.length<32)throw new Error('Configure payment event secret');await prisma.$queryRaw`SELECT attempt_id FROM payments LIMIT 0`;await producer.connect();await consumer.start();tick();}
 async function stop(){stopped=true;clearTimeout(timer);await pending;await consumer.stop();await producer.disconnect();}
 async function ready(){try{await prisma.$queryRaw`SELECT 1`;return consumer.state.ready;}catch{return false;}}
 return{payments,start,stop,ready,publish,consumer};
}
module.exports={createRuntime};
