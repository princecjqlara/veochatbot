// Structural rehearsal only. Read native metadata in one catalog snapshot.
// Never select source rows, SQL definitions, defaults or policy expressions.
// Only a fresh, in-memory PGlite instance can be the installation target.
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';

const namespaces = ['public','app_private','veo_routing'];
const actions = new Map([['a','NO ACTION'],['r','RESTRICT'],['c','CASCADE'],['n','SET NULL'],['d','SET DEFAULT']]);
const nativeType = /^(?:bigint|smallint|integer|boolean|bytea|date|real|double precision|text|uuid|jsonb?|inet|cidr|macaddr8?|oid|name|regclass|regprocedure|tsvector|tsquery|xml|money|interval(?:\(\d+\))?|(?:timestamp|time)(?:\(\d+\))? (?:with|without) time zone|(?:character|bit)(?: varying)?(?:\(\d+\))?|numeric(?:\(\d+(?:,-?\d+)?\))?)(?:\[\])?$/;
const embeddingType='extensions.vector(1536)';
const supported = value => typeof value==='string' && (nativeType.test(value)||value===embeddingType);
const catalog = `
WITH relations AS (
  SELECT c.oid,n.nspname AS schema,c.relname AS name,c.relkind,c.relispartition
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname=ANY($1::name[]) AND c.relkind IN ('r','p','f')
)
SELECT r.*,
 (SELECT jsonb_agg(jsonb_build_object(
    'number',a.attnum,'name',a.attname,'type',CASE WHEN t.typnamespace='pg_catalog'::regnamespace
      THEN format_type(a.atttypid,a.atttypmod)
      WHEN t.typname='vector' AND a.atttypmod=1536 AND t.typtype='b' AND t.typlen=-1
        AND t.typcategory='U' AND t.typalign='i' AND t.typstorage='e' AND EXISTS (
          SELECT FROM pg_depend d JOIN pg_extension e ON e.oid=d.refobjid
          JOIN pg_namespace n ON n.oid=e.extnamespace
          WHERE d.classid='pg_type'::regclass AND d.objid=t.oid AND d.objsubid=0
            AND d.refclassid='pg_extension'::regclass AND d.deptype='e' AND e.extname='vector'
            AND e.extowner=t.typowner AND e.extnamespace=t.typnamespace AND n.nspname='extensions'
        ) THEN 'extensions.vector(1536)' END,
    'notNull',a.attnotnull,'identity',a.attidentity,'generated',a.attgenerated<>'',
    'hasDefault',a.atthasdef,'customCollation',a.attcollation<>t.typcollation
  ) ORDER BY a.attnum) FROM pg_attribute a JOIN pg_type t ON t.oid=a.atttypid
  WHERE a.attrelid=r.oid AND a.attnum>0 AND NOT a.attisdropped) AS cols,
 (SELECT jsonb_agg(jsonb_build_object(
    'name',c.conname,'kind',c.contype,'numbers',c.conkey,'target',c.confrelid,
    'targetNumbers',c.confkey,'onDelete',c.confdeltype,'onUpdate',c.confupdtype,
    'full',c.confmatchtype='f','subset',c.confdelsetcols IS NOT NULL,
    'deferrable',c.condeferrable,'deferred',c.condeferred,'validated',c.convalidated,
    'nullsEqual',coalesce(x.indnullsnotdistinct,false)
  ) ORDER BY c.conname) FROM pg_constraint c LEFT JOIN pg_index x ON x.indexrelid=c.conindid
  WHERE c.conrelid=r.oid) AS constraints,
 (SELECT jsonb_agg(jsonb_build_object(
    'name',i.relname,'kind','i','numbers',x.indkey::smallint[],'nkeys',x.indnkeyatts,
    'nullsEqual',x.indnullsnotdistinct,
    'simple',x.indisvalid AND x.indisunique AND x.indpred IS NULL AND x.indexprs IS NULL
      AND NOT EXISTS (SELECT FROM pg_opclass o WHERE o.oid=ANY(x.indclass) AND NOT o.opcdefault)
  ) ORDER BY i.relname) FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid
  WHERE x.indrelid=r.oid AND NOT EXISTS (SELECT FROM pg_constraint c
     WHERE c.conindid=x.indexrelid AND c.contype IN ('p','u','x'))) AS indexes,
 (SELECT count(*)::int FROM pg_trigger WHERE tgrelid=r.oid AND NOT tgisinternal) AS triggers,
 (SELECT count(*)::int FROM pg_policy WHERE polrelid=r.oid) AS policies
FROM relations r ORDER BY r.schema,r.name`;

