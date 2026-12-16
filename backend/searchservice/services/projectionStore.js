function createProjectionStore(pool){
 async function enqueue(client,type,id){
  if(!['STATION','TRAIN','SCHEDULE'].includes(type))return;
  await client.query(`INSERT INTO index_jobs(entity_type,entity_id) VALUES($1,$2)
    ON CONFLICT(entity_type,entity_id) DO UPDATE SET next_attempt_at=NOW(),attempts=0`,[type,id]);
 }
 async function fanout(client,type,id){
  if(!['STATION','TRAIN'].includes(type))return;
  const {rows}=await client.query(`UPDATE catalog_entities e SET index_revision=e.index_revision+1,updated_at=NOW()
    FROM schedule_dependencies d WHERE d.dependency_type=$1 AND d.dependency_id=$2
      AND e.entity_type='SCHEDULE' AND e.entity_id=d.schedule_id RETURNING e.entity_id`,[type,id]);
  for(const row of rows)await enqueue(client,'SCHEDULE',row.entity_id);
 }
 async function upsert(client,type,data){
  const result=await client.query(`INSERT INTO catalog_entities(entity_type,entity_id,source_revision,payload)
   VALUES($1,$2,$3,$4) ON CONFLICT(entity_type,entity_id) DO UPDATE SET
     source_revision=EXCLUDED.source_revision,payload=EXCLUDED.payload,index_revision=catalog_entities.index_revision+1,updated_at=NOW()
   WHERE catalog_entities.source_revision<EXCLUDED.source_revision RETURNING entity_id`,[type,data.id,data.revision,data]);
  if(result.rowCount){await enqueue(client,type,data.id);await fanout(client,type,data.id);}
  return Boolean(result.rowCount);
 }
 async function apply(event){
  const client=await pool.connect();
  try{
   await client.query('BEGIN');
   // Catalogue writes are short and serialized; fan-out and embedded snapshot
   // updates cannot deadlock each other across consumer replicas.
   await client.query("SELECT pg_advisory_xact_lock(hashtext('searchservice:catalog-projection'))");
   const known=await client.query('SELECT status FROM processed_events WHERE event_id=$1',[event.id]);
   if(known.rowCount){await client.query('COMMIT');return{status:'duplicate'};}
   const accepted=await upsert(client,event.aggregate.type,event.data);
   if(accepted&&event.aggregate.type==='SCHEDULE'){
    await client.query('DELETE FROM schedule_dependencies WHERE schedule_id=$1',[event.data.id]);
    if(!event.data.deleted){
     const dependencies=new Map();
     dependencies.set('TRAIN:'+event.data.train.id,{type:'TRAIN',data:event.data.train});
     for(const stop of event.data.route.stops)dependencies.set('STATION:'+stop.station.id,{type:'STATION',data:stop.station});
     for(const dependency of dependencies.values()){
      await upsert(client,dependency.type,dependency.data);
      await client.query(`INSERT INTO schedule_dependencies(schedule_id,dependency_type,dependency_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[event.data.id,dependency.type,dependency.data.id]);
     }
    }
   }
   const status=accepted?'accepted':'stale';
   await client.query('INSERT INTO processed_events(event_id,entity_type,entity_id,entity_revision,status) VALUES($1,$2,$3,$4,$5)',[event.id,event.aggregate.type,event.aggregate.id,event.aggregate.version,status]);
   await client.query('COMMIT');return{status};
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
 }
 async function queueAll(){
  const client=await pool.connect();try{
   await client.query('BEGIN');await client.query("SELECT pg_advisory_xact_lock(hashtext('searchservice:catalog-projection'))");
   const result=await client.query("WITH changed AS (UPDATE catalog_entities SET index_revision=index_revision+1 WHERE entity_type IN ('STATION','TRAIN','SCHEDULE') RETURNING entity_type,entity_id) INSERT INTO index_jobs(entity_type,entity_id) SELECT entity_type,entity_id FROM changed ON CONFLICT(entity_type,entity_id) DO UPDATE SET next_attempt_at=NOW(),attempts=0");
   await client.query('COMMIT');return result.rowCount;
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
 }
 async function pending(){return Number((await pool.query('SELECT count(*) AS count FROM index_jobs')).rows[0].count);}
 async function initialized(){return Boolean((await pool.query("SELECT 1 FROM search_metadata WHERE key='initial_sync_completed'")).rowCount);}
 return{apply,queueAll,pending,initialized};
}
module.exports={createProjectionStore};
