import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {withLocalDb} from './lib/veo-local-identity-db.mjs';
import {packPage,verifyPair,recoverCopy} from './lib/veo-archive-packing-trial.mjs';
import {decodeEventKey,sha256} from '../src/lib/veo-event-archive-codec.mjs';

const read=p=>readFileSync(p,'utf8').replaceAll('\r\n','\n');
const page='00000000-0000-4000-8000-000000000002';
const schema='CREATE SCHEMA app_private;'+
 read('supabase/migrations/202612020002_veo_completed_event_archives.sql').match(/CREATE FUNCTION app_private\.veo_archive_key\(p_key text\)[\s\S]*?END \$\$;/)[0]+
 read('supabase/migrations/202612020006_veo_calendar_compact_prepare.sql').match(/CREATE FUNCTION app_private\.veo_calendar_pack_mid[\s\S]*?(?=CREATE FUNCTION app_private\.veo_calendar_pack_psid)/)[0]+
 read('scripts/sql/veo-shared-identity-trial.sql');
const lines=['111:messaging:m_YWJj','legacy','111:messaging:m_YWJk','111:standby:m_YWJj',
    '111:messaging:m_YWJl','222:messaging:m_YWJj'].map(event_key=>JSON.stringify({
        event_key,page_id:page,status:'done',lease_until:null,last_error:null,occurred_at:'2020-01-02T12:00:00.123456Z',
        received_at:'2020-01-02T12:01:01Z',payload:{text:'Test 🌱'}}));
const insert=(db,line)=>db.query(`INSERT INTO trial.inbox
    SELECT $1::text::jsonb->>'event_key',($1::text::jsonb->>'page_id')::uuid,($1::text::jsonb->>'occurred_at')::timestamptz,$1::text
    ON CONFLICT DO NOTHING`,[line]);
const sum=rows=>sha256(Buffer.from(rows.join('\n')+'\n'));
const finish=(db,n,rows,digest=sum(rows))=>db.query('SELECT trial.finish($1,$2,$3,$4) n',[n,page,rows,digest]);
const loaded=async(db,rows)=>{
    await db.query(schema);
    await db.query('INSERT INTO trial.pages VALUES($1,\'111\')',[page]);
    await db.query(`INSERT INTO trial.calendar(page_id,at_time,mid,manual)
        SELECT $1,'2020-01-02T12:00:00.123456Z'::timestamptz+delta,app_private.veo_calendar_pack_mid(mid),manual
        FROM (VALUES('m_YWJj',false,interval '0'),('m_YWJk',true,interval '0'),('m_YWJl',false,interval '1 microsecond')) v(mid,manual,delta)`,[page]);
    for(const line of rows)assert.equal((await insert(db,line)).rowCount,1);
};
const identities=async db=>(await db.query('SELECT event_key FROM trial.replay ORDER BY num,ord')).rows.map(r=>decodeEventKey(r.event_key));
const cases=[];
await withLocalDb(async(db,connect)=>{
    const b=await connect();
    await loaded(db,lines);
    const chunks=[];
    for await(const chunk of packPage(lines,page,'tenant',Date.now()))chunks.push(chunk);
    assert.equal(chunks.length,1);
    const {compressed,manifest}=chunks[0],backup=Buffer.from(compressed);
    const records=await verifyPair(compressed,backup,manifest);
    assert.deepEqual(records,lines);
    const changed=[...lines];changed[1]=changed[1].replace('Test','altered');
    await assert.rejects(finish(db,1,changed),/Changed or protected/);
    assert.deepEqual(await identities(db),[]);
    assert.equal((await db.query('SELECT * FROM trial.inbox')).rowCount,lines.length);
    cases.push('changed second line rolls back all writes');
    await b.query('BEGIN');
    await b.query('SELECT trial.busy($1)',[JSON.parse(lines[0]).event_key]);
    await assert.rejects(finish(db,1,lines),{code:'55P03'});
    await b.query('ROLLBACK');
    cases.push('busy delivery defers movement');
    await db.query('BEGIN');
    await finish(db,1,lines);
    await db.query('ROLLBACK');
    assert.deepEqual(await identities(db),[]);
    cases.push('interrupted transaction retains originals');
    await db.query('BEGIN');
    await finish(db,1,lines,manifest.sha256);
    await assert.rejects(finish(b,2,lines),{code:'55P03'});
    assert.equal((await b.query('SELECT FROM trial.manifest WHERE num=2')).rowCount,0);
    cases.push('second simultaneous archive writer leaves no orphan manifest');
    const delivery=insert(b,lines[0]);
    let blocked=false;
    for(let i=0;i<25 && !blocked;i++){
        blocked=(await db.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) busy',[b.processID])).rows[0].busy;
        if(!blocked)await wait(15);
    }
    assert(blocked);
    await db.query('COMMIT');
    assert.equal((await delivery).rowCount,0);
    assert.equal((await finish(db,1,lines)).rows[0].n,lines.length);
    await assert.rejects(finish(db,1,changed),/Manifest differs/);
    cases.push('concurrent delivery blocks then skips','idempotent retry and changed manifest');
    for(const row of lines)assert.equal((await insert(b,row)).rowCount,0);
    assert.equal((await db.query('SELECT * FROM trial.calendar WHERE num IS NOT NULL')).rowCount,1);
    assert.equal((await db.query('SELECT * FROM trial.extras')).rowCount,5);
    const original=lines.map(s=>JSON.parse(s).event_key);
    assert.deepEqual(await identities(db),original);
    cases.push('manual, mismatched timestamp, channel, Page and legacy fallback');
    for(const sql of ["UPDATE trial.pages SET facebook='222'",'DELETE FROM trial.calendar WHERE num=1',
        'UPDATE trial.calendar SET ord=10 WHERE num=1','DELETE FROM trial.extras','DELETE FROM trial.manifest']){
        await assert.rejects(db.query(sql),/Protected replay identity/);
    }
    await db.query('CREATE ROLE ordinary; GRANT USAGE ON SCHEMA trial TO ordinary; SET ROLE ordinary');
    for(const sql of ["INSERT INTO trial.extras VALUES('z',1,1)","UPDATE trial.calendar SET num=1,ord=1",
        'TRUNCATE trial.calendar','SELECT trial.move(1,1,\'{}\')'])await assert.rejects(db.query(sql),{code:'42501'});
    await db.query('RESET ROLE');
    cases.push('linked history and external Page protected','ordinary role cannot bypass writer');
    await db.query('CREATE DATABASE trial_restore');
    const restored=await connect('trial_restore');
    const recovered=await recoverCopy(backup,manifest);
    await loaded(restored,recovered);
    await finish(restored,1,recovered,manifest.sha256);
    assert.deepEqual(await identities(restored),original);
    cases.push('backup plus calendar fixture rebuild in separate database');
});
console.log(JSON.stringify({postgres:'17.12',passed:true,cases},null,2));
