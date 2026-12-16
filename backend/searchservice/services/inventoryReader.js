const {decodeMatrix,readCounts}=require('../../shared/inventoryCounts');
function createInventoryReader({elastic,index,maxAgeSeconds=900,online=()=>true,now=()=>Date.now()}){
 async function attach(data,classCode){
  const keys=[...new Set(data.flatMap(row=>row.journeys.map(journey=>row.scheduleId+':'+journey.originDate)))];const rows=new Map();let unavailable=false;
  for(let offset=0;offset<keys.length;offset+=16){
   try{
    const filter=[{terms:{runKey:keys.slice(offset,offset+16)}}];if(classCode)filter.push({term:{classCode}});
    const result=await elastic.search({index,size:128,allow_partial_search_results:false,timeout:'3s',query:{bool:{filter}}});
    if(result.timed_out||result._shards?.failed)throw new Error('Inventory lookup incomplete');
    for(const {_source:row}of result.hits.hits){const key=row.scheduleId+':'+row.originDate;const values=rows.get(key)||[];values.push(row);rows.set(key,values);}
   }catch(error){if(error.meta?.statusCode!==404)unavailable=true;}
  }
  for(const item of data)for(const journey of item.journeys){
   const values=rows.get(item.scheduleId+':'+journey.originDate)||[];const revision=Math.max(0,...values.map(row=>row.revision));const classes=[];let latestAsOf=null;let runId=null;
   for(const code of classCode?[classCode]:item.classes){
    const row=values.find(value=>value.classCode===code);let status=!row?'PENDING':'CACHED';let counts=null;
    if(unavailable||!online())status='UNAVAILABLE';
    else if(row){
     runId=row.runId;if(!latestAsOf||row.asOf>latestAsOf)latestAsOf=row.asOf;
     const from=journey.from.stopSequence,to=journey.to.stopSequence;
     const boarding=row.stops[from-1],destination=row.stops[to-1];
     if(row.revision<revision||now()-Date.parse(row.asOf)>maxAgeSeconds*1000||(row.validUntil&&Date.parse(row.validUntil)<=now())||Date.parse(boarding?.departureAt)!==Date.parse(journey.from.departure)||Date.parse(destination?.arrivalAt)!==Date.parse(journey.to.arrival))status='STALE';
     else{
      try{
       row.decoded??=decodeMatrix(row.counts,row.stopCount);counts=readCounts(row.decoded,row.stopCount,from,to,row.total);
       if(row.status!=='OPEN'||Date.parse(journey.from.departure)<=now()){status=row.status!=='OPEN'?row.status:'DEPARTED';counts.available=0;}
      }catch{status='UNAVAILABLE';counts=null;}
     }
    }
    classes.push({classCode:code,status,...(counts||{total:null,locked:null,booked:null,occupied:null,available:null})});
   }
   const statuses=new Set(classes.map(row=>row.status));journey.availability={status:statuses.size===1?classes[0]?.status||'PENDING':'PARTIAL',source:'SEARCH_CACHE',runId,revision:revision||null,asOf:latestAsOf,classes};
  }return data;
 }
 return{attach};
}
module.exports={createInventoryReader};
