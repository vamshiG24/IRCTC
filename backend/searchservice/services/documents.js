const {weekdayNumbers}=require('./calendar');
const {cityKey}=require('./locations');
function base(row){return{entityId:row.entity_id,sourceRevision:row.source_revision,indexRevision:Number(row.index_revision),active:false,deleted:Boolean(row.payload.deleted)};}
async function documentFor(client,row){
 const data=row.payload;const common=base(row);if(data.deleted)return common;
 if(row.entity_type==='STATION')return{...common,active:data.isActive,code:data.code,name:data.name,city:data.city,state:data.state,cityKey:cityKey(data.city,data.state),timezone:data.timezone};
 if(row.entity_type==='TRAIN')return{...common,active:data.status==='ACTIVE',trainNumber:data.trainNumber,name:data.name,trainType:data.trainType};
 if(row.entity_type!=='SCHEDULE')throw new Error('Unsupported search document');
 if(data.status!=='PUBLISHED')return common;
 const dependencies=(await client.query(`SELECT e.entity_type,e.entity_id,e.payload FROM schedule_dependencies d
  JOIN catalog_entities e ON e.entity_type=d.dependency_type AND e.entity_id=d.dependency_id WHERE d.schedule_id=$1`,[data.id])).rows;
 const latest=new Map(dependencies.map(value=>[value.entity_type+':'+value.entity_id,value.payload]));
 const train=latest.get('TRAIN:'+data.trainId)||data.train;
 const timings=new Map(data.timings.map(value=>[value.routeStopId,value]));
 const stops=[...data.route.stops].sort((a,b)=>a.stopSequence-b.stopSequence).map(value=>{
  const station=latest.get('STATION:'+value.stationId)||value.station;const timing=timings.get(value.id);
  return{id:value.id,stationId:value.stationId,code:station.code,name:station.name,cityKey:cityKey(station.city,station.state),timezone:station.timezone,active:station.isActive&&!station.deleted,sequence:value.stopSequence,distanceMeters:value.distanceFromOriginMeters,
   arrivalOffsetMinutes:timing.arrivalOffsetMinutes,departureOffsetMinutes:timing.departureOffsetMinutes};
 });
 const classCodes=[...new Set(data.composition.coaches.map(coach=>data.composition.coachTypes.find(layout=>layout.id===coach.coachTypeId)).filter(layout=>layout.seats.some(seat=>seat.isBookable)).map(layout=>layout.classCode))].sort();
 const active=train.status==='ACTIVE'&&!train.deleted&&stops.every(stop=>stop.active);
 const runningDays=weekdayNumbers(data.runningDays);const originTimezone=stops[0].timezone;
 const departures=stops.filter(stop=>stop.departureOffsetMinutes!==null).map(stop=>({
  stationCode:stop.code,cityKey:stop.cityKey,sequence:stop.sequence,stationTimezone:stop.timezone,originTimezone,originClock:data.originDepartureTime,runningDays,validFrom:data.validFrom,validUntil:data.validUntil,
  departureOffsetMinutes:stop.departureOffsetMinutes,downstreamCodes:[...new Set(stops.filter(next=>next.sequence>stop.sequence&&next.arrivalOffsetMinutes!==null&&next.active).map(next=>next.code))],
  downstreamCityKeys:[...new Set(stops.filter(next=>next.sequence>stop.sequence&&next.arrivalOffsetMinutes!==null&&next.active).map(next=>next.cityKey))],
 }));
 return{...common,active,trainId:data.trainId,trainNumber:train.trainNumber,trainName:train.name,trainType:train.trainType,scheduleVersion:data.version,classCodes,originTimezone,originClock:data.originDepartureTime,
  runningDays,validFrom:data.validFrom,validUntil:data.validUntil,stops,departures};
}
module.exports={documentFor};
