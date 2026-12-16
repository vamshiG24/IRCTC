const {createCatalogStore}=require('./catalog');const {createCatalogConsumer}=require('../consumers/catalog');const {createCatalogSync}=require('./catalogSync');
const {createMaterializer}=require('./materializer');const {createAvailability}=require('./availability');const {createRunService}=require('./runs');const {createOutboxPublisher}=require('./outbox');
function poll(work,logger,message,interval=1000){
 let stopped=false;let timer;let pending;
 function tick(){pending=work().catch(()=>logger.error(message)).finally(()=>{if(!stopped)timer=setTimeout(tick,interval);});}tick();
 return async()=>{stopped=true;clearTimeout(timer);await pending;};
}
function createRuntime({prisma,kafka,config,logger}){
 const projection=createCatalogStore({prisma,config});const consumer=createCatalogConsumer({kafka,config,projection,logger});const sync=createCatalogSync({prisma,config,projection,logger});
 const materializer=createMaterializer({prisma,logger});const runs=createRunService({prisma});const producer=kafka.producer({allowAutoTopicCreation:false,idempotent:true,maxInFlightRequests:1});
 const publisher=createOutboxPublisher({prisma,logger,send:(event,key)=>producer.send({topic:config.inventoryTopic,acks:-1,messages:[{key,value:JSON.stringify(event)}]})});
 const state={synced:false,initializing:true};let stopSync;const stops=[];
 async function start(){
  await prisma.$queryRaw`SELECT 1`;state.synced=await projection.initialized();await producer.connect();await consumer.start();await projection.rollWindow();
  stops.push(poll(async()=>{await materializer.run();if(state.synced&&await prisma.inventoryJob.count()===0)state.initializing=false;},logger,'Inventory initialization cycle failed'));
  stops.push(poll(()=>publisher.publishPending(),logger,'Inventory outbox cycle failed'));
  stops.push(poll(()=>runs.expire(),logger,'Inventory hold expiry cycle failed',5000));
  stops.push(poll(()=>projection.rollWindow(),logger,'Inventory date window refresh failed',3600000));
  stopSync=sync.start(async()=>{state.synced=true;});
 }
 async function ready(){try{await prisma.$queryRaw`SELECT 1`;return state.synced&&!state.initializing&&consumer.state.ready;}catch{return false;}}
 async function stop(){if(stopSync)await stopSync();for(const stop of stops)await stop();await consumer.stop();await producer.disconnect();}
 return{start,ready,stop,state,projection,materializer,publisher,consumer,availability:createAvailability({prisma}),runs};
}
module.exports={createRuntime};
