const config=require('./config');
const prisma=require('./config/prisma');
const logger=require('./config/logger');
const {pool}=require('./config/database');
const {producer,connectKafka,disconnectKafka}=require('./config/kafka');
const {createCatalogPublisher}=require('./events/catalogPublisher');
const {createApp}=require('./app');
let server;let stopPublisher;let stopping=false;
const publisher=createCatalogPublisher({pool,logger,send:async(event,key)=>{
  await connectKafka();await producer.send({topic:config.catalogTopic,acks:-1,timeout:10000,messages:[{key,value:JSON.stringify(event)}]});
}});
async function shutdown(){
  if(stopping)return;stopping=true;const timer=setTimeout(()=>process.exit(1),30000);timer.unref();
  if(server?.listening)await new Promise(resolve=>server.close(resolve));
  if(stopPublisher)await stopPublisher();await disconnectKafka();await pool.end();await prisma.$disconnect();clearTimeout(timer);
}
async function start(){
  await prisma.$queryRaw`SELECT event_id FROM admin_outbox_events LIMIT 0`;
  const app=createApp({config,prisma,logger});server=app.listen(config.port);
  server.on('listening',()=>{stopPublisher=publisher.start();logger.info('Admin service running',{port:config.port});});
  server.on('error',fail);
}
function fail(){logger.error('Admin service startup or shutdown failed');shutdown().finally(()=>process.exit(1));}
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>shutdown().catch(fail));
start().catch(fail);
