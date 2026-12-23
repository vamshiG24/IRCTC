const {Router}=require('express');const express=require('express');const {timingSafeEqual}=require('node:crypto');const {createHoldService}=require('../services/holds');
module.exports=({prisma,config,now})=>{
 const router=Router();const holds=createHoldService({prisma,holdSeconds:config.bookingHoldSeconds,now});
 router.use((req,res,next)=>{const expected=config.bookingInventorySecret,actual=req.get('X-Booking-Service-Key');if(!expected||expected.length<32)return res.status(503).json({error:{message:'Booking integration is not configured'}});if(typeof actual!=='string'||Buffer.byteLength(actual)!==Buffer.byteLength(expected)||!timingSafeEqual(Buffer.from(actual),Buffer.from(expected)))return res.status(403).json({error:{message:'Booking service authentication required'}});res.set('Cache-Control','no-store');next();});
 router.use(express.json({limit:'4kb'}));
 const handle=fn=>async(req,res,next)=>{try{res.json({data:await fn(req)});}catch(error){next(error);}};
 router.post('/:id/hold',handle(req=>holds.create(req.params.id,req.body)));
 router.post('/:id/confirm',handle(req=>holds.confirm(req.params.id,req.body)));
 router.post('/:id/release',handle(req=>holds.release(req.params.id,req.body)));
 router.get('/:id/hold',handle(req=>holds.get(req.params.id,req.query.userId)));
 return router;
};
