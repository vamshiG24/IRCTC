const {createProjectionStore}=require('./projectionStore');
const {createIndexStore}=require('./indexStore');
const {createIndexer}=require('./indexer');
const {createCatalogSync}=require('./catalogSync');
const {createCatalogConsumer}=require('../consumers/catalog');
const {createSearchQueries}=require('./search');
function createRuntime({pool,elastic,kafka,config,logger}){
 const projection=createProjectionStore(pool);const indexStore=createIndexStore(elastic,config.indexPrefix);
 const indexer=createIndexer({pool,indexStore,logger});const sync=createCatalogSync({pool,projection,config,logger});
 const consumer=createCatalogConsumer({kafka,config,projection,logger});
 const state={initializing:true,synced:false};let stopIndexer;let stopSync;
 async function start(){
  await pool.query('SELECT event_id FROM processed_events LIMIT 0');
  const changed=await indexStore.ensure();if(changed)await projection.queueAll();await indexStore.markSchemaReady();state.synced=await projection.initialized();
  await consumer.start();
  stopIndexer=indexer.start(async()=>{if(state.initializing&&state.synced&&await projection.pending()===0){await indexStore.refresh();state.initializing=false;}});
  stopSync=sync.start(async()=>{state.synced=true;});
 }
 async function ready(){
  try{await pool.query('SELECT 1');await elastic.ping();return consumer.state.ready&&state.synced&&!state.initializing;}catch{return false;}
 }
 async function reindex(){await indexStore.ensure();const count=await projection.queueAll();state.initializing=true;return count;}
 async function stop(){if(stopSync)await stopSync();await consumer.stop();if(stopIndexer)await stopIndexer();}
 return{start,ready,reindex,stop,state,projection,indexStore,indexer,sync,consumer,queries:createSearchQueries(indexStore)};
}
module.exports={createRuntime};
