// Static SQL only. Fingerprint inside PostgreSQL so neither object names nor
// source text, defaults, trigger arguments or policy expressions leave it.
const hash = fields => `encode(sha256(convert_to(jsonb_build_array(${fields})::text,'UTF8')),'hex')`;
// A null ACL selects PostgreSQL defaults. An explicit empty ACL revokes all.
const acl = column => `CASE WHEN ${column} IS NOT NULL THEN
    ARRAY(SELECT x::text FROM unnest(${column}) x ORDER BY x::text COLLATE "C") END`;
const relation = 'r.nspname,r.relname';
const common = `r.relkind,pg_get_userbyid(r.relowner),${acl('r.relacl')},r.reloptions`;
const parts = {
    tables: [relation, `${common},r.relpersistence,r.relrowsecurity,r.relforcerowsecurity,
        r.relreplident,pg_get_partkeydef(r.oid),pg_get_expr(r.relpartbound,r.oid),
        ARRAY(SELECT inhparent::regclass::text FROM pg_inherits WHERE inhrelid=r.oid ORDER BY inhseqno)`,
        "rels r WHERE r.relkind IN ('r','p','f')"],
    views: [relation, `${common},pg_get_viewdef(r.oid,false)`, "rels r WHERE r.relkind IN ('v','m')"],
    columns: [`${relation},a.attname`, `a.attnum,format_type(a.atttypid,a.atttypmod),
        a.attnotnull,a.attidentity,a.attgenerated,a.attcollation::regcollation::text,
        pg_get_expr(d.adbin,d.adrelid),${acl('a.attacl')}`,
        `rels r JOIN pg_attribute a ON a.attrelid=r.oid
        LEFT JOIN pg_attrdef d ON d.adrelid=r.oid AND d.adnum=a.attnum
        WHERE a.attnum>0 AND NOT a.attisdropped`],
    types: ['n.nspname,t.typname', `t.typtype,t.typnotnull,format_type(t.typbasetype,t.typtypmod),
        t.typdefault,t.typcollation::regcollation::text,
        ARRAY(SELECT enumlabel FROM pg_enum WHERE enumtypid=t.oid ORDER BY enumsortorder)`,
        `ns n JOIN pg_type t ON t.typnamespace=n.oid
        WHERE t.typtype IN ('d','e','r','m') OR t.typrelid IN (SELECT oid FROM rels WHERE relkind='c')`],
    policies: [`${relation},p.polname`, `p.polcmd,p.polpermissive,pg_get_expr(p.polqual,r.oid),
        pg_get_expr(p.polwithcheck,r.oid),ARRAY(SELECT CASE WHEN id=0 THEN NULL ELSE pg_get_userbyid(id) END
        FROM unnest(p.polroles) id ORDER BY 1)`, 'rels r JOIN pg_policy p ON p.polrelid=r.oid'],
    constraints: ['n.nspname,c.conrelid::regclass::text,c.contypid::regtype::text,c.conname',
        'c.contype,c.convalidated,c.condeferrable,c.condeferred,pg_get_constraintdef(c.oid,false)',
        'ns n JOIN pg_constraint c ON c.connamespace=n.oid'],
    triggers: [`${relation},t.tgname`, 't.tgenabled,pg_get_triggerdef(t.oid,false)',
        'rels r JOIN pg_trigger t ON t.tgrelid=r.oid WHERE NOT t.tgisinternal'],
    indexes: [`${relation},i.relname`, `x.indisvalid,x.indisready,x.indisreplident,pg_get_indexdef(i.oid)`,
        'rels r JOIN pg_index x ON x.indrelid=r.oid JOIN pg_class i ON i.oid=x.indexrelid'],
    rpcs: ['n.nspname,p.proname,oidvectortypes(p.proargtypes)',
        `pg_get_functiondef(p.oid),pg_get_userbyid(p.proowner),${acl('p.proacl')}`,
        "ns n JOIN pg_proc p ON p.pronamespace=n.oid WHERE p.prokind IN ('f','p','w')"]
};
const categories = Object.keys(parts);
const query = `WITH ns AS (
    SELECT oid,nspname FROM pg_namespace WHERE nspname IN ('public','app_private','veo_routing')
), rels AS (
    SELECT n.nspname,c.* FROM ns n JOIN pg_class c ON c.relnamespace=n.oid
    WHERE c.relkind IN ('r','p','f','v','m','c')
)
` + Object.entries(parts).map(([kind, [identity, definition, from]]) =>
    `SELECT '${kind}' kind,${hash(identity)} key,${hash(definition)} digest FROM ${from}`).join('\nUNION ALL\n');
const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// The caller owns the connection and read-only transaction. Restore its search
// path even when catalog inspection fails. Deparse with stable qualification.
export async function measureCatalog(db) {
    const {rows: [state]} = await db.query("SELECT current_setting('transaction_read_only') AS mode");
    if (state?.mode !== 'on') throw new Error('Catalog requires BEGIN READ ONLY');
    await db.query('SAVEPOINT veo_catalog_probe');
    try {
        await db.query('SET LOCAL search_path=pg_catalog');
        const snapshot = Object.fromEntries(categories.map(kind => [kind, {}]));
        for (const {kind,key,digest} of (await db.query(query)).rows) {
            if (!categories.includes(kind) || !valid(key) || !valid(digest) || Object.hasOwn(snapshot[kind],key))
                throw new Error('Invalid or duplicate catalog object');
            snapshot[kind][key] = digest;
        }
        return snapshot;
    } finally {
        await db.query('ROLLBACK TO SAVEPOINT veo_catalog_probe');
        await db.query('RELEASE SAVEPOINT veo_catalog_probe');
    }
}

// A missing key contributes to missing on each affected peer. Only keys
// present on every peer count towards matched or different.
export function compareCatalog(snapshots) {
    if (!Array.isArray(snapshots) || snapshots.length !== 3) throw new Error('Expected three catalogs');
    return Object.fromEntries(categories.map(kind => {
        const objects = Array.from(snapshots, snapshot => {
            const entries = snapshot?.[kind];
            if (!entries || typeof entries !== 'object' || Array.isArray(entries) ||
                Object.entries(entries).some(([key,value]) => !valid(key) || !valid(value)))
                throw new Error('Incomplete or invalid catalog');
            return entries;
        });
        const keys = new Set(objects.flatMap(Object.keys));
        const result = {total: keys.size, matched: 0, different: 0, missing: [0,0,0]};
        for (const key of keys) {
            const hashes = objects.map((entries,i) => {
                if (!Object.hasOwn(entries,key)) result.missing[i]++;
                return entries[key];
            });
            if (!hashes.includes(undefined)) result[new Set(hashes).size===1 ? 'matched' : 'different']++;
        }
        return [kind,result];
    }));
}
