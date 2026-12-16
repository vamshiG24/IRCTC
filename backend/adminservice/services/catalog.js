const { catalogEvent } = require('../../shared/catalog');
const { project, serialize } = require('./projections');
const { definitions, action, query, uuid } = require('./validation');
const fail = (message,statusCode=400) => Object.assign(new Error(message),{statusCode});
const routeInclude = {stops:{orderBy:{stopSequence:'asc'},include:{station:true}}};
const coachInclude = {seats:{orderBy:{seatNumber:'asc'}}};
const compositionInclude = {coaches:{orderBy:{position:'asc'},include:{coachType:{include:coachInclude}}}};
const resources = {
  stations:{model:'station',table:'stations',entity:'STATION',event:'station',search:['code','name','city']},
  trains:{model:'train',table:'trains',entity:'TRAIN',event:'train',search:['trainNumber','name']},
  routes:{model:'route',table:'routes',entity:'ROUTE',event:'route',versioned:true,search:['routeCode','name'],include:routeInclude,child:'routeStop',collection:'stops',foreign:'routeId'},
  'coach-types':{model:'coachType',table:'coach_types',entity:'COACH_TYPE',event:'coach.type',versioned:true,search:['code','name'],include:coachInclude,child:'coachSeatTemplate',collection:'seats',foreign:'coachTypeId'},
  compositions:{model:'trainComposition',table:'train_compositions',entity:'TRAIN_COMPOSITION',event:'train.composition',versioned:true,include:compositionInclude,child:'trainCompositionCoach',collection:'coaches',foreign:'compositionId'},
  schedules:{model:'trainSchedule',table:'train_schedules',entity:'SCHEDULE',event:'train.schedule',versioned:true,
    include:{train:true,route:{include:routeInclude},composition:{include:compositionInclude},timings:{orderBy:{routeStop:{stopSequence:'asc'}}}},child:'trainStopTiming',collection:'timings',foreign:'scheduleId'},
};

