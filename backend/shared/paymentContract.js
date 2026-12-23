const {createHmac,timingSafeEqual}=require('node:crypto');
function canonical(value){if(value===null||typeof value!=='object')return JSON.stringify(value);if(Array.isArray(value))return'['+value.map(canonical).join(',')+']';return'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';}
function signature(event,secret){if(!secret||secret.length<32)throw new Error('Configure payment event secret');const {signature:ignored,...body}=event;return createHmac('sha256',secret).update(canonical(body)).digest('hex');}
function sign(event,secret){return{...event,signature:signature(event,secret)};}
function verify(event,secret){if(!event||typeof event!=='object'||typeof event.signature!=='string'||!/^[a-f0-9]{64}$/.test(event.signature))return false;return timingSafeEqual(Buffer.from(event.signature,'hex'),Buffer.from(signature(event,secret),'hex'));}
module.exports={sign,verify,canonical};
