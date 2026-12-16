const {z}=require('zod');const validation=require('../../shared/inventoryCounts').createInventoryValidation(z);
function createInventoryProjection(pool){
 async function apply(input,{snapshot=false}={}){
  const event=validation.validateEvent(input);const data=event.data;const client=await pool.connect();
  try{
   await client.query('BEGIN');await client.query("SELECT pg_advisory_xact_lock(hashtext('search:inventory'))");
   if(!snapshot&&(await client.query('SELECT 1 FROM processed_inventory_events WHERE event_id=$1',[event.id])).rowCount){await client.query('COMMIT');return{status:'duplicate'};}
   const previous=(await client.query('SELECT payload FROM inventory_snapshots WHERE run_id=$1 LIMIT 1',[data.runId])).rows[0]?.payload;
   if(previous&&(previous.scheduleId!==data.scheduleId||previous.originDate!==data.originDate))throw new validation.InventoryError('INVENTORY_RUN_IDENTITY_CHANGED');
   const result=await client.query(`INSERT INTO inventory_snapshots(run_id,class_code,source_revision,as_of,payload) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(run_id,class_code) DO UPDATE SET source_revision=EXCLUDED.source_revision,as_of=EXCLUDED.as_of,payload=EXCLUDED.payload,index_revision=inventory_snapshots.index_revision+1
    WHERE inventory_snapshots.source_revision<EXCLUDED.source_revision OR (inventory_snapshots.source_revision=EXCLUDED.source_revision AND inventory_snapshots.as_of<EXCLUDED.as_of)`,[data.runId,data.classCode,data.revision,data.asOf,data]);
   const status=result.rowCount?'accepted':'stale';
   if(result.rowCount)await client.query(`INSERT INTO inventory_index_jobs(run_id,class_code) VALUES($1,$2) ON CONFLICT(run_id,class_code) DO UPDATE SET attempts=0,next_attempt_at=NOW()`,[data.runId,data.classCode]);
   if(!snapshot)await client.query('INSERT INTO processed_inventory_events(event_id,run_id,class_code,source_revision,status) VALUES($1,$2,$3,$4,$5)',[event.id,data.runId,data.classCode,data.revision,status]);
   await client.query('COMMIT');return{status};
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
 }
 async function queueAll(){const client=await pool.connect();try{
  await client.query('BEGIN');await client.query("SELECT pg_advisory_xact_lock(hashtext('search:inventory'))");
  const result=await client.query(`WITH changed AS (UPDATE inventory_snapshots SET index_revision=index_revision+1 RETURNING run_id,class_code)
   INSERT INTO inventory_index_jobs SELECT run_id,class_code,0,NOW() FROM changed ON CONFLICT(run_id,class_code) DO UPDATE SET attempts=0,next_attempt_at=NOW()`);
  await client.query('COMMIT');return result.rowCount;
 }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}}
 async function pending(){return Number((await pool.query('SELECT count(*) AS count FROM inventory_index_jobs')).rows[0].count);}
 return{apply,queueAll,pending};
}
module.exports={createInventoryProjection,...validation};
