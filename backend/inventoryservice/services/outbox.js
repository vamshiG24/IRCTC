const {randomUUID}=require('node:crypto');const {counts}=require('./availability');const {isoDate}=require('./calendar');
async function recordAvailability(db,run,reason,now=new Date()){
 const stops=await db.runStop.findMany({where:{runId:run.id},orderBy:{sequence:'asc'}});
 const eventId=randomUUID();const event={id:eventId,version:1,type:'seat.availability.updated',occurredAt:now.toISOString(),aggregate:{type:'TRAIN_RUN',id:run.id,version:run.revision},
  data:{runId:run.id,scheduleId:run.scheduleId,originDate:isoDate(run.originDate),revision:run.revision,status:run.status,reason,
   fullRoute:{fromSequence:stops[0].sequence,toSequence:stops.at(-1).sequence,classes:await counts(db,run.id,stops[0].sequence,stops.at(-1).sequence,now)}}};
 await db.inventoryOutboxEvent.create({data:{eventId,runId:run.id,revision:run.revision,payload:event,occurredAt:now}});return event;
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
