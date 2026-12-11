// Loaded before any application imports, including in Next.js worker processes.
const net = require('node:net');
const tls = require('node:tls');
const { syncBuiltinESMExports } = require('node:module');
function allowed(host) { return ['127.0.0.1','localhost','::1','[::1]','::ffff:127.0.0.1'].includes(String(host).toLowerCase()); }
function deny(host) { const error = Error('LOCAL_TEST_EGRESS_BLOCKED: ' + String(host));error.code = 'LOCAL_TEST_EGRESS_BLOCKED';throw error; }
function target(args) {
    let first = args[0];if (Array.isArray(first)) return target(first);
    if (typeof first === 'object' && first !== null) {
        if (first.path) return first.path;return first.host || first.hostname || 'localhost';
    }
    if (typeof first === 'string' && !/^\d+$/.test(first)) return first;
    return typeof args[1] === 'string' ? args[1] : 'localhost';
}
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function(...args) { const host = target(args);if (!allowed(host)) deny(host);return connect.apply(this, args); };
const tlsConnect = tls.connect;
tls.connect = function(...args) { const host = target(args);if (!allowed(host)) deny(host);return tlsConnect.apply(this, args); };
const nativeFetch = globalThis.fetch;
globalThis.fetch = function(input, init) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!allowed(url.hostname) || !['http:','https:'].includes(url.protocol)) return Promise.reject(Object.assign(Error('LOCAL_TEST_EGRESS_BLOCKED: ' + url.hostname), { code: 'LOCAL_TEST_EGRESS_BLOCKED' }));
    return nativeFetch(input, init);
};
syncBuiltinESMExports();
process.env.VEO_LOCAL_EGRESS_GUARD = 'active';
module.exports = { allowed };
