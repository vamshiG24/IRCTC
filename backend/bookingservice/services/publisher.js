function createPublisher({prisma,send,logger,now=()=>new Date()}){
 async function run({limit=20}={}){let count=0;
  for(let n=0;n<limit;n++){
   const done=await prisma.$transaction(async db=>{
    const [event]=await db.$queryRaw`SELECT e.* FROM booking_outbox_events e WHERE e.published_at IS NULL AND e.next_attempt_at<=${now()}
     AND NOT EXISTS(SELECT 1 FROM booking_outbox_events p WHERE p.booking_id=e.booking_id AND p.sequence<e.sequence AND p.published_at IS NULL)
     ORDER BY e.sequence LIMIT 1 FOR UPDATE OF e SKIP LOCKED`;
    if(!event)return false;
    try{await send(event.payload,event.booking_id);}catch{
     const attempts=event.attempts+1;await db.bookingOutboxEvent.update({where:{id:event.id},data:{attempts,nextAttemptAt:new Date(+now()+Math.min(30000,500*2**Math.min(attempts,6)))}});logger.warn('Payment command publication will be retried',{eventId:event.id,attempts});return true;
    }
    await db.bookingOutboxEvent.update({where:{id:event.id},data:{publishedAt:now()}});return true;
   },{timeout:25000});if(!done)break;count++;
  }return count;
 }
 return{run};
}
module.exports={createPublisher};
