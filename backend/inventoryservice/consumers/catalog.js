const {randomUUID}=require('node:crypto');
const {validateEvent,CatalogError}=require('../services/catalogValidation');
function createCatalogConsumer({kafka,config,projection,logger}){
 const consumer=kafka.consumer({groupId:config.kafkaGroupId,allowAutoTopicCreation:false,sessionTimeout:60000,heartbeatInterval:3000,maxBytesPerPartition:2097152});
 const producer=kafka.producer({allowAutoTopicCreation:false,idempotent:true,maxInFlightRequests:1});
 const state={ready:false};
 consumer.on(consumer.events.GROUP_JOIN,()=>{state.ready=true;});
 consumer.on(consumer.events.CRASH,()=>{state.ready=false;logger.error('Inventory catalogue consumer crashed; pending offsets will be retried');});
 consumer.on(consumer.events.DISCONNECT,()=>{state.ready=false;});
 async function start(){
  await producer.connect();await consumer.connect();await consumer.subscribe({topic:config.catalogTopic,fromBeginning:true});
  await consumer.run({autoCommit:false,eachMessage:async({topic,partition,message,heartbeat})=>{
   let input;const timer=setInterval(()=>heartbeat().catch(()=>{}),5000);
   try{
    try{
     if(!message.value||message.value.length>900000)throw new CatalogError('INVALID_CATALOG_MESSAGE');
     try{input=JSON.parse(message.value.toString('utf8'));}catch{throw new CatalogError('INVALID_CATALOG_JSON');}
     await projection.apply(validateEvent(input));
    }catch(error){
     if(!(error instanceof CatalogError)){const retry=new Error('Inventory projection temporarily unavailable');retry.retriable=true;throw retry;}
     const eventId=typeof input?.id==='string'&&/^[a-f0-9-]{36}$/i.test(input.id)?input.id:null;
     const record={id:randomUUID(),eventId,reason:error.code,source:{topic,partition,offset:message.offset},failedAt:new Date().toISOString()};
     await producer.send({topic:config.dlqTopic,acks:-1,messages:[{key:eventId,value:JSON.stringify(record)}]});
     logger.error('Catalogue event moved to inventory dead-letter topic',{eventId,reason:error.code});
    }
    // Dated inventory work is durable before the Kafka offset is committed.
    await consumer.commitOffsets([{topic,partition,offset:(BigInt(message.offset)+1n).toString()}]);
   }finally{clearInterval(timer);}
  }});
 }
 async function stop(){state.ready=false;await consumer.stop();await consumer.disconnect();await producer.disconnect();}
 return{start,stop,state,consumer};
}
module.exports={createCatalogConsumer};
