const {z}=require('zod');
const {date}=require('./catalogValidation');
const {departuresOnDate}=require('./calendar');
const {BOARDING_DATE_SCRIPT}=require('./indexStore');
const {locationValue,selector,matches}=require('./locations');
const trainQuery=z.object({from:locationValue,to:locationValue,date,classCode:z.enum(['SL','3A','2A','1A','CC','2S','EC','3E']).optional(),page:z.coerce.number().int().min(1).max(1000).default(1),limit:z.coerce.number().int().min(1).max(50).default(20),journeyPage:z.coerce.number().int().min(1).max(10000).default(1),journeyLimit:z.coerce.number().int().min(1).max(20).default(20)}).strict().refine(value=>value.page*value.limit<=10000,'Pagination exceeds the search result window');
const stationQuery=z.object({q:z.string().trim().max(100).default(''),limit:z.coerce.number().int().min(1).max(20).default(10)}).strict();
function requireComplete(result){if(result.timed_out||result._shards?.failed)throw new Error('Search did not complete');return result;}
function stationData(row){return{id:row.entityId,code:row.code,name:row.name,city:row.city,state:row.state,timezone:row.timezone};}
function suggestionQuery(q,cityOnly=false){
 const filter=[{term:{active:true}},{term:{deleted:false}}];if(!q)return{bool:{filter}};
 // A bool_prefix query cannot fuzz its final token, so add a separate, bounded
 // fuzzy clause. Constant scores keep exact/prefix matches above typo matches.
 const prefix={multi_match:{query:q,type:'bool_prefix',operator:'and',fields:cityOnly?['city']:['name','name._2gram','name._3gram','city']}};
 const fuzzy={multi_match:{query:q,fields:cityOnly?['city']:['name','city'],operator:'and',fuzziness:'AUTO:4,7',prefix_length:0,max_expansions:25,fuzzy_transpositions:true}};
 const fuzzyPrefix={multi_match:{...prefix.multi_match,fuzziness:'AUTO:4,7',prefix_length:0,max_expansions:25,fuzzy_transpositions:true}};
 const should=[{constant_score:{filter:prefix,boost:10}},{constant_score:{filter:fuzzy,boost:1}},{constant_score:{filter:fuzzyPrefix,boost:1}}];
 if(!cityOnly)should.push({constant_score:{filter:{prefix:{code:q.toUpperCase()}},boost:20}},{constant_score:{filter:{term:{code:q.toUpperCase()}},boost:100}});
 return{bool:{filter,should,minimum_should_match:1}};
}
function createSearchQueries(indexStore,inventoryOptions={}){
 const elastic=indexStore.elastic;
 const inventory=require('./inventoryReader').createInventoryReader({elastic,index:indexStore.names.STATION.replace(/-stations$/,'-availability'),...inventoryOptions});
 async function stationHits(query){
  return requireComplete(await elastic.search({index:indexStore.names.STATION,size:query.limit,allow_partial_search_results:false,timeout:'3s',
   query:suggestionQuery(query.q),sort:[{_score:'desc'},{code:'asc'}]}));
 }
 async function stations(input){
  return{data:(await stationHits(stationQuery.parse(input))).hits.hits.map(({_source})=>stationData(_source))};
 }
 async function locations(input){
  const query=stationQuery.parse(input);
  const [stations,cities]=await Promise.all([stationHits(query),elastic.search({index:indexStore.names.STATION,size:0,allow_partial_search_results:false,timeout:'3s',
   query:suggestionQuery(query.q,true),aggs:{cities:{terms:{field:'cityKey',size:query.limit,order:[{score:'desc'},{_key:'asc'}]},aggs:{score:{max:{script:{source:'_score'}}},sample:{top_hits:{size:1,sort:[{code:'asc'}],_source:['city','state']}}}}}})]);
  requireComplete(cities);
  const suggestions=stations.hits.hits.map(hit=>({score:hit._score||0,item:{type:'STATION',value:hit._source.code,...stationData(hit._source),label:hit._source.name+' ('+hit._source.code+')'}}));
  for(const bucket of cities.aggregations.cities.buckets){
   const row=bucket.sample.hits.hits[0]._source;
   suggestions.push({score:bucket.score.value||0,item:{type:'CITY',id:bucket.key,value:bucket.key,city:row.city,state:row.state,label:row.city+' — All stations',stationCount:bucket.doc_count}});
  }
  suggestions.sort((a,b)=>b.score-a.score||(a.item.type===b.item.type? a.item.value.localeCompare(b.item.value):a.item.type==='CITY'?-1:1));
  return{data:suggestions.slice(0,query.limit).map(value=>value.item)};
 }
 async function trainDetails(value){
  const number=z.string().regex(/^\d{1,10}$/).parse(value);
  const result=requireComplete(await elastic.search({index:indexStore.names.TRAIN,size:1,allow_partial_search_results:false,query:{bool:{filter:[{term:{trainNumber:number}},{term:{active:true}},{term:{deleted:false}}]}}}));
  const row=result.hits.hits[0]?._source;if(!row)throw Object.assign(new Error('Train not found'),{statusCode:404});
  return{data:{id:row.entityId,trainNumber:row.trainNumber,name:row.name,trainType:row.trainType}};
 }
 async function trains(input){
  const query=trainQuery.parse(input);
  const from=selector(query.from);const to=selector(query.to);
  const filter=[{term:{active:true}},{term:{deleted:false}}];if(query.classCode)filter.push({term:{classCodes:query.classCode}});
  filter.push({nested:{path:'departures',query:{bool:{filter:[{term:{[from.kind==='city'?'departures.cityKey':'departures.stationCode']:from.value}},{term:{[to.kind==='city'?'departures.downstreamCityKeys':'departures.downstreamCodes']:to.value}},
   {script:{script:{lang:'painless',source:BOARDING_DATE_SCRIPT,params:{date:query.date}}}}]}},inner_hits:{name:'boardings',size:200}}});
  const result=requireComplete(await elastic.search({index:indexStore.names.SCHEDULE,allow_partial_search_results:false,track_total_hits:true,timeout:'5s',
   from:(query.page-1)*query.limit,size:query.limit,_source:{excludes:['departures']},query:{bool:{filter}},sort:[{trainNumber:'asc'},{entityId:'asc'}]}));
  const data=result.hits.hits.map(hit=>{
   const row=hit._source;const boardings=hit.inner_hits.boardings.hits.hits.map(value=>value._source.sequence);const journeys=[];const options=[];
   for(const stop of row.stops.filter(value=>boardings.includes(value.sequence))){
    for(const run of departuresOnDate(row,stop,query.date)){
     const targets=row.stops.filter(value=>value.sequence>stop.sequence&&matches(value,to)&&value.arrivalOffsetMinutes!==null).sort((a,b)=>a.sequence-b.sequence);
     options.push({stop,run,targets});
    }
   }
   options.sort((a,b)=>a.run.boarding.toMillis()-b.run.boarding.toMillis()||a.stop.sequence-b.stop.sequence);
   const total=options.reduce((sum,option)=>sum+option.targets.length,0);if(!total)throw new Error('Search calendar projection is inconsistent');
   // City searches can match many boarding/destination pairs. Paginate these
   // options separately so a large city cannot overflow the gateway response.
   const start=(query.journeyPage-1)*query.journeyLimit;let position=0;
   for(const {stop,run,targets}of options){
    for(const target of targets){
      const current=position++;if(current<start||current>=start+query.journeyLimit)continue;
      const arrival=run.originDeparture.plus({minutes:target.arrivalOffsetMinutes}).setZone(target.timezone);
      journeys.push({id:[row.entityId,run.originDate,stop.sequence,target.sequence].join(':'),originDate:run.originDate,
       from:{code:stop.code,name:stop.name,stopSequence:stop.sequence,departure:run.boarding.toISO()},
       to:{code:target.code,name:target.name,stopSequence:target.sequence,arrival:arrival.toISO()},
       durationMinutes:target.arrivalOffsetMinutes-stop.departureOffsetMinutes,distanceKm:(target.distanceMeters-stop.distanceMeters)/1000});
    }
   }
   return{scheduleId:row.entityId,scheduleVersion:row.scheduleVersion,train:{id:row.trainId,trainNumber:row.trainNumber,name:row.trainName,trainType:row.trainType},classes:row.classCodes,journeys,journeyPagination:{page:query.journeyPage,limit:query.journeyLimit,total}};
  });
  await inventory.attach(data,query.classCode);
  return{data,pagination:{page:query.page,limit:query.limit,total:typeof result.hits.total==='number'?result.hits.total:result.hits.total.value}};
 }
 return{stations,locations,trains,trainDetails};
}
module.exports={createSearchQueries,trainQuery,stationQuery};
