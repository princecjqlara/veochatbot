const net = require('node:net');
const tls = require('node:tls');
const { syncBuiltinESMExports } = require('node:module');
if (process.env.VEO_LOCAL_BACKEND !== 'true' || process.env.VEO_LOCAL_KIND !== 'veo-local-production-v1') throw Error('Explicit local production identity required');
function allowed(host) {
    const value = String(host).toLowerCase();
    if (['127.0.0.1','localhost','::1','[::1]','::ffff:127.0.0.1'].includes(value)) return true;
    if (process.env.VEO_BACKEND_STAGE === 'true') return false;
    return !/(^|\.)(supabase\.co|supabase\.com)$/.test(value);
}
function deny(host) { throw Object.assign(Error('Local backend rejected external destination: ' + String(host)), { code:'LOCAL_BACKEND_DESTINATION_BLOCKED' }); }
function target(args) { const first=args[0];if(Array.isArray(first))return target(first);if(first&&typeof first==='object')return first.path||first.host||first.hostname||'localhost';
    if(typeof first==='string'&&!/^\d+$/.test(first))return first;return typeof args[1]==='string'?args[1]:'localhost'; }
const connect=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args){const host=target(args);if(!allowed(host))deny(host);return connect.apply(this,args);};
const secureConnect=tls.connect;
tls.connect=function(...args){const host=target(args);if(!allowed(host))deny(host);return secureConnect.apply(this,args);};
const nativeFetch=globalThis.fetch;
globalThis.fetch=function(input,init){const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);
    if(!allowed(url.hostname))return Promise.reject(Object.assign(Error('Local backend rejected external destination'),{code:'LOCAL_BACKEND_DESTINATION_BLOCKED'}));return nativeFetch(input,init);};
syncBuiltinESMExports();
module.exports={allowed};
