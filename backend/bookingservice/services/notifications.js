const {notificationEvent}=require('../../shared/notifications');
function createNotifications({prisma,config,fetcher=fetch,now=()=>new Date()}){
 async function run(){await prisma.$transaction(async db=>{
  const [job]=await db.$queryRaw`SELECT * FROM booking_notification_jobs WHERE completed_at IS NULL AND next_attempt_at<=${now()} ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED`;if(!job)return;
  try{
   const response=await fetcher(config.userServiceUrl+'/internal/users/'+job.user_id+'/contact',{headers:{'X-Gateway-Key':config.gatewaySharedSecret},signal:AbortSignal.timeout(3000)});
   const contact=await response.json();
   // The account is gone, so this email can never be sent. Other errors are retried.
   if(response.status===404&&contact.error?.code==='USER_NOT_FOUND'){await db.bookingNotificationJob.update({where:{id:job.id},data:{completedAt:now()}});return;}
   if(!response.ok)throw new Error();if(typeof contact.email!=='string')throw new Error();
   const event=notificationEvent(job.type,{...job.payload,email:contact.email},job.id);
   await db.bookingOutboxEvent.upsert({where:{dedupeKey:job.booking_id+':'+job.type},create:{id:job.id,bookingId:job.booking_id,dedupeKey:job.booking_id+':'+job.type,payload:event},update:{}});
   await db.bookingNotificationJob.update({where:{id:job.id},data:{completedAt:now()}});
  }catch{await db.bookingNotificationJob.update({where:{id:job.id},data:{attempts:{increment:1},nextAttemptAt:new Date(+now()+5000)}});}
 },{timeout:10000});}
 return{run};
}
module.exports={createNotifications};
