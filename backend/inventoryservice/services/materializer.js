const {randomUUID}=require('node:crypto');const {catalogLock,key}=require('./catalog');const {departure,operating,isoDate}=require('./calendar');const {recordAvailability}=require('./outbox');
async function snapshot(db,schedule){
 const dependencies=await db.scheduleDependency.findMany({where:{scheduleId:schedule.id}});const latest=new Map();
 for(const dependency of dependencies){const row=await db.catalogEntity.findUnique({where:key(dependency.dependencyType,dependency.dependencyId)});if(row)latest.set(dependency.dependencyType+':'+dependency.dependencyId,row.payload);}
 const train=latest.get('TRAIN:'+schedule.trainId)||schedule.train;
 const stops=[...schedule.route.stops].sort((a,b)=>a.stopSequence-b.stopSequence).map(stop=>({...stop,station:latest.get('STATION:'+stop.stationId)||stop.station,timing:schedule.timings.find(time=>time.routeStopId===stop.id)}));
 return{train,stops,active:schedule.status==='PUBLISHED'&&train.status==='ACTIVE'&&!train.deleted&&stops.every(stop=>stop.station.isActive&&!stop.station.deleted)};
}
function createMaterializer({prisma,logger,now=()=>new Date()}){
 async function materialize(db,job){
  const source=await db.catalogEntity.findUnique({where:key('SCHEDULE',job.schedule_id)});if(!source)return;
  const schedule=source.payload;const originDate=isoDate(job.origin_date);
  const existing=await db.trainRun.findUnique({where:{scheduleId_originDate:{scheduleId:job.schedule_id,originDate:job.origin_date}}});
  if(existing?.status==='CANCELLED')return; // A later catalogue replay cannot reopen a cancelled run.
  if(existing&&existing.arrivalAt<=now())return; // Retain completed run snapshots.
  if(schedule.deleted||schedule.status!=='PUBLISHED'){
   if(existing&&existing.status!=='SUSPENDED'){
    const run=await db.trainRun.update({where:{id:existing.id},data:{status:'SUSPENDED',revision:{increment:1}}});await recordAvailability(db,run,'SCHEDULE_UNAVAILABLE',now());
   }return;
  }
  const effective=await snapshot(db,schedule);const originZone=effective.stops[0].station.timezone;
  if(!operating(schedule,originDate,originZone))return;
  const origin=departure(originDate,schedule.originDepartureTime,originZone);const last=effective.stops.at(-1);
  const arrivalAt=origin.plus({minutes:last.timing.arrivalOffsetMinutes}).toJSDate();if(!existing&&arrivalAt<=now())return;
  const data={scheduleVersion:schedule.version,trainId:schedule.trainId,trainNumber:effective.train.trainNumber,trainName:effective.train.name,originTimezone:originZone,departureAt:origin.toJSDate(),arrivalAt,status:effective.active?'OPEN':'SUSPENDED'};
  let run;
  if(!existing){
   run=await db.trainRun.create({data:{...data,scheduleId:schedule.id,originDate:job.origin_date}});
   await db.runStop.createMany({data:effective.stops.map(stop=>({runId:run.id,sequence:stop.stopSequence,stationId:stop.stationId,code:stop.station.code,name:stop.station.name,timezone:stop.station.timezone,distanceMeters:stop.distanceFromOriginMeters,
    arrivalAt:stop.timing.arrivalOffsetMinutes===null?null:origin.plus({minutes:stop.timing.arrivalOffsetMinutes}).toJSDate(),departureAt:stop.timing.departureOffsetMinutes===null?null:origin.plus({minutes:stop.timing.departureOffsetMinutes}).toJSDate()}))});
   const layouts=new Map(schedule.composition.coachTypes.map(layout=>[layout.id,layout]));
   await db.runCoach.createMany({data:schedule.composition.coaches.map(coach=>({runId:run.id,coachCode:coach.coachCode,position:coach.position,coachTypeId:coach.coachTypeId,classCode:layouts.get(coach.coachTypeId).classCode}))});
   const seats=schedule.composition.coaches.flatMap(coach=>layouts.get(coach.coachTypeId).seats.map(seat=>({id:randomUUID(),runId:run.id,coachCode:coach.coachCode,seatNumber:seat.seatNumber,seatType:seat.seatType,isBookable:seat.isBookable})));
   for(let index=0;index<seats.length;index+=1000)await db.seatInventory.createMany({data:seats.slice(index,index+1000)});
   await recordAvailability(db,run,'INITIALIZED',now());return;
  }
  // Keep seats and allocation history stable across metadata updates/replays.
  const before=await db.runStop.findMany({where:{runId:existing.id},orderBy:{sequence:'asc'}});let changed=Object.entries(data).some(([field,value])=>value instanceof Date?existing[field].getTime()!==value.getTime():existing[field]!==value);
  for(const stop of effective.stops){
   const previous=before.find(value=>value.sequence===stop.stopSequence);
   const values={code:stop.station.code,name:stop.station.name,timezone:stop.station.timezone,
    arrivalAt:stop.timing.arrivalOffsetMinutes===null?null:origin.plus({minutes:stop.timing.arrivalOffsetMinutes}).toJSDate(),departureAt:stop.timing.departureOffsetMinutes===null?null:origin.plus({minutes:stop.timing.departureOffsetMinutes}).toJSDate()};
   if(Object.entries(values).some(([field,value])=>value instanceof Date?previous[field]?.getTime()!==value.getTime():previous[field]!==value)){
    await db.runStop.update({where:{runId_sequence:{runId:existing.id,sequence:stop.stopSequence}},data:values});changed=true;
   }
  }
  if(changed){run=await db.trainRun.update({where:{id:existing.id},data:{...data,revision:{increment:1}}});await recordAvailability(db,run,'CATALOGUE_UPDATED',now());}
 }
 async function run({limit=10}={}){
  let count=0;
  for(let index=0;index<limit;index++){
   const worked=await prisma.$transaction(async db=>{
    await catalogLock(db);
    const [job]=await db.$queryRaw`SELECT * FROM inventory_jobs WHERE next_attempt_at<=NOW() ORDER BY created_at,origin_date LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if(!job)return false;
    // Savepoint ensures a failure never leaves a partially populated run.
    await db.$executeRawUnsafe('SAVEPOINT inventory_run');
    try{await materialize(db,job);await db.inventoryJob.delete({where:{scheduleId_originDate:{scheduleId:job.schedule_id,originDate:job.origin_date}}});}
    catch(error){
     await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT inventory_run');const attempts=job.attempts+1;
     await db.inventoryJob.update({where:{scheduleId_originDate:{scheduleId:job.schedule_id,originDate:job.origin_date}},data:{attempts,nextAttemptAt:new Date(Date.now()+Math.min(60000,1000*2**Math.min(attempts,6)))}});
     logger.warn('Inventory initialization will be retried',{scheduleId:job.schedule_id,attempts,code:error.code||error.name});
    }
    return true;
   },{timeout:30000,maxWait:10000});
   if(!worked)break;count++;
  }return count;
 }
 return{run};
}
module.exports={createMaterializer,snapshot};
