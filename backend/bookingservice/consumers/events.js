const {randomUUID}=require('node:crypto');const {EventError}=require('../services/events');
function createConsumer({kafka,config,handler,logger}){
 const consumer=kafka.consumer({groupId:config.kafkaGroupId,allowAutoTopicCreation:false,sessionTimeout:60000,heartbeatInterval:3000,maxBytesPerPartition:2097152});const producer=kafka.producer({allowAutoTopicCreation:false,idempotent:true,maxInFlightRequests:1});const state={ready:false};
 consumer.on(consumer.events.GROUP_JOIN,()=>{state.ready=true;});for(const event of[consumer.events.CRASH,consumer.events.DISCONNECT])consumer.on(event,()=>{state.ready=false;});
 async function start(){await producer.connect();await consumer.connect();await consumer.subscribe({topics:[config.paymentEventTopic,config.inventoryTopic],fromBeginning:true});await consumer.run({autoCommit:false,eachMessage:async({topic,partition,message,heartbeat})=>{
  let input;const timer=setInterval(()=>heartbeat().catch(()=>{}),5000);
  try{
   try{
    if(!message.value||message.value.length>900000)throw new EventError('INVALID_SAGA_MESSAGE');try{input=JSON.parse(message.value.toString());}catch{throw new EventError('INVALID_SAGA_JSON');}
    if(topic===config.paymentEventTopic)await handler.payment(input);else await handler.inventory(input);
   }catch(error){
    if(!(error instanceof EventError)){const retry=new Error('Booking event processing temporarily unavailable');retry.retriable=true;throw retry;}
    const eventId=typeof input?.id==='string'&&/^[a-f0-9-]{36}$/i.test(input.id)?input.id:null;
    await producer.send({topic:config.dlqTopic,acks:-1,messages:[{key:eventId,value:JSON.stringify({id:randomUUID(),eventId,reason:error.code,source:{topic,partition,offset:message.offset},failedAt:new Date().toISOString()})}]});logger.error('Booking event moved to dead-letter topic',{eventId,reason:error.code});
   }
   await consumer.commitOffsets([{topic,partition,offset:(BigInt(message.offset)+1n).toString()}]);
  }finally{clearInterval(timer);}
 }});}
 async function stop(){state.ready=false;await consumer.stop();await consumer.disconnect();await producer.disconnect();}
 return{start,stop,state,consumer};
}
module.exports={createConsumer};
