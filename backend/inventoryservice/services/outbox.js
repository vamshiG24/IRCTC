const {snapshotsForRun}=require('./searchSnapshot');
async function recordAvailability(db,run,reason,now=new Date()){
 const events=await snapshotsForRun(db,run,now);
 await db.inventoryOutboxEvent.createMany({data:events.map(event=>({eventId:event.id,runId:run.id,revision:run.revision,classCode:event.data.classCode,payload:event,occurredAt:now}))});return events[0];
}
function createOutboxPublisher({prisma,send,logger}){
 async function publishPending({limit=20}={}){
  let count=0;
  for(let index=0;index<limit;index++){
   const processed=await prisma.$transaction(async db=>{
    const [row]=await db.$queryRaw`SELECT e.* FROM inventory_outbox_events e WHERE e.published_at IS NULL AND e.next_attempt_at<=NOW()
      AND NOT EXISTS(SELECT 1 FROM inventory_outbox_events previous WHERE previous.run_id=e.run_id AND previous.revision<e.revision AND previous.published_at IS NULL)
      ORDER BY e.occurred_at,e.event_id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`;
    if(!row)return false;
    try{await send(row.payload,row.run_id);}catch{
     const attempts=row.attempts+1;await db.inventoryOutboxEvent.update({where:{eventId:row.event_id},data:{attempts,nextAttemptAt:new Date(Date.now()+Math.min(60000,1000*2**Math.min(attempts,6)))}});
     logger.warn('Inventory publication will be retried',{eventId:row.event_id,attempts});return true;
    }
    await db.inventoryOutboxEvent.update({where:{eventId:row.event_id},data:{publishedAt:new Date()}});return true;
   },{timeout:25000});
   if(!processed)break;count++;
  }return count;
 }
 return{publishPending};
}
module.exports={recordAvailability,createOutboxPublisher};
