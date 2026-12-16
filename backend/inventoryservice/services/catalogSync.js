const {validateEvent}=require('./catalogValidation');
function createCatalogSync({prisma,projection,config,logger,fetcher=fetch}){
 let running=false;let stopRequested=false;let timer;let pending;
 async function sync(){
  if(running)throw Object.assign(new Error('A catalogue sync is already running'),{statusCode:409});
  if(!config.catalogSyncSecret||config.catalogSyncSecret.length<32)throw new Error('Configure CATALOG_SYNC_SECRET');
  running=true;
  try{
   for(const resource of ['stations','trains','schedules']){
    let cursor;
    do{
     if(stopRequested)throw new Error('Catalogue sync stopped');
     const url=new URL('/internal/catalog/snapshot',config.adminServiceUrl);url.searchParams.set('resource',resource);url.searchParams.set('limit','10');if(cursor)url.searchParams.set('cursor',cursor);
     const response=await fetcher(url,{headers:{'X-Catalog-Sync-Key':config.catalogSyncSecret},signal:AbortSignal.timeout(15000)});
     if(!response.ok){await response.body?.cancel();throw new Error('Catalogue snapshot unavailable');}
     const chunks=[];let bytes=0;
     for await(const chunk of response.body){bytes+=chunk.length;if(bytes>2000000)throw new Error('Catalogue page is too large');chunks.push(Buffer.from(chunk));}
     const page=JSON.parse(Buffer.concat(chunks).toString());
     if(!Array.isArray(page.events)||page.events.length>10||!(page.nextCursor===null||typeof page.nextCursor==='string'))throw new Error('Invalid catalogue page');
     for(const event of page.events)await projection.apply(validateEvent(event));
     if(page.nextCursor===cursor)throw new Error('Catalogue cursor did not advance');cursor=page.nextCursor;
    }while(cursor);
   }
   await prisma.inventoryCheckpoint.upsert({where:{key:'initial_sync_completed'},create:{key:'initial_sync_completed',value:{completedAt:new Date().toISOString()}},update:{value:{completedAt:new Date().toISOString()}}});
   logger.info('Catalogue synchronization complete');
  }finally{running=false;}
 }
 function start(onSuccess=async()=>{}){
  let attempts=0;
  async function tick(){
   pending=sync().then(async()=>{attempts=0;await onSuccess();}).catch(()=>{attempts++;logger.warn('Catalogue synchronization will be retried',{attempts});}).finally(()=>{
    if(!stopRequested)timer=setTimeout(tick,attempts?Math.min(60000,1000*2**Math.min(attempts,6)):300000);
   });
  }
  tick();return async()=>{stopRequested=true;clearTimeout(timer);await pending;};
 }
 return{sync,start,get running(){return running;}};
}
module.exports={createCatalogSync};
