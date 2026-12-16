import {it,expect} from 'vitest';
import {candidateKeys,candidateOptions,candidateReport} from './lib/veo-third-database.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';
import {SHARD_PROJECT} from '../src/lib/veo-shard-history.mjs';

const testRef='abcdefghijklmnopqrst';
const fixture=(ref=testRef)=>({[candidateKeys[0]]:ref,
    [candidateKeys[1]]:'postgresql://postgres.'+ref+':test%40only@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres'});
it('allows only a separate session pooler with verified TLS and no fallback',()=>{
    expect(candidateOptions(fixture())).toMatchObject({password:'test@only',ssl:{rejectUnauthorized:true}});
    for(const ref of [RESTORED_PROJECT,SHARD_PROJECT])expect(()=>candidateOptions(fixture(ref))).toThrow();
    const url=fixture()[candidateKeys[1]];
    for(const value of [url.replace(testRef,SHARD_PROJECT),url.replace('5432','6543'),url+'?sslmode=disable',
        url.replace('supabase.com','supabase.com.invalid'),undefined]){
        expect(()=>candidateOptions({...fixture(),[candidateKeys[1]]:value,DATABASE_URL:url})).toThrow();
    }
});
it('reserves a week strictly below the operating limit and cannot authorize traffic',()=>{
    const empty={bytes:20000000,public_tables:0,other_schemas:0,existing_workspace:false,invalid_indexes:0,read_only:true};
    expect(candidateReport(empty)).toMatchObject({canReviewPlacement:true,configuredForTraffic:false});
    for(const patch of [{public_tables:1},{other_schemas:1},{invalid_indexes:1},{existing_workspace:true},
        {bytes:400000000-7*28687258}])expect(candidateReport({...empty,...patch}).canReviewPlacement).toBe(false);
    expect(()=>candidateReport({...empty,read_only:false})).toThrow();
});
