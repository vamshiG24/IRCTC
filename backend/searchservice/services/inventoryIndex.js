const properties={runId:{type:'keyword'},runKey:{type:'keyword'},scheduleId:{type:'keyword'},originDate:{type:'date',format:'strict_date'},revision:{type:'long'},classCode:{type:'keyword'},status:{type:'keyword'},asOf:{type:'date'},validUntil:{type:'date'},stopCount:{type:'integer'},total:{type:'integer'},encoding:{type:'keyword'},counts:{type:'binary'},stops:{type:'object',enabled:false}};
function createInventoryIndex(elastic,prefix){
 const name=prefix+'-availability';
 async function ensure(){if(await elastic.indices.exists({index:name}))return false;try{await elastic.indices.create({index:name,settings:{number_of_shards:1,number_of_replicas:0},mappings:{dynamic:'strict',properties}});return true;}catch(error){if(error.meta?.body?.error?.type!=='resource_already_exists_exception')throw error;return false;}}
 async function write(row){
  const value=Number(row.index_revision);if(!Number.isSafeInteger(value)||value<1)throw new Error('Invalid inventory index revision');
  try{await elastic.index({index:name,id:row.run_id+':'+row.class_code,document:{...row.payload,runKey:row.payload.scheduleId+':'+row.payload.originDate},version:value,version_type:'external_gte'});}catch(error){if(error.meta?.body?.error?.type!=='version_conflict_engine_exception')throw error;}
 }
 const refresh=()=>elastic.indices.refresh({index:name});
 return{name,ensure,write,refresh};
}
function createInventoryIndexer({pool,index,logger}){
 async function run({limit=20}={}){let count=0;
  for(let n=0;n<limit;n++){
   const client=await pool.connect();try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');const job=(await client.query('SELECT * FROM inventory_index_jobs WHERE next_attempt_at<=NOW() ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED')).rows[0];
    if(!job){await client.query('COMMIT');break;}
    const row=(await client.query('SELECT * FROM inventory_snapshots WHERE run_id=$1 AND class_code=$2',[job.run_id,job.class_code])).rows[0];
    try{await index.write(row);}catch{
     const attempts=job.attempts+1;await client.query('UPDATE inventory_index_jobs SET attempts=$3,next_attempt_at=$4 WHERE run_id=$1 AND class_code=$2',[job.run_id,job.class_code,attempts,new Date(Date.now()+Math.min(60000,1000*2**Math.min(attempts,6)))]);await client.query('COMMIT');logger.warn('Inventory indexing will be retried',{runId:job.run_id,attempts});count++;continue;
    }
    await client.query('DELETE FROM inventory_index_jobs WHERE run_id=$1 AND class_code=$2',[job.run_id,job.class_code]);await client.query('COMMIT');count++;
   }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
  }if(count)await index.refresh();return count;
 }
 return{run};
}
module.exports={createInventoryIndex,createInventoryIndexer};
