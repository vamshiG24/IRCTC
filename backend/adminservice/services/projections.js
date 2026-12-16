const { classes } = require('./validation');
const classNames = Object.fromEntries(Object.entries(classes).map(([code,name])=>[name,code]));
function serialize(value, key) {
  if (value instanceof Date) return key==='originDepartureTime' ? value.toISOString().slice(11,19) :
    ['validFrom','validUntil'].includes(key) ? value.toISOString().slice(0,10) : value.toISOString();
  if (Array.isArray(value)) return value.map(item=>serialize(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name,item])=>[name,serialize(item,name)]));
  return key==='classCode' ? classNames[value] || value : value;
}
function coachTypeView(row) {
  return { ...row, seats:row.seats.map(({id,seatNumber,seatType,isBookable})=>({id,seatNumber,seatType,isBookable})) };
}
function routeView(row) {
  return { ...row, stops:row.stops.map(({id,stationId,stopSequence,distanceFromOriginMeters,station})=>({id,stationId,stopSequence,distanceFromOriginMeters,station})) };
}
function compositionView(row) {
  const types = new Map();
  const coaches = row.coaches.map(({id,coachTypeId,coachCode,position,coachType})=>{
    types.set(coachTypeId,coachTypeView(coachType));
    return {id,coachTypeId,coachCode,position};
  });
  return { ...row, coaches, coachTypes:[...types.values()] };
}
function project(resource, row) {
  if (resource==='routes') row=routeView(row);
  if (resource==='coach-types') row=coachTypeView(row);
  if (resource==='compositions') row=compositionView(row);
  if (resource==='schedules') row={...row,route:routeView(row.route),composition:compositionView(row.composition),
    timings:row.timings.map(({id,routeStopId,arrivalOffsetMinutes,departureOffsetMinutes})=>({id,routeStopId,arrivalOffsetMinutes,departureOffsetMinutes}))};
  return serialize(row);
}
module.exports = { serialize, project };