function createCatalogService(prisma) {
  async function load(db,cfg,id) {
    const row = await db[cfg.model].findUnique({where:{id},...(cfg.include?{include:cfg.include}:{})});
    if (!row) throw fail('Resource not found',404);
    return row;
  }
  async function lock(db,cfg,id) {
    // The identifier comes exclusively from the fixed resource map, never input.
    await db.$queryRawUnsafe('SELECT id FROM "'+cfg.table+'" WHERE id = $1::uuid FOR UPDATE',id);
  }
  async function children(db,cfg,parent,items) {
    if (!items?.length) return;
    const data=items.map(item=>({...item,[cfg.foreign]:parent.id,...(cfg.model==='trainSchedule'?{routeId:parent.routeId}:{})}));
    await db[cfg.child].createMany({data});
  }
  async function record(db,resource,cfg,row,identity,verb,previous) {
    const data = row.deleted ? serialize(row) : project(resource,row);
    const event = catalogEvent({type:cfg.event+'.'+verb,entityType:cfg.entity,entityId:row.id,entityVersion:row.revision,data});
    await db.adminOutboxEvent.create({data:{eventId:event.id,entityType:cfg.entity,entityId:row.id,entityVersion:row.revision,
      eventType:event.type,schemaVersion:event.version,payload:event,occurredAt:new Date(event.occurredAt)}});
    const auditAction = {created:'CREATE',updated:'UPDATE',published:'PUBLISH',archived:'ARCHIVE',deactivated:'DEACTIVATE',deleted:'DELETE'}[verb];
    await db.adminAuditLog.create({data:{actorUserId:identity.userId,requestId:identity.requestId || null,action:auditAction,
      entityType:cfg.entity,entityId:row.id,changes:{before:previous || null,after:data,eventId:event.id}}});
    return {data,meta:{eventId:event.id}};
  }
  async function transact(work) {
    // Serializable protects multi-row catalogue snapshots and concurrent writers.
    // A conflict is surfaced as 409; clients refetch before retrying a mutation.
    return prisma.$transaction(work,{isolationLevel:'Serializable',timeout:15000});
  }
  async function list(resource,input) {
    const cfg=resources[resource]; const filters=query.parse(input);
    const where={};
    if (filters.q) {
      if (!cfg.search) throw fail('This resource does not support q');
      where.OR=cfg.search.map(field=>({[field]:{contains:filters.q,mode:'insensitive'}}));
    }
    if (filters.isActive !== undefined) {
      if(resource!=='stations') throw fail('isActive is supported only for stations');
      where.isActive=filters.isActive;
    }
    if (filters.status) {
      const valid=cfg.versioned?['DRAFT','PUBLISHED','ARCHIVED']:resource==='trains'?['ACTIVE','INACTIVE']:[];
      if(!valid.includes(filters.status)) throw fail('Invalid status filter for this resource');
      where.status=filters.status;
    }
    for(const field of ['trainId','routeId']) if(filters[field]) {
      if(!(field==='trainId' && ['schedules','compositions'].includes(resource)) && !(field==='routeId' && resource==='schedules')) throw fail('Unsupported filter: '+field);
      where[field]=filters[field];
    }
    const total=await prisma[cfg.model].count({where});
    const data=await prisma[cfg.model].findMany({where,take:filters.limit,skip:(filters.page-1)*filters.limit,orderBy:[{createdAt:'desc'},{id:'desc'}]});
    return {data:serialize(data),pagination:{page:filters.page,limit:filters.limit,total}};
  }
  async function get(resource,id) { uuid.parse(id); return {data:project(resource,await load(prisma,resources[resource],id))}; }
  async function create(resource,input,identity) {
    const cfg=resources[resource]; const body=definitions[resource].create.parse(input);
    return transact(async db=>{
      const items=body[cfg.collection]; const data={...body}; if(cfg.collection) delete data[cfg.collection];
      const row=await db[cfg.model].create({data}); await children(db,cfg,row,items);
      return record(db,resource,cfg,await load(db,cfg,row.id),identity,'created');
    });
  }
  async function mutate(resource,id,input,identity,operation='update') {
    uuid.parse(id); const cfg=resources[resource];
    const body=(operation==='update'?definitions[resource].patch:action).parse(input);
    if (['publish','archive'].includes(operation) && !cfg.versioned) throw fail('This resource does not support publication',404);
    return transact(async db=>{
      await lock(db,cfg,id); const before=await load(db,cfg,id);
      if(before.revision!==body.expectedRevision) throw fail('Revision conflict; fetch the latest resource before retrying',409);
      const previous=project(resource,before);
      if(operation==='update' && cfg.versioned && before.status!=='DRAFT') throw fail('Create a new version to change published or archived configuration',409);
      if(operation==='delete' && cfg.versioned) {
        if(before.status!=='DRAFT') throw fail('Published versions must be archived, not deleted',409);
        if(cfg.child) await db[cfg.child].deleteMany({where:{[cfg.foreign]:id}});
        await db[cfg.model].delete({where:{id}});
        return record(db,resource,cfg,{id,revision:before.revision+1,deleted:true},identity,'deleted',previous);
      }
      let data; let verb='updated'; let items;
      if(operation==='publish' || operation==='archive') {
        const status=operation==='publish'?'PUBLISHED':'ARCHIVED';
        if(before.status===status) return {data:previous,meta:{unchanged:true}};
        if(operation==='publish' && before.status!=='DRAFT') throw fail('Only draft versions can be published',409);
        if(operation==='publish' && ['routes','schedules'].includes(resource)) {
          const route=resource==='routes'?before:before.route;
          if(route.stops.some(stop=>!stop.station.isActive)) throw fail('All route stations must be active before publication',422);
        }
        data={status}; verb=operation==='publish'?'published':'archived';
      } else if(operation==='delete') {
        data=resource==='stations'?{isActive:false}:{status:'INACTIVE'}; verb='deactivated';
      } else {
        data={...body}; delete data.expectedRevision;
        if(cfg.collection) { items=data[cfg.collection]; delete data[cfg.collection]; }
        if(resource==='schedules' && data.routeId && data.routeId!==before.routeId && items===undefined) throw fail('Provide the replacement timings when changing a schedule route');
        if(items!==undefined) {
          if(resource==='routes' && await db.trainSchedule.count({where:{routeId:id}})) throw fail('This route is used by a schedule; create a new route version to replace its stops',409);
          await db[cfg.child].deleteMany({where:{[cfg.foreign]:id}});
        }
      }
      if(cfg.versioned) data.revision={increment:1};
      const updated=await db[cfg.model].update({where:{id},data});
      if(items!==undefined) await children(db,cfg,updated,items);
      const after=await load(db,cfg,id);
      if(after.revision===before.revision) return {data:project(resource,after),meta:{unchanged:true}};
      return record(db,resource,cfg,after,identity,verb,previous);
    });
  }
  return {list,get,create,mutate};
}
module.exports = {createCatalogService,resources};
