import dgram from 'node:dgram';
import { ROOT, writeJson } from './config.mjs';
import path from 'node:path';
const report={at:new Date().toISOString(),readOnly:true,routerMappingsChanged:0,devices:[]};
const socket=dgram.createSocket('udp4'),locations=new Set();
await new Promise(resolve=>socket.bind(0,'0.0.0.0',resolve));
socket.on('message',message=>{const location=/^location:\s*(\S+)\s*$/im.exec(message.toString())?.[1];if(location)locations.add(location);});
for(const target of ['urn:schemas-upnp-org:device:InternetGatewayDevice:1','urn:schemas-upnp-org:service:WANIPConnection:1']){
    const message=Buffer.from('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: '+target+'\r\n\r\n');
    await new Promise(resolve=>socket.send(message,1900,'239.255.255.250',()=>resolve()));
}
await new Promise(resolve=>setTimeout(resolve,4000));socket.close();
for(const address of locations){
    try{
        const location=new URL(address);if(location.protocol!=='http:'||!/^192\.168\.1\.\d+$/.test(location.hostname))continue;
        const r=await fetch(location,{signal:AbortSignal.timeout(5000)});if(!r.ok)continue;const xml=await r.text();
        const device={description:location.origin,model:/<modelName>([^<]+)/.exec(xml)?.[1],wan:[]};
        for(const match of xml.matchAll(/<service>([\s\S]*?)<\/service>/g)){
            const type=/<serviceType>([^<]+)/.exec(match[1])?.[1],control=/<controlURL>([^<]+)/.exec(match[1])?.[1];
            if(!type||!control||!/WAN(?:IP|PPP)Connection:/.test(type))continue;
            const url=new URL(control,location);if(url.origin!==location.origin)continue;
            const response=await fetch(url,{method:'POST',headers:{'content-type':'text/xml; charset="utf-8"','SOAPAction':'"'+type+'#GetExternalIPAddress"'},
                body:'<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:GetExternalIPAddress xmlns:u="'+type+'"/></s:Body></s:Envelope>',signal:AbortSignal.timeout(5000)});
            const body=await response.text(),ip=/<NewExternalIPAddress>([^<]+)/.exec(body)?.[1];
            device.wan.push({service:type,httpStatus:response.status,address:ip,publicV4:!!ip&&!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.)/.test(ip)});
        }
        report.devices.push(device);
    }catch(error){report.discoveryError=error.code||error.name;}
}
report.directPublicV4Discovered=report.devices.some(device=>device.wan.some(wan=>wan.publicV4));
await writeJson(path.join(ROOT,'evidence/network-inspection.json'),report);console.log(JSON.stringify(report));
