import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { dumpChecksums } from './dump-checksums.mjs';
let folder,index=0;
beforeAll(async()=>{folder=await fs.mkdtemp(path.join(os.tmpdir(),'veo-backup-checksums-'));});
afterAll(async()=>{for(const file of await fs.readdir(folder))await fs.unlink(path.join(folder,file));await fs.rmdir(folder);});
async function read(text){const file=path.join(folder,String(index++)+'.sql');await fs.writeFile(file,text);return dumpChecksums(file);}
const copy=(rows,columns='id, text')=>`COPY public.example (${columns}) FROM stdin;\n${rows.map(row=>row+'\n').join('')}\\.\n`;
describe('backup COPY reconciliation',()=>{
    it('accepts row reordering while preserving escaped fields and sequence positions',async()=>{
        const sequence="SELECT pg_catalog.setval('public.example_id_seq', 12, true);\n";
        expect(await read(copy(['1\thello\\nworld','2\t\\N'])+sequence)).toEqual(await read(copy(['2\t\\N','1\thello\\nworld'])+sequence));
    });
    it('detects missing, duplicated, altered rows, column changes and changed sequence positions',async()=>{
        const baseline=await read(copy(['1\ta','2\tb']));
        for(const value of [copy(['1\ta']),copy(['1\ta','2\tb','2\tb']),copy(['1\ta','2\tx']),copy(['1\ta','2\tb'],'text, id')])expect(await read(value)).not.toEqual(baseline);
        expect(await read(copy(['1\ta'])+"SELECT pg_catalog.setval('public.seq', 2, true);\n")).not.toEqual(await read(copy(['1\ta'])+"SELECT pg_catalog.setval('public.seq', 3, true);\n"));
    });
    it('rejects truncated and repeated COPY sections',async()=>{
        await expect(read('COPY public.example (id) FROM stdin;\n1\n')).rejects.toThrow('Incomplete');
        await expect(read(copy([])+copy([]))).rejects.toThrow('Repeated');
    });
});
