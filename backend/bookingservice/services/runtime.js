const {createFares}=require('./fares');const {createNotifications}=require('./notifications');
const {createBookings}=require('./bookings');const {createInventoryClient}=require('./inventoryClient');const {createSaga}=require('./saga');const {createEventHandler}=require('./events');const {createConsumer}=require('../consumers/events');const {createPublisher}=require('./publisher');
function createRuntime({prisma,kafka,config,logger}){
 const inventory=createInventoryClient({config});const saga=createSaga({prisma,inventory,config,logger});const handler=createEventHandler({prisma,config});const consumer=createConsumer({kafka,config,handler,logger});const producer=kafka.producer({allowAutoTopicCreation:false,idempotent:true,maxInFlightRequests:1});const publisher=createPublisher({prisma,logger,send:(event,key)=>producer.send({topic:event.type.startsWith('booking.')?config.notificationTopic:config.paymentCommandTopic,acks:-1,messages:[{key,value:JSON.stringify(event)}]})});
 const notifications=createNotifications({prisma,config});const stops=[];function poll(fn){let timer,pending,stopped=false;function tick(){pending=fn().catch(()=>logger.error('Booking background cycle failed')).finally(()=>{if(!stopped)timer=setTimeout(tick,1000);});}tick();return async()=>{stopped=true;clearTimeout(timer);await pending;};}
 async function start(){for(const value of[config.bookingInventorySecret,config.paymentEventSecret])if(!value||value.length<32)throw new Error('Configure booking integration secrets');await prisma.$queryRaw`SELECT id FROM bookings LIMIT 0`;await producer.connect();await consumer.start();stops.push(poll(()=>saga.run()),poll(()=>publisher.run()),poll(()=>notifications.run()));}
 async function ready(){try{await prisma.$queryRaw`SELECT 1`;return consumer.state.ready;}catch{return false;}}
 async function stop(){for(const stop of stops)await stop();await consumer.stop();await producer.disconnect();inventory.close();}
 return{start,stop,ready,saga,consumer,publisher,notifications,fares:createFares({prisma}),bookings:createBookings({prisma,config})};
}
module.exports={createRuntime};
