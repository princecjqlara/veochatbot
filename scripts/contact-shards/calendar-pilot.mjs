// Synthetic data only. No credentials, input rows, network client or deployment path.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {PGlite} from '@electric-sql/pglite';

const read=name=>readFileSync(new URL('../../supabase/migrations/'+name+'.sql',import.meta.url),'utf8').replaceAll('\r','');
const prepare=read('202612020006_veo_calendar_compact_prepare');
const linked=read('202612150027_veo_calendar_history');
const extract=(text,start,end)=>{
  const i=text.indexOf(start),j=text.indexOf(end,i+1);
  assert(i>=0&&j>i,'Migration contract changed');
  return text.slice(i,j);
};
const codecs=extract(prepare,'CREATE FUNCTION app_private.veo_calendar_pack_mid','CREATE TABLE app_private.veo_calendar_messages_compact');
const replay=extract(linked,'CREATE FUNCTION veo_routing.calendar_replay','$$;')+'$$;';
const compact='app_private.veo_calendar_messages_compact';
const pageA='00000000-0000-4000-8000-000000000001',pageB='00000000-0000-4000-8000-000000000002';
const setup=`
CREATE SCHEMA app_private;
CREATE SCHEMA veo_routing;
CREATE TABLE public.pages(id uuid PRIMARY KEY,fb_page_id text UNIQUE,veo_enabled boolean);
INSERT INTO pages VALUES ('${pageA}','101',true),('${pageB}','202',false);
${codecs}
CREATE TABLE ${compact}(
  page_id uuid NOT NULL,occurred_at timestamptz NOT NULL,message_id bytea NOT NULL,client_psid bytea NOT NULL,
  outbound boolean NOT NULL,manual_source boolean NOT NULL,history_number int,history_received timestamptz,
  history_digest bytea,history_evidence boolean);
${replay}
`;
const indexes=(table,name)=>`
ALTER TABLE ${table} ADD PRIMARY KEY(page_id,message_id);
CREATE INDEX ${name}_conversation ON ${table}(client_psid,outbound,occurred_at);
CREATE INDEX ${name}_inbound ON ${table}(page_id,occurred_at) WHERE NOT outbound;
CREATE INDEX ${name}_history ON ${table}(page_id,occurred_at) WHERE history_evidence IS NOT NULL;`;

// Same MID and PSID intentionally reused on distinct Pages. Keep timestamp ties,
// microseconds, noncanonical tags, unsigned PSIDs and nullable evidence.
function fixture(rows,depth){
  return `WITH src AS (
    SELECT n,pg,((n-1)/${depth}) AS peer, n%5=0 AS outbound,n%7<>0 AS attached,
      timestamptz '2026-12-10 00:00:00.000031+08' + ((n-1)/2)*interval '1.003001 seconds' AS at
    FROM generate_series(1,${rows/2}) n CROSS JOIN (VALUES ('${pageA}'::uuid),('${pageB}'::uuid)) p(pg)
  )
  INSERT INTO ${compact}
  SELECT pg,at,
    CASE WHEN n%7=0 THEN app_private.veo_calendar_pack_mid('manual/'||n)
         ELSE decode('01'||md5('a'||n)||md5('b'||n)||md5('c'||n),'hex') END,
    app_private.veo_calendar_pack_psid(CASE WHEN peer%23=0 THEN '00/peer-'||peer ELSE (18446744073709551615::numeric-peer)::text END),
    outbound,NOT attached AND outbound,
    CASE WHEN attached THEN 1+(n/500)+CASE WHEN pg='${pageA}' THEN 0 ELSE 1000 END END,
    CASE WHEN attached THEN at+interval '0.000011 seconds' END,
    CASE WHEN attached THEN decode(md5('digest'||n)||md5('other'||n),'hex') END,
    CASE WHEN attached AND n%3<>0 THEN NOT outbound AND n%2=0 END
  FROM src;
  ${indexes(compact,'base')}`;
}

