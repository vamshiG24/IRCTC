const express = require('express');
const helmet = require('helmet');
const { randomUUID } = require('node:crypto');
const { createGatewayContext, requireGatewayAdmin } = require('../shared/gatewayIdentity');
const adminRoutes = require('./routes/admin.route');
const errorHandler = require('./middleware/errorHandler');
function createApp({config,prisma,logger}) {
  if(!config.gatewaySharedSecret || config.gatewaySharedSecret.length<32) throw new Error('Configure the gateway shared secret');
  const app=express();app.disable('x-powered-by'); app.set('trust proxy',config.gatewayTrustedProxy || false);app.use(helmet());
  app.get('/health',(req,res)=>res.json({status:'ok',service:'adminservice'}));
  app.get('/ready',async(req,res)=>{
    try{await prisma.$queryRaw`SELECT event_id FROM admin_outbox_events LIMIT 0`;res.json({status:'ready',service:'adminservice'});}
    catch{res.status(503).json({status:'unavailable',service:'adminservice'});}
  });
  app.use('/internal/catalog',require('./routes/catalogSync.route')({prisma,config}));
  app.use(createGatewayContext({...config,requireGateway:true}));
  app.use((req,res,next)=>{
    req.requestId=req.requestId || randomUUID();res.set('X-Request-ID',req.requestId);res.set('Cache-Control','no-store');
    const started=performance.now();res.once('finish',()=>logger.info('Request completed',{requestId:req.requestId,method:req.method,path:req.path,statusCode:res.statusCode,durationMs:Math.round((performance.now()-started)*100)/100}));next();
  });
  app.use('/api/v1/admin',requireGatewayAdmin,express.json({limit:'64kb',strict:true}),adminRoutes(prisma));
  app.use((req,res)=>res.status(404).json({error:{message:'Admin route not found'}}));
  app.use(errorHandler(logger));return app;
}
module.exports = {createApp};
