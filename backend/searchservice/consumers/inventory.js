const {randomUUID}=require('node:crypto');const {z}=require('zod');const {InventoryError,validateEvent}=require('../services/inventoryProjection');
const legacy=z.object({id:z.uuid(),version:z.literal(1),type:z.literal('seat.availability.updated'),aggregate:z.object({type:z.literal('TRAIN_RUN'),id:z.uuid(),version:z.number().int().positive()})}).passthrough();
function createInventoryConsumer({kafka,config,projection,pool,logger}){
 const consumer=kafka.consumer({groupId:config.inventoryGroupId,allowAutoTopicCreation:false,sessionTimeout:60000,heartbeatInterval:3000,maxBytesPerPartition:2097152});
 const producer=kafka.producer({allowAutoTopicCreation:false,idempotent:true,maxInFlightRequests:1});const state={ready:false};
 consumer.on(consumer.events.GROUP_JOIN,()=>{state.ready=true;});for(const event of[consumer.events.CRASH,consumer.events.DISCONNECT])consumer.on(event,()=>{state.ready=false;});
 async function start(){await producer.connect();await consumer.connect();await consumer.subscribe({topic:config.inventoryTopic,fromBeginning:true});await consumer.run({autoCommit:false,eachMessage:async({topic,partition,message,heartbeat})=>{
  let input;const timer=setInterval(()=>heartbeat().catch(()=>{}),5000);
  try{
   try{
    if(!message.value||message.value.length>900000)throw new InventoryError('INVALID_INVENTORY_MESSAGE');
    try{input=JSON.parse(message.value.toString('utf8'));}catch{throw new InventoryError('INVALID_INVENTORY_JSON');}
    if(!input||typeof input!=='object'||Array.isArray(input))throw new InventoryError('INVALID_INVENTORY_EVENT');
    if(input.version===1){const old=legacy.safeParse(input);if(!old.success)throw new InventoryError('INVALID_LEGACY_INVENTORY_EVENT');
     // V1 contains only full-route counts. Bootstrap v2 instead of inventing
     // partial-journey counts from these older messages.
     await pool.query(`INSERT INTO processed_inventory_events(event_id,run_id,source_revision,status) VALUES($1,$2,$3,'legacy') ON CONFLICT DO NOTHING`,[input.id,input.aggregate.id,input.aggregate.version]);
    }else await projection.apply(validateEvent(input));
   }catch(error){
    if(!(error instanceof InventoryError)){const retry=new Error('Inventory projection temporarily unavailable');retry.retriable=true;throw retry;}
    const eventId=typeof input?.id==='string'&&/^[a-f0-9-]{36}$/i.test(input.id)?input.id:null;
    await producer.send({topic:config.inventoryDlqTopic,acks:-1,messages:[{key:eventId,value:JSON.stringify({id:randomUUID(),eventId,reason:error.code,source:{topic,partition,offset:message.offset},failedAt:new Date().toISOString()})}]});
    logger.error('Inventory event moved to search dead-letter topic',{eventId,reason:error.code});
   }
   await consumer.commitOffsets([{topic,partition,offset:(BigInt(message.offset)+1n).toString()}]);
  }finally{clearInterval(timer);}
 }});}
 async function stop(){state.ready=false;await consumer.stop();await consumer.disconnect();await producer.disconnect();}
 return{start,stop,state,consumer};
}
module.exports={createInventoryConsumer};
