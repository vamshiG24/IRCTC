const {documentFor}=require('./documents');
function createIndexer({pool,indexStore,logger}){
 async function run({limit=20}={}){
  let processed=0;
  for(let index=0;index<limit;index++){
   const client=await pool.connect();
   try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const {rows:[job]}=await client.query('SELECT * FROM index_jobs WHERE next_attempt_at<=NOW() ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED');
    if(!job){await client.query('COMMIT');break;}
    try{
     const {rows:[entity]}=await client.query('SELECT * FROM catalog_entities WHERE entity_type=$1 AND entity_id=$2',[job.entity_type,job.entity_id]);
     await indexStore.write(job.entity_type,job.entity_id,await documentFor(client,entity));
    }catch{
     const attempts=job.attempts+1;const wait=Math.min(60000,1000*2**Math.min(attempts,6));
     await client.query('UPDATE index_jobs SET attempts=$3,next_attempt_at=$4 WHERE entity_type=$1 AND entity_id=$2',[job.entity_type,job.entity_id,attempts,new Date(Date.now()+wait)]);
     await client.query('COMMIT');logger.warn('Search indexing will be retried',{entityType:job.entity_type,entityId:job.entity_id,attempts});processed++;continue;
    }
    await client.query('DELETE FROM index_jobs WHERE entity_type=$1 AND entity_id=$2',[job.entity_type,job.entity_id]);await client.query('COMMIT');processed++;
   }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
  }
  if(processed)await indexStore.refresh();return processed;
 }
 function start(afterCycle=async()=>{}){
  let stopped=false;let timer;let pending;
  function tick(){pending=run().then(afterCycle).catch(()=>logger.error('Search indexing cycle failed')).finally(()=>{if(!stopped)timer=setTimeout(tick,1000);});}
  tick();return async()=>{stopped=true;clearTimeout(timer);await pending;};
 }
 return{run,start};
}
module.exports={createIndexer};