function describe(rows) {
    const warnings = {unsupportedTables:0,unsupportedTypes:0,defaults:0,generated:0,collations:0,
        checks:0,otherConstraints:0,indexes:0,foreignKeys:0,triggers:0,policies:0};
    const tables = new Map();
    for (const row of rows) {
        if (row.relkind!=='r'||row.relispartition||!row.cols?.length) {warnings.unsupportedTables++; continue;}
        if (!row.cols.every(c=>supported(c.type))) {warnings.unsupportedTypes++; continue;}
        warnings.triggers+=row.triggers;
        warnings.policies+=row.policies;
        const columns = row.cols.map(({number,name,type,identity,notNull,hasDefault,generated,customCollation})=>{
            if (generated) warnings.generated++;
            else if (hasDefault) warnings.defaults++;
            if (customCollation) warnings.collations++;
            return {number,name,type,identity,notNull};
        });
        tables.set(String(row.oid),{schema:row.schema,name:row.name,columns,keys:[]});
    }
    const names = (table,numbers)=>numbers.map(n=>table.columns.find(c=>c.number===n)?.name);
    const foreign = [];
    for (const row of rows) {
        const table=tables.get(String(row.oid));
        if (!table) continue;
        for (const k of [...(row.constraints||[]),...(row.indexes||[])]) {
            if (k.kind==='n') continue; // PG18 NOT NULL is already represented by attnotnull.
            if (k.kind==='c') {warnings.checks++;continue;}
            if (k.kind==='i'&&!k.simple) {warnings.indexes++;continue;}
            if (!['p','u','f','i'].includes(k.kind)) {warnings.otherConstraints++;continue;}
            const columns=names(table,k.numbers.slice(0,k.nkeys));
            const key={name:k.name,kind:k.kind,columns,deferrable:!!k.deferrable,deferred:!!k.deferred};
            if (k.kind==='f') foreign.push({table,key,k});
            else table.keys.push({...key,nullsEqual:k.nullsEqual});
        }
    }
    for (const {table,key,k} of foreign) {
        const target=tables.get(String(k.target));
        const cols=target && names(target,k.targetNumbers);
        if (!target||k.subset||!target.keys.some(t=>t.kind!=='f'&&!t.deferrable&&
            t.columns.length===cols.length&&cols.every(name=>t.columns.includes(name)))) {
            warnings.foreignKeys++;continue;
        }
        table.keys.push({...key,targetSchema:target.schema,targetTable:target.name,targetColumns:cols,
            onDelete:k.onDelete,onUpdate:k.onUpdate,full:k.full,validated:k.validated});
    }
    return {tables:[...tables.values()],warnings};
}

export async function extractSchema(db) {
    const {rows:[state]}=await db.query("SELECT pg_catalog.current_setting('transaction_read_only') AS mode");
    if (state?.mode!=='on') throw Error('Schema extraction requires BEGIN READ ONLY');
    await db.query('SAVEPOINT veo_schema_probe');
    try {
        await db.query('SET LOCAL search_path=pg_catalog');
        return describe((await db.query(catalog,[namespaces])).rows);
    } finally {
        await db.query('ROLLBACK TO SAVEPOINT veo_schema_probe');
        await db.query('RELEASE SAVEPOINT veo_schema_probe');
    }
}

function quote(name) {
    if (typeof name!=='string'||!name.length||name.includes('\0')||Buffer.byteLength(name)>63)
        throw Error('Invalid schema identifier');
    return '"'+name.replaceAll('"','""')+'"';
}
function relation(schema,name) {
    if (!namespaces.includes(schema)) throw Error('Unexpected schema');
    return quote(schema)+'.'+quote(name);
}
const list = columns=>'('+columns.map(quote).join(',')+')';
function column({name,type,identity,notNull}) {
    if (!supported(type)||!['','a','d'].includes(identity)||typeof notNull!=='boolean')
        throw Error('Unsupported column');
    const auto=identity?' GENERATED '+(identity==='a'?'ALWAYS':'BY DEFAULT')+' AS IDENTITY':'';
    return quote(name)+' '+type+auto+(notNull?' NOT NULL':'');
}
function keySql(table,k) {
    const nulls=k.nullsEqual?' NULLS NOT DISTINCT':'';
    const columns=list(k.columns);
    const timing=k.deferrable?' DEFERRABLE'+(k.deferred?' INITIALLY DEFERRED':''):'';
    if (k.kind==='i') return `CREATE UNIQUE INDEX ${quote(k.name)} ON ${table} ${columns}${nulls}`;
    const prefix=`ALTER TABLE ${table} ADD CONSTRAINT ${quote(k.name)} `;
    if (k.kind==='p') return prefix+'PRIMARY KEY '+columns+timing;
    if (k.kind==='u') return prefix+'UNIQUE'+nulls+' '+columns+timing;
    if (k.kind!=='f'||!actions.has(k.onUpdate)||!actions.has(k.onDelete)) throw Error('Unsupported key');
    return prefix+'FOREIGN KEY '+columns+' REFERENCES '+relation(k.targetSchema,k.targetTable)+list(k.targetColumns)
        +(k.full?' MATCH FULL':'')+' ON UPDATE '+actions.get(k.onUpdate)+' ON DELETE '+actions.get(k.onDelete)
        +timing+(k.validated?'':' NOT VALID');
}

const peers=new WeakSet();
export const isSchemaPeer=db=>peers.has(db)&&!db.closed;

export async function openSchemaPeer(snapshot) {
    const ddl=['SET LOCAL search_path=pg_catalog','CREATE SCHEMA app_private','CREATE SCHEMA veo_routing'];
    const tables=structuredClone(snapshot.tables);
    const hasVector=tables.some(t=>t.columns.some(c=>c.type===embeddingType));
    if (hasVector) ddl.push('CREATE SCHEMA extensions','CREATE EXTENSION vector WITH SCHEMA extensions');
    const keys=[],foreign=[];
    for (const {schema,name,columns,keys:constraints} of tables) {
        const table=relation(schema,name);
        ddl.push(`CREATE TABLE ${table} (${columns.map(column).join(',')})`,
            `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,`REVOKE ALL ON ${table} FROM PUBLIC`);
        for (const k of constraints) (k.kind==='f'?foreign:keys).push(keySql(table,k));
    }
    const db=new PGlite(hasVector?{extensions:{vector}}:{});
    try {
        await db.transaction(tx=>tx.exec([...ddl,...keys,...foreign].join(';\n')));
        peers.add(db);
        return db;
    } catch (error) {
        await db.close();
        throw Error('Isolated schema installation failed: '+(/^[0-9A-Z]{5}$/.test(error.code)?error.code:'invalid'));
    }
}