const pack=`
CREATE TEMP TABLE ranked AS
  WITH numbered AS (
    SELECT *, (row_number() OVER w-1)/16 AS part
    FROM ${compact} WHERE history_number IS NOT NULL
    WINDOW w AS (PARTITION BY page_id,client_psid,(occurred_at AT TIME ZONE 'Asia/Manila')::date ORDER BY occurred_at,message_id)
  ), assigned AS (
    SELECT *,dense_rank() OVER (ORDER BY page_id,client_psid,(occurred_at AT TIME ZONE 'Asia/Manila')::date,part)::int AS bucket
    FROM numbered
  )
  SELECT *,row_number() OVER (PARTITION BY bucket ORDER BY occurred_at,message_id)::smallint AS slot,
    count(*) OVER (PARTITION BY bucket) AS occupancy FROM assigned;
CREATE TABLE bundles AS SELECT bucket,page_id,client_psid,min(occurred_at) AS lower_at,max(occurred_at) AS upper_at,
  array_agg(occurred_at ORDER BY slot) AS times,
  array_agg(outbound ORDER BY slot) AS directions,
  array_agg(manual_source ORDER BY slot) AS sources,
  array_agg(history_number ORDER BY slot) AS batches,
  array_agg(history_received ORDER BY slot) AS received,
  array_agg(history_digest ORDER BY slot) AS digests,
  array_agg(history_evidence ORDER BY slot) AS evidence
  FROM ranked WHERE occupancy>=6 GROUP BY bucket,page_id,client_psid;
ALTER TABLE bundles ADD PRIMARY KEY(bucket);
CREATE INDEX bundles_page ON bundles(page_id,lower_at);
CREATE INDEX bundles_peer ON bundles(page_id,client_psid,lower_at);
CREATE TABLE locator AS SELECT page_id,message_id,bucket,slot FROM ranked WHERE occupancy>=6;
ALTER TABLE locator ADD PRIMARY KEY(page_id,message_id);
CREATE UNIQUE INDEX locator_slot ON locator(bucket,slot);
CREATE TABLE hot AS SELECT s.* FROM ${compact} s WHERE NOT EXISTS (
  SELECT FROM locator l WHERE l.page_id=s.page_id AND l.message_id=s.message_id);
${indexes('hot','hot')}
-- Alternative index. A short, nonunique posting list only selects candidate
-- bundles. Full byte identities remain mandatory, including after a collision.
CREATE FUNCTION public.posting(mid bytea) RETURNS int LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT hashtext(encode(mid,'hex')) & 65535
$$;
CREATE TABLE packed AS SELECT b.*,x.ids,x.postings FROM bundles b JOIN (
 SELECT bucket,array_agg(message_id ORDER BY slot) ids,array_agg(public.posting(message_id) ORDER BY slot) postings
 FROM locator GROUP BY bucket
) x USING(bucket);
ALTER TABLE packed ADD PRIMARY KEY(bucket);
CREATE INDEX packed_page ON packed(page_id,lower_at);
CREATE INDEX packed_peer ON packed(page_id,client_psid,lower_at);
CREATE INDEX packed_candidates ON packed USING gin(postings);
CREATE VIEW expanded AS SELECT * FROM hot UNION ALL
 SELECT b.page_id,b.times[i],b.ids[i],b.client_psid,b.directions[i],b.sources[i],
        b.batches[i],b.received[i],b.digests[i],b.evidence[i]
 FROM packed b CROSS JOIN LATERAL generate_subscripts(b.ids,1) i;
CREATE FUNCTION public.packed_hit(pg uuid,mid bytea) RETURNS boolean LANGUAGE sql STABLE STRICT AS $$
 SELECT EXISTS (SELECT FROM hot WHERE page_id=pg AND message_id=mid AND history_number IS NOT NULL)
    OR EXISTS (SELECT FROM packed WHERE page_id=pg AND postings @> ARRAY[public.posting(mid)] AND mid=ANY(ids))
$$;
CREATE FUNCTION public.packed_replay(k text) RETURNS boolean LANGUAGE sql STABLE STRICT AS $$
 SELECT EXISTS(SELECT FROM pages p
 WHERE p.fb_page_id=split_part(k,':',1)
 AND p.fb_page_id||':messaging:'||split_part(k,':',3)=k
 AND public.packed_hit(p.id,app_private.veo_calendar_pack_mid(split_part(k,':',3))))
$$;
CREATE VIEW restored AS SELECT * FROM hot UNION ALL
 SELECT b.page_id,b.times[l.slot],l.message_id,b.client_psid,b.directions[l.slot],b.sources[l.slot],
        b.batches[l.slot],b.received[l.slot],b.digests[l.slot],b.evidence[l.slot]
 FROM locator l JOIN bundles b ON b.bucket=l.bucket AND b.page_id=l.page_id;
DROP TABLE ranked;
`;
const compare=(left,right)=>`SELECT count(*)::int AS differences FROM (
 ((${left}) EXCEPT ALL (${right})) UNION ALL ((${right}) EXCEPT ALL (${left}))
) diff`;
const report=table=>`SELECT page_id,client_psid,(occurred_at AT TIME ZONE 'Asia/Manila')::date AS day,
 count(*) FILTER(WHERE NOT outbound),count(*) FILTER(WHERE outbound),max(occurred_at),
 count(*) FILTER(WHERE history_evidence IS NOT NULL),count(*) FILTER(WHERE history_evidence)
 FROM ${table} GROUP BY 1,2,3`;
const windowed=table=>`SELECT page_id,message_id,occurred_at,history_evidence FROM ${table}
 WHERE page_id='${pageA}' AND history_evidence IS NOT NULL AND history_received<=timestamptz '2026-12-10 01:00+08'
 ORDER BY occurred_at,message_id LIMIT 251`;
