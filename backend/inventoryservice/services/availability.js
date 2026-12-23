const {z}=require('zod');const {date}=require('./catalogValidation');const {dbDate,isoDate}=require('./calendar');
const classes=z.enum(['SL','3A','2A','1A','CC','2S','EC','3E']);
const segment={fromSequence:z.coerce.number().int().min(1).max(200),toSequence:z.coerce.number().int().min(2).max(200),classCode:classes.optional()};
const query=z.object({scheduleId:z.uuid(),originDate:date,...segment}).strict().refine(value=>value.fromSequence<value.toSequence,'Destination must follow boarding stop');
const runQuery=z.object(segment).strict().refine(value=>value.fromSequence<value.toSequence,'Destination must follow boarding stop');
const seatMapQuery=z.object({scheduleId:z.uuid(),originDate:date,...segment,classCode:classes}).strict().refine(value=>value.fromSequence<value.toSequence,'Destination must follow boarding stop');
const fail=(message,statusCode)=>Object.assign(new Error(message),{statusCode});
async function counts(db,runId,from,to,now,classCode){
 return db.$queryRawUnsafe(`SELECT c.class_code AS "classCode", count(DISTINCT s.id)::int AS total,
  count(DISTINCT s.id) FILTER(WHERE a.status='HELD')::int AS locked,
  count(DISTINCT s.id) FILTER(WHERE a.status='BOOKED')::int AS booked,
  count(DISTINCT s.id) FILTER(WHERE a.id IS NOT NULL)::int AS occupied,
  (count(DISTINCT s.id)-count(DISTINCT s.id) FILTER(WHERE a.id IS NOT NULL))::int AS available
  FROM seat_inventory s JOIN run_coaches c ON c.run_id=s.run_id AND c.coach_code=s.coach_code
  LEFT JOIN seat_allocations a ON a.run_id=s.run_id AND a.seat_id=s.id
    AND a.from_sequence < $3 AND a.to_sequence > $2
    AND (a.status='BOOKED' OR (a.status='HELD' AND a.expires_at > $4))
  WHERE s.run_id=$1::uuid AND s.is_bookable AND ($5::text IS NULL OR c.class_code=$5)
  GROUP BY c.class_code ORDER BY c.class_code`,runId,from,to,now,classCode||null);
}
async function response(db,run,input,now){
 if(await db.inventoryJob.findUnique({where:{scheduleId_originDate:{scheduleId:run.scheduleId,originDate:run.originDate}}}))throw fail('Inventory catalogue update pending; retry shortly',503);
 const stops=await db.runStop.findMany({where:{runId:run.id,sequence:{in:[input.fromSequence,input.toSequence]}},orderBy:{sequence:'asc'}});
 if(stops.length!==2||!stops[0].departureAt||!stops[1].arrivalAt)throw fail('Invalid boarding or destination stop',400);
 const saleOpen=run.status==='OPEN'&&stops[0].departureAt>now;
 const values=await counts(db,run.id,input.fromSequence,input.toSequence,now,input.classCode);
 return{data:{runId:run.id,scheduleId:run.scheduleId,originDate:isoDate(run.originDate),trainNumber:run.trainNumber,status:run.status,revision:run.revision,
  from:{sequence:stops[0].sequence,code:stops[0].code,name:stops[0].name,departureAt:stops[0].departureAt},
  to:{sequence:stops[1].sequence,code:stops[1].code,name:stops[1].name,arrivalAt:stops[1].arrivalAt},
  saleOpen,asOf:now,classes:values.map(row=>({...row,freeSeats:row.available,available:saleOpen?row.available:0}))}};
}
function createAvailability({prisma,now=()=>new Date()}){
 async function seatMap(input){const value=seatMapQuery.parse(input);return prisma.$transaction(async db=>{
  const run=await db.trainRun.findUnique({where:{scheduleId_originDate:{scheduleId:value.scheduleId,originDate:dbDate(value.originDate)}}});
  if(!run){
   if(await db.inventoryJob.findUnique({where:{scheduleId_originDate:{scheduleId:value.scheduleId,originDate:dbDate(value.originDate)}}}))throw fail('Inventory is being initialized; retry shortly',503);
   throw fail('No inventory for this journey date',404);
  }
  const at=now();const result=await response(db,run,value,at);
  const coaches=await db.runCoach.findMany({where:{runId:run.id,classCode:value.classCode},orderBy:{position:'asc'},include:{seats:{select:{id:true,seatNumber:true,seatType:true,isBookable:true}}}});
  const allocations=await db.seatAllocation.findMany({where:{runId:run.id,fromSequence:{lt:value.toSequence},toSequence:{gt:value.fromSequence},OR:[{status:'BOOKED'},{status:'HELD',expiresAt:{gt:at}}]},select:{seatId:true,status:true}});
  const occupancy=new Map();for(const row of allocations){if(!occupancy.has(row.seatId))occupancy.set(row.seatId,new Set());occupancy.get(row.seatId).add(row.status);}
  result.data.coaches=coaches.map(coach=>({coachCode:coach.coachCode,position:coach.position,classCode:coach.classCode,seats:coach.seats.sort((a,b)=>a.seatNumber.localeCompare(b.seatNumber,'en',{numeric:true})).map(seat=>{
   const booked=occupancy.get(seat.id)?.has('BOOKED')||false,locked=occupancy.get(seat.id)?.has('HELD')||false;
   const status=!seat.isBookable?'UNAVAILABLE':booked?'BOOKED':locked?'LOCKED':'AVAILABLE';
   return{seatId:seat.id,seatNumber:seat.seatNumber,seatType:seat.seatType,status,booked,locked,selectable:result.data.saleOpen&&status==='AVAILABLE'};
  })}));
  return result;
 },{isolationLevel:'RepeatableRead'});}
 async function availability(input){const value=query.parse(input);return prisma.$transaction(async db=>{
  const run=await db.trainRun.findUnique({where:{scheduleId_originDate:{scheduleId:value.scheduleId,originDate:dbDate(value.originDate)}}});
  if(!run){
   const source=await db.catalogEntity.findUnique({where:{entityType_entityId:{entityType:'SCHEDULE',entityId:value.scheduleId}}});
   if(!source)throw fail('Schedule not found',404);
   if(await db.inventoryJob.findUnique({where:{scheduleId_originDate:{scheduleId:value.scheduleId,originDate:dbDate(value.originDate)}}}))throw fail('Inventory is being initialized; retry shortly',503);
   throw fail('No inventory for this origin date; check operating days and the inventory window',404);
  }
  return response(db,run,value,now());
 },{isolationLevel:'RepeatableRead'});}
 async function byRun(id,input){z.uuid().parse(id);const value=runQuery.parse(input);return prisma.$transaction(async db=>{
  const run=await db.trainRun.findUnique({where:{id}});if(!run)throw fail('Train run not found',404);return response(db,run,value,now());
 },{isolationLevel:'RepeatableRead'});}
 async function details(id){z.uuid().parse(id);const run=await prisma.trainRun.findUnique({where:{id},include:{stops:{orderBy:{sequence:'asc'}},coaches:{orderBy:{position:'asc'}}}});if(!run)throw fail('Train run not found',404);return{data:{...run,originDate:isoDate(run.originDate)}};}
 return{availability,byRun,details,seatMap};
}
module.exports={createAvailability,counts,fail};
