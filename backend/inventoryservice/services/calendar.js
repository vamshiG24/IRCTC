const {DateTime}=require('luxon');
const days=['MONDAY','TUESDAY','WEDNESDAY','THURSDAY','FRIDAY','SATURDAY','SUNDAY'];
const dbDate=value=>new Date(value+'T00:00:00.000Z');
const isoDate=value=>value instanceof Date?value.toISOString().slice(0,10):value;
function departure(date,clock,zone){
 const value=DateTime.fromISO(date+'T'+clock,{zone});if(!value.isValid)throw new Error('Invalid run timezone');
 return value.getPossibleOffsets().sort((a,b)=>a.toMillis()-b.toMillis())[0];
}
function operating(schedule,date,zone){return date>=schedule.validFrom&&(!schedule.validUntil||date<=schedule.validUntil)&&schedule.runningDays.includes(days[departure(date,schedule.originDepartureTime,zone).weekday-1]);}
function window(schedule,zone,now,windowDays){
 const today=DateTime.fromJSDate(now,{zone}).startOf('day');
 const maximum=Math.max(...schedule.timings.map(value=>value.arrivalOffsetMinutes||value.departureOffsetMinutes||0),0);
 return{first:today.minus({days:Math.ceil(maximum/1440)+2}).toISODate(),last:today.plus({days:windowDays-1}).toISODate()};
}
function dates(schedule,zone,now,windowDays){
 const range=window(schedule,zone,now,windowDays);const result=[];
 for(let value=DateTime.fromISO(range.first,{zone:'UTC'});value.toISODate()<=range.last;value=value.plus({days:1}))if(operating(schedule,value.toISODate(),zone))result.push(value.toISODate());
 return result;
}
module.exports={dbDate,isoDate,departure,operating,window,dates};