const equality=compare('SELECT * FROM '+compact,'SELECT * FROM restored');
const replayLocator=replay.replace('veo_routing.calendar_replay','veo_routing.pilot_replay').replace(compact,'public.restored');

export async function runPilot({rows=8192,depth=24}={}){
  assert(Number.isInteger(rows)&&rows>=64&&rows<=32768&&rows%2===0);
  assert(Number.isInteger(depth)&&depth>0&&depth<=512);
  const db=new PGlite('memory://');
  const scalar=async sql=>Object.values((await db.query(sql)).rows[0])[0];
  try {
    await db.exec(setup+fixture(rows,depth)+pack+replayLocator);
    const authoritative=async()=>await scalar(equality)===0?'restored':compact;
    const safePacked=async()=>await scalar(compare('SELECT * FROM '+compact,'SELECT * FROM expanded'))===0 &&
      !await scalar('SELECT EXISTS(SELECT FROM packed b CROSS JOIN LATERAL generate_subscripts(b.ids,1) i WHERE b.postings[i] IS DISTINCT FROM public.posting(b.ids[i]))');
    assert.equal(await authoritative(),'restored');
    assert.equal(await scalar(compare(report(compact),report('restored'))),0);
    assert.equal(await scalar(compare(windowed(compact),windowed('restored'))),0);
    assert(await safePacked());
    assert.equal(await scalar(compare(report(compact),report('expanded'))),0);
    assert.equal(await scalar(compare(windowed(compact),windowed('expanded'))),0);
    const probes=(await db.query(`WITH samples AS (
        SELECT p.fb_page_id||':messaging:'||app_private.veo_calendar_unpack_mid(c.message_id) AS k,
               c.history_number IS NOT NULL AS expected
        FROM ${compact} c JOIN pages p ON p.id=c.page_id
        ORDER BY c.occurred_at,c.page_id,c.message_id LIMIT 80
      ), cases AS (SELECT * FROM samples UNION ALL SELECT '101:messaging:absent',false
        UNION ALL SELECT '101:wrong:absent',false UNION ALL SELECT k||':extra',false FROM samples)
      SELECT k,expected,veo_routing.calendar_replay(k) AS original,veo_routing.pilot_replay(k) AS reconstructed,
        public.packed_replay(k) AS packed FROM cases`)).rows;
    assert(probes.every(p=>p.original===p.expected&&p.reconstructed===p.expected&&p.packed===p.expected));
    const sizes={};
    for(const [name,t] of Object.entries({baseline:compact,hot:'hot',bundles:'bundles',locator:'locator'})){
      sizes[name]=await scalar(`SELECT pg_total_relation_size('${t}')::int`);
    }
    const candidate=sizes.hot+sizes.bundles+sizes.locator;
    const packed=sizes.hot+await scalar("SELECT pg_total_relation_size('packed')::int");
    const grouped=await scalar('SELECT count(*)::int FROM locator');
    const fallbacks=[];
    for(const [issue,sql] of grouped?[
      ['missing locator','DELETE FROM locator WHERE ctid=(SELECT ctid FROM locator LIMIT 1)'],
      ['bad digest',"UPDATE bundles SET digests[1]=decode(repeat('00',32),'hex') WHERE bucket=(SELECT min(bucket) FROM bundles)"]
    ]:[['missing hot row','DELETE FROM hot WHERE ctid=(SELECT ctid FROM hot LIMIT 1)']]){
      await db.exec('BEGIN;'+sql);
      assert.equal(await authoritative(),compact);
      assert.equal(await scalar('SELECT count(*)::int FROM '+compact),rows);
      await db.exec('ROLLBACK');
      fallbacks.push(issue);
    }
    assert.equal(await authoritative(),'restored');
    if(grouped){
      await db.exec(`BEGIN;UPDATE packed SET postings=array_append(postings,public.posting('absent'::bytea))`);
      assert.equal(await scalar("SELECT public.packed_hit('"+pageA+"','absent'::bytea)"),false);
      await db.exec('ROLLBACK; BEGIN; UPDATE packed SET postings=ARRAY[]::integer[]');
      assert.equal(await safePacked(),false);
      await db.exec('ROLLBACK');
      fallbacks.push('missing posting list');
    }
    return {synthetic:true,productionConnections:0,rows,depth,grouped,bytes:{...sizes,candidate,packed},
      bytesPerMessage:{baseline:sizes.baseline/rows,candidate:candidate/rows,packed:packed/rows},
      packedSavingsPct:Number(((1-packed/sizes.baseline)*100).toFixed(2)),
      savingsPct:Number(((1-candidate/sizes.baseline)*100).toFixed(2)),
      exactDifferences:0,replayChecks:probes.length,reportDifferences:0,verifiedFallbacks:fallbacks};
  } finally {await db.close();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv.length!==2) throw Error('No arguments accepted. Synthetic offline dry run only.');
  for(const depth of [24,2])console.log(JSON.stringify(await runPilot({depth})));
}
