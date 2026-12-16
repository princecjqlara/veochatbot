import pg from 'pg';
import {candidateKeys,candidateOptions,candidateReport} from './lib/veo-third-database.mjs';

const missing=candidateKeys.filter(k=>!process.env[k]?.trim());
const report={missing,readOnly:true,configuredForTraffic:false};
let db;
try{
    if(missing.length)process.exitCode=2;
    else{
        db=new pg.Client(candidateOptions(process.env));
        await db.connect();
        await db.query("BEGIN READ ONLY;SET LOCAL statement_timeout='8s'; SET LOCAL jit=off");
        const {rows:[row]}=await db.query(`SELECT pg_database_size(current_database()) bytes,
          current_setting('transaction_read_only')='on' read_only,
          (SELECT count(*)::int FROM pg_class WHERE relnamespace='public'::regnamespace
              AND relkind IN ('r','p','v','m','f','S')) public_tables,
          EXISTS(SELECT FROM pg_namespace WHERE nspname IN ('app_private','veo_messages','veo_routing')) existing_workspace,
          (SELECT count(*)::int FROM pg_namespace WHERE nspname LIKE 'veo%') other_schemas,
          (SELECT count(*)::int FROM pg_index WHERE NOT indisvalid OR NOT indisready) invalid_indexes`);
        Object.assign(report,candidateReport(row));
        await db.query('ROLLBACK');
        if(!report.canReviewPlacement)process.exitCode=2;
    }
}catch{
    report.error='Candidate identity, connection or read-only check failed';
    process.exitCode=1;
}finally{
    await db?.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
