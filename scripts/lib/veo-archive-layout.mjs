// Session-local archive layout experiment. No changes to the live commit path.
// Every hint match must be checked against the complete canonical key bytes.
export const createLayouts = [
    `CREATE TEMP TABLE grouped_keys(archive_number integer PRIMARY KEY,
        ids bytea[] NOT NULL CHECK(cardinality(ids) BETWEEN 1 AND 250 AND array_position(ids,NULL) IS NULL)) ON COMMIT DROP`,
    `CREATE TEMP TABLE small_reports(archive_number integer PRIMARY KEY,senders integer[] NOT NULL,events jsonb NOT NULL) ON COMMIT DROP`,
    `CREATE FUNCTION pg_temp.short_tag(k bytea) RETURNS integer LANGUAGE sql IMMUTABLE STRICT
      SET search_path=pg_catalog AS $$ SELECT ('x'||left(encode(sha256(k),'hex'),4))::bit(16)::int $$`,
    `CREATE FUNCTION pg_temp.replay_tags(ids bytea[]) RETURNS integer[] LANGUAGE sql IMMUTABLE STRICT
      SET search_path=pg_catalog AS $$ SELECT ARRAY(SELECT pg_temp.short_tag(v) FROM unnest(ids) v) $$`,
    // Tag 1 is the canonical URL-safe base64 message ID after 10 header bytes.
    // Tag 0 (arbitrary text) and tag 2 (hex) stay in the report unchanged.
    `CREATE FUNCTION pg_temp.mid(k bytea) RETURNS text LANGUAGE sql IMMUTABLE STRICT
      SET search_path=pg_catalog AS $$ SELECT CASE WHEN length(k)>10 AND get_byte(k,0)=1 THEN
       'm_'||rtrim(replace(translate(encode(substring(k FROM 11),'base64'),'+/','-_'),E'\\n',''),'=') END $$`,
    `CREATE FUNCTION pg_temp.encode_projection(body jsonb,ids bytea[]) RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT
      SET search_path=pg_catalog AS $$
      WITH src AS MATERIALIZED (
        SELECT v,n,CASE WHEN v ? 'prefix' AND NOT v ? 'slot' AND v#>>'{msgs,0,m}' LIKE 'm_%'
         THEN array_position(ids,app_private.veo_archive_key((v->>'prefix')||(v#>>'{msgs,0,m}'))) END AS slot
        FROM jsonb_array_elements(body) WITH ORDINALITY AS a(v,n)
      )
      SELECT coalesce(jsonb_agg(CASE WHEN slot IS NOT NULL AND pg_temp.mid(ids[slot])=v#>>'{msgs,0,m}'
        THEN (v#-'{msgs,0,m}')||jsonb_build_object('slot',slot) ELSE v END ORDER BY n),'[]') FROM src
      $$`,
    `CREATE FUNCTION pg_temp.decode_projection(body jsonb,ids bytea[]) RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT
      SET search_path=pg_catalog AS $$
      SELECT coalesce(jsonb_agg(CASE WHEN v ? 'slot' THEN jsonb_set(v-'slot','{msgs,0,m}',
        to_jsonb(pg_temp.mid(ids[(v->>'slot')::int]))) ELSE v END ORDER BY n),'[]')
      FROM jsonb_array_elements(body) WITH ORDINALITY AS a(v,n)
      $$`
];
export const packKeys = `INSERT INTO pg_temp.grouped_keys(archive_number,ids)
    SELECT archive_number,array_agg(event_key ORDER BY ordinal) FROM pg_temp.replay
    WHERE archive_number BETWEEN $1 AND $2 GROUP BY archive_number
    HAVING min(ordinal)=0 AND max(ordinal)=count(*)-1`;
export const packReports = `INSERT INTO pg_temp.small_reports
    SELECT r.archive_number,r.senders,pg_temp.encode_projection(r.events,g.ids)
    FROM pg_temp.reports r JOIN pg_temp.grouped_keys g USING(archive_number)
    WHERE r.archive_number BETWEEN $1 AND $2`;
export const indexTags = `CREATE INDEX replay_tags_gin ON pg_temp.grouped_keys USING gin(pg_temp.replay_tags(ids)) WITH(fastupdate=off)`;
export const verifyGroups = `WITH decoded AS MATERIALIZED (
    SELECT s.archive_number,s.senders,pg_temp.decode_projection(s.events,g.ids) events,g.ids,
        (SELECT count(*) FROM jsonb_array_elements(s.events) v WHERE v ? 'slot') AS reused
    FROM pg_temp.small_reports s JOIN pg_temp.grouped_keys g USING(archive_number)
    WHERE s.archive_number BETWEEN $1 AND $2
)
SELECT count(*)::int AS groups,coalesce(sum(reused),0)::int AS reused,
    coalesce(sum(cardinality(d.ids)),0)::int AS keys,coalesce(sum(jsonb_array_length(r.events)),0)::int AS events,
    bool_and(d.events IS NOT DISTINCT FROM r.events AND d.senders IS NOT DISTINCT FROM r.senders) AS reports_match,
    (SELECT count(*)::int FROM pg_temp.replay k LEFT JOIN decoded x USING(archive_number)
        WHERE k.archive_number BETWEEN $1 AND $2 AND x.ids[k.ordinal+1] IS DISTINCT FROM k.event_key) AS mismatches
FROM decoded d JOIN pg_temp.reports r USING(archive_number)`;
export const layoutSizes = `SELECT pg_total_relation_size('pg_temp.replay')::int AS original_keys,
    pg_total_relation_size('pg_temp.reports')::int AS original_reports,
    pg_total_relation_size('pg_temp.grouped_keys')::int AS packed_keys,
    pg_relation_size('pg_temp.replay_tags_gin')::int AS tag_index,
    pg_total_relation_size('pg_temp.small_reports')::int AS packed_reports`;

export const probe = `SELECT archive_number,array_position(ids,$1::bytea)-1 AS ordinal FROM pg_temp.grouped_keys
    WHERE pg_temp.replay_tags(ids) @> ARRAY[pg_temp.short_tag($1::bytea)] AND array_position(ids,$1::bytea) IS NOT NULL`;

// Test one known hit and a guaranteed miss for each sampled group. The zero
// length byte string is excluded by the original codec, as is tag 255.
export const probes = `CREATE TEMP TABLE probes ON COMMIT DROP AS
    WITH picked AS (SELECT archive_number,ids[cardinality(ids)] AS event_key,cardinality(ids)-1 AS ordinal
        FROM pg_temp.grouped_keys ORDER BY archive_number LIMIT 256)
    SELECT * FROM picked UNION ALL
    SELECT NULL::int,decode('ff','hex')||event_key,NULL::int FROM picked`;
export const checkProbe = grouped => `SELECT count(*)::int n,
    count(*) FILTER(WHERE (p.archive_number,p.ordinal) IS DISTINCT FROM (k.archive_number,k.ordinal))::int AS errors
    FROM pg_temp.probes p LEFT JOIN LATERAL (
      ${grouped ? probe.replaceAll('$1::bytea','p.event_key') :
          'SELECT archive_number,ordinal FROM pg_temp.replay WHERE event_key=p.event_key'} OFFSET 0
    ) k ON true`;
