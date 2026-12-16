const {createProjectionStore}=require('./projectionStore');
const {createIndexStore}=require('./indexStore');
const {createIndexer}=require('./indexer');
const {createCatalogSync}=require('./catalogSync');
const {createCatalogConsumer}=require('../consumers/catalog');
const {createSearchQueries}=require('./search');
const {createInventoryProjection}=require('./inventoryProjection');
const {createInventoryIndex,createInventoryIndexer}=require('./inventoryIndex');
const {createInventoryConsumer}=require('../consumers/inventory');
const {createInventorySync}=require('./inventorySync');
function createRuntime({pool,elastic,kafka,config,logger}){
 const projection=createProjectionStore(pool);const indexStore=createIndexStore(elastic,config.indexPrefix);
 const indexer=createIndexer({pool,indexStore,logger});const sync=createCatalogSync({pool,projection,config,logger});
 const consumer=createCatalogConsumer({kafka,config,projection,logger});
 const inventoryProjection=createInventoryProjection(pool),inventoryIndex=createInventoryIndex(elastic,config.indexPrefix);
 const inventoryIndexer=createInventoryIndexer({pool,index:inventoryIndex,logger});
 const inventoryConsumer=createInventoryConsumer({kafka,config,projection:inventoryProjection,pool,logger});
 const inventorySync=createInventorySync({pool,projection:inventoryProjection,config,logger});
 const state={initializing:true,synced:false};let stopIndexer;let stopSync;let stopInventorySync,inventoryTimer,inventoryPending,inventoryStopped=false;
 async function start(){
  await pool.query('SELECT event_id FROM processed_events LIMIT 0');
  const changed=await indexStore.ensure();if(changed)await projection.queueAll();await indexStore.markSchemaReady();state.synced=await projection.initialized();
  if(await inventoryIndex.ensure())await inventoryProjection.queueAll();
  await consumer.start();
  await inventoryConsumer.start();
  function tick(){inventoryPending=inventoryIndexer.run().catch(()=>logger.error('Inventory indexing cycle failed')).finally(()=>{if(!inventoryStopped)inventoryTimer=setTimeout(tick,1000);});}tick();
  stopInventorySync=inventorySync.start();
  stopIndexer=indexer.start(async()=>{if(state.initializing&&state.synced&&await projection.pending()===0){await indexStore.refresh();state.initializing=false;}});
  stopSync=sync.start(async()=>{state.synced=true;});
 }
 async function ready(){
  try{await pool.query('SELECT 1');await elastic.ping();return consumer.state.ready&&state.synced&&!state.initializing;}catch{return false;}
 }
 async function reindex(){await indexStore.ensure();await inventoryIndex.ensure();const count=await projection.queueAll()+await inventoryProjection.queueAll();state.initializing=true;return count;}
 async function stop(){if(stopSync)await stopSync();if(stopInventorySync)await stopInventorySync();await consumer.stop();await inventoryConsumer.stop();inventoryStopped=true;clearTimeout(inventoryTimer);await inventoryPending;if(stopIndexer)await stopIndexer();}
 return{start,ready,reindex,stop,state,projection,indexStore,indexer,sync,consumer,inventoryProjection,inventoryIndex,inventoryIndexer,inventoryConsumer,inventorySync,queries:createSearchQueries(indexStore,{maxAgeSeconds:config.inventoryMaxAgeSeconds,online:()=>inventoryConsumer.state.ready})};
}
module.exports={createRuntime};
