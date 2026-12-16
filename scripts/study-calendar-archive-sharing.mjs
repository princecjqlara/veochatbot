// Local synthetic model for the December 15 overlap counts. No hosted connection.
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
const db=await PGlite.create();
const one=async sql=>(await db.query(sql)).rows[0];
try {
    await db.exec(`BEGIN; SET LOCAL work_mem='4MB'; SET LOCAL maintenance_work_mem='8MB';
        CREATE TEMP TABLE base(page_id uuid NOT NULL,occurred_at timestamptz NOT NULL,
        message_id bytea NOT NULL,client_psid bytea NOT NULL,outbound boolean NOT NULL,manual_source boolean NOT NULL);
        CREATE TEMP TABLE shared(LIKE base,ordinal smallint,archive_number integer,
            CHECK((ordinal IS NULL)=(archive_number IS NULL)), CHECK(ordinal BETWEEN 0 AND 249));
        INSERT INTO base
        SELECT md5((n%8)::text)::uuid,now()-n*interval '1 second',
            decode('01','hex')||sha512(int4send(n)),decode('01','hex')||int8send((n%33808)::bigint),
            n>27386,false FROM generate_series(1,441744) n;
        INSERT INTO shared SELECT page_id,occurred_at,message_id,client_psid,outbound,manual_source,
          CASE WHEN n<=367667 THEN (n-1)%200 END,CASE WHEN n<=367667 THEN 1+(n-1)/200 END
          FROM (SELECT *,row_number() OVER () n FROM base) b;
        CREATE UNIQUE INDEX shared_position ON shared(archive_number,ordinal) WHERE archive_number IS NOT NULL;`);
    const r=await one(`SELECT (SELECT count(*)::int FROM base) AS total,count(archive_number)::int AS linked,
        pg_table_size('pg_temp.base')::int AS before_heap,
        pg_table_size('pg_temp.shared')::int AS after_heap,
        pg_relation_size('pg_temp.shared_position')::int AS position_index
        FROM shared`);
    assert.equal(r.total,441744);
    assert.equal(r.linked,367667);
    const additional=r.after_heap-r.before_heap+r.position_index;
    assert(additional>0);
    console.log(JSON.stringify({...r,additional},null,2));
} finally {
    await db.exec('ROLLBACK');
    await db.close();
}
