const {dates,dbDate}=require('./calendar');
async function catalogLock(db){await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext('inventory:catalog'))`;}
const key=(type,id)=>({entityType_entityId:{entityType:type,entityId:id}});
function scheduleShape(value){
 return JSON.stringify({trainId:value.trainId,routeId:value.routeId,compositionId:value.compositionId,version:value.version,runningDays:[...value.runningDays].sort(),originDepartureTime:value.originDepartureTime,validFrom:value.validFrom,validUntil:value.validUntil,
  stops:[...value.route.stops].sort((a,b)=>a.stopSequence-b.stopSequence).map(stop=>[stop.id,stop.stationId,stop.stopSequence,stop.distanceFromOriginMeters]),
  timings:[...value.timings].sort((a,b)=>a.routeStopId.localeCompare(b.routeStopId)).map(time=>[time.routeStopId,time.arrivalOffsetMinutes,time.departureOffsetMinutes]),
  coaches:[...value.composition.coaches].sort((a,b)=>a.position-b.position).map(coach=>[coach.coachCode,coach.position,coach.coachTypeId]),
  layouts:[...value.composition.coachTypes].sort((a,b)=>a.id.localeCompare(b.id)).map(layout=>[layout.id,layout.classCode,[...layout.seats].sort((a,b)=>a.seatNumber.localeCompare(b.seatNumber)).map(seat=>[seat.seatNumber,seat.seatType,seat.isBookable])])});
}
function createCatalogStore({prisma,config,now=()=>new Date()}){
 async function upsert(db,type,data){
  const existing=await db.catalogEntity.findUnique({where:key(type,data.id)});
  if(existing&&existing.sourceRevision>=data.revision)return false;
  if(type==='SCHEDULE'&&existing&&!existing.payload.deleted&&existing.payload.status!=='DRAFT'){
   if(data.deleted||data.status==='DRAFT'||scheduleShape(existing.payload)!==scheduleShape(data)){
    const {CatalogError}=require('./catalogValidation');throw new CatalogError('IMMUTABLE_INVENTORY_SCHEDULE_CHANGED');
   }
  }
  await db.catalogEntity.upsert({where:key(type,data.id),create:{entityType:type,entityId:data.id,sourceRevision:data.revision,payload:data},update:{sourceRevision:data.revision,payload:data,updatedAt:now()}});return true;
 }
 async function queueSchedule(db,id){
  const source=await db.catalogEntity.findUnique({where:key('SCHEDULE',id)});if(!source)return;
  const schedule=source.payload;const desired=new Set();
  if(!schedule.deleted&&schedule.status==='PUBLISHED'){
   const origin=schedule.route.stops.find(stop=>stop.stopSequence===1);
   const latest=await db.catalogEntity.findUnique({where:key('STATION',origin.stationId)});
   const zone=(latest?.payload||origin.station).timezone;
   for(const date of dates(schedule,zone,now(),config.windowDays))desired.add(date);
  }
  // Existing, not-yet-finished runs must also observe archive/deactivation events.
  const existing=await db.trainRun.findMany({where:{scheduleId:id,arrivalAt:{gt:now()}},select:{originDate:true}});
  for(const row of existing)desired.add(row.originDate.toISOString().slice(0,10));
  if(desired.size)await db.inventoryJob.createMany({data:[...desired].map(date=>({scheduleId:id,originDate:dbDate(date)})),skipDuplicates:true});
 }
 async function apply(event){
  return prisma.$transaction(async db=>{
   await catalogLock(db);if(await db.processedEvent.findUnique({where:{eventId:event.id}}))return{status:'duplicate'};
   let status='ignored';const type=event.aggregate.type;
   if(['STATION','TRAIN','SCHEDULE'].includes(type)){
    const changed=await upsert(db,type,event.data);status=changed?'accepted':'stale';
    const affected=new Set();
    if(changed&&type==='SCHEDULE'){
     await db.scheduleDependency.deleteMany({where:{scheduleId:event.data.id}});
     if(!event.data.deleted){
      const dependencies=new Map([['TRAIN:'+event.data.train.id,{type:'TRAIN',data:event.data.train}]]);
      for(const stop of event.data.route.stops)dependencies.set('STATION:'+stop.stationId,{type:'STATION',data:stop.station});
      for(const dependency of dependencies.values()){
       if(await upsert(db,dependency.type,dependency.data))for(const row of await db.scheduleDependency.findMany({where:{dependencyType:dependency.type,dependencyId:dependency.data.id}}))affected.add(row.scheduleId);
       await db.scheduleDependency.create({data:{scheduleId:event.data.id,dependencyType:dependency.type,dependencyId:dependency.data.id}});
      }
     }
     affected.add(event.data.id);
    }else if(changed){for(const row of await db.scheduleDependency.findMany({where:{dependencyType:type,dependencyId:event.data.id}}))affected.add(row.scheduleId);}
    for(const id of affected)await queueSchedule(db,id);
   }
   await db.processedEvent.create({data:{eventId:event.id,entityType:type,entityId:event.aggregate.id,entityRevision:event.aggregate.version,status}});
   return{status};
  },{timeout:30000});
 }
 async function rollWindow(){
  let cursor;
  do{
   const rows=await prisma.catalogEntity.findMany({where:{entityType:'SCHEDULE',...(cursor?{entityId:{gt:cursor}}:{})},orderBy:{entityId:'asc'},take:25});
   for(const row of rows)await prisma.$transaction(async db=>{await catalogLock(db);await queueSchedule(db,row.entityId);},{timeout:30000});
   if(rows.length<25)break;cursor=rows.at(-1).entityId;
  }while(true);
 }
 async function initialized(){return Boolean(await prisma.inventoryCheckpoint.findUnique({where:{key:'initial_sync_completed'}}));}
 return{apply,rollWindow,initialized,queueSchedule};
}
module.exports={createCatalogStore,catalogLock,key};
