import { createReadStream } from 'node:fs';
import readline from 'node:readline';
import { createHash } from 'node:crypto';

/** Compare COPY rows without depending on physical PostgreSQL row order. */
export async function dumpChecksums(file) {
    const tables={},sequences=[],modulus=(1n<<256n)-1n;let current;
    for await(const line of readline.createInterface({input:createReadStream(file),crlfDelay:Infinity})) {
        if(current) {
            if(line==='\\.'){current=null;continue;}
            const hash=BigInt('0x'+createHash('sha256').update(line+'\n').digest('hex'));
            current.rows++;current.sum=(current.sum+hash)&modulus;current.xor^=hash;
        }else if(line.startsWith('COPY ')&&line.endsWith(' FROM stdin;')) {
            const header=line.slice(5,-12);
            if(tables[header])throw Error('Repeated COPY table in the snapshot');
            current=tables[header]={rows:0,sum:0n,xor:0n};
        }else if(line.startsWith('SELECT pg_catalog.setval('))sequences.push(line);
    }
    if(current)throw Error('Incomplete COPY stream');
    return {tables:Object.fromEntries(Object.entries(tables).sort(([a],[b])=>a.localeCompare(b)).map(([name,value])=>[name,{
        rows:value.rows,sha256Sum:value.sum.toString(16).padStart(64,'0'),sha256Xor:value.xor.toString(16).padStart(64,'0')
    }])),sequences:sequences.sort()};
}
