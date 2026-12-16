function createInventorySync({pool,projection,config,logger,fetcher=fetch}){
 let stopped=false,running=false,timer,pending;
 async function sync(){
  if(running)throw new Error('Inventory sync already running');running=true;
  try{
   if(!config.inventorySyncSecret||config.inventorySyncSecret.length<32)throw new Error('Configure inventory synchronization');
   let cursor;
   do{
    if(stopped)throw new Error('Inventory synchronization stopped');
    const url=new URL('/internal/inventory/snapshot',config.inventoryServiceUrl);url.searchParams.set('limit','1');if(cursor)url.searchParams.set('cursor',cursor);
    const response=await fetcher(url,{headers:{'X-Inventory-Sync-Key':config.inventorySyncSecret},signal:AbortSignal.timeout(35000)});
    if(!response.ok){await response.body?.cancel();throw new Error('Inventory snapshot unavailable');}
    const chunks=[];let bytes=0;for await(const chunk of response.body){bytes+=chunk.length;if(bytes>4000000)throw new Error('Inventory page too large');chunks.push(Buffer.from(chunk));}
    const page=JSON.parse(Buffer.concat(chunks).toString());if(!Array.isArray(page.events)||page.events.length>8||!(page.nextCursor===null||typeof page.nextCursor==='string'))throw new Error('Invalid inventory page');
    for(const event of page.events)await projection.apply(event,{snapshot:true});
    if(page.nextCursor===cursor)throw new Error('Inventory cursor did not advance');cursor=page.nextCursor;
   }while(cursor);
   await pool.query(`INSERT INTO search_metadata(key,value) VALUES('inventory_sync_completed',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,[{completedAt:new Date().toISOString()}]);
   logger.info('Inventory synchronization complete');
  }finally{running=false;}
 }
 function start(){let attempts=0;
  function tick(){pending=sync().then(()=>{attempts=0;}).catch(()=>{attempts++;logger.warn('Inventory synchronization will be retried',{attempts});}).finally(()=>{if(!stopped)timer=setTimeout(tick,attempts?Math.min(60000,1000*2**Math.min(attempts,6)):300000);});}tick();
  return async()=>{stopped=true;clearTimeout(timer);await pending;};
 }
 return{sync,start};
}
module.exports={createInventorySync};
