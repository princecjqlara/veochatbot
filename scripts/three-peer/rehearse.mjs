import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { maintenanceClient } from '../lib/veo-paused-maintenance.mjs';
import { peerSlot } from '../../src/lib/veo-peer-map.mjs';
import { extractSchema, openSchemaPeer } from './schema.mjs';
import { installSchemaRules } from './schema-rules.mjs';
import { splitPlan, mergePlan, planId } from './target.mjs';
import { finishFixtureSlot, initTransfer, stageContactSlot } from './transfer.mjs';

// The only remote operation is a read-only structural snapshot. Disconnect
// before any fixture or staging code has an opportunity to run.
export async function loadSchema() {
    const db = maintenanceClient();
    try {
        await db.connect();
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='20s'; SET LOCAL lock_timeout='300ms'");
        const schema = await extractSchema(db);
        await db.query('ROLLBACK');
        return schema;
    } finally {
        await db.end();
    }
}

const uuid = i => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
const tenant = uuid(1), page = uuid(2), staff = uuid(3), team = uuid(4);
const names = ['public.contacts', 'app_private.veo_calendar_messages_compact', 'public.veo_orders', 'public.veo_payments'];

function examples(owners,reviewFirst) {
    const found = new Map();
    for (let i = 0; i < 65536 && found.size < 3; i++) {
        const psid = String(100000000 + i);
        const slot = peerSlot(tenant, page, psid);
        const peer = owners[slot];
        if(peer!==1 && reviewFirst?.[peer-2]!=null && reviewFirst[peer-2]!==slot)continue;
        if (!found.has(peer)) found.set(peer, { peer, slot, psid, contact: uuid(peer + 10), order: uuid(peer + 20) });
    }
    assert.equal(found.size, 3);
    return [1, 2, 3].map(id => found.get(id));
}

async function references(db) {
    await db.query('INSERT INTO public.users(id) VALUES ($1)', [staff]);
    await db.query(`INSERT INTO public.veo_tenants(id,owner_id,name,created_at)
        VALUES ($1,$2,'Synthetic',now())`, [tenant, staff]);
    await db.query(`INSERT INTO public.veo_accounts(user_id,tenant_id,role,active,enrolled_at)
        VALUES ($1,$2,'owner',true,now())`, [staff, tenant]);
    await db.query(`INSERT INTO public.veo_teams(id,tenant_id,manager_id,name,telegram_groups_managed)
        VALUES ($1,$2,$3,'Synthetic',false)`, [team, tenant, staff]);
    await db.query(`INSERT INTO public.pages(id,veo_tenant_id,fb_page_id,name,access_token,
        messaging_auto_tag_enabled,messaging_auto_tag_checked_at,messaging_auto_tag_attempted_at,veo_enabled)
        VALUES ($1,$2,'synthetic','Synthetic','unused',false,now(),now(),false)`, [page,tenant]);
}

async function seed(db, { peer, psid, contact, order }) {
    await db.query(`INSERT INTO public.contacts
        (id,page_id,psid,pipeline_stage,pipeline_stage_source,pipeline_stage_updated_at,chatbot_enabled)
        VALUES ($1,$2,$3,'new','system',now(),false)`, [contact,page,psid]);
    await db.query(`INSERT INTO app_private.veo_calendar_messages_compact
        (page_id,occurred_at,message_id,client_psid,outbound,manual_source)
        VALUES ($1,now(),decode('00','hex')||convert_to($2,'UTF8'),
            decode('01','hex')||int8send($3::bigint),false,false)`, [page,'synthetic-'+peer,psid]);
    await db.query(`INSERT INTO public.veo_orders(id,request_id,tenant_id,team_id,page_id,contact_id,seller_id,
        description,total_minor,currency,created_by,created_at,settlement_tolerance_minor,deal_mode)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'Synthetic',$8,'PHP',$7,now(),0,'existing')`,
        [order,uuid(peer+30),tenant,team,page,contact,staff,100*peer]);
    await db.query(`INSERT INTO public.veo_payments(id,request_id,order_id,kind,amount_minor,reference,
        occurred_at,verified_by,created_at,page_id) VALUES ($1,$2,$3,'full',$4,$5,now(),$6,now(),$7)`,
        [uuid(peer+40),uuid(peer+50),order,100*peer,'synthetic-'+peer,staff,page]);
}

export async function rehearse(schema, prepared, reviewFirst) {
    const { owners } = mergePlan(splitPlan(prepared));
    const fixtures = examples(owners,reviewFirst);
    const dbs = [];
    const checks = [];
    let rules;
    try {
        for (const peer of [1,2,3]) {
            const db = await openSchemaPeer(schema);
            dbs.push(db);
            const installed = await installSchemaRules(db);
            assert(Object.values(installed).every(v => v === true));
            if (rules) assert.deepEqual(installed, rules);
            rules = installed;
            await initTransfer(db, peer);
            await references(db);
        }
        for (const row of fixtures) await seed(dbs[0], row);
        for (const { peer, slot, contact } of fixtures) {
            const db = dbs[peer-1];
            if (peer !== 1) {
                const args = { source: dbs[0], target: db, from: 1, to: peer, slot, mode: 'isolated' };
                const staged = await stageContactSlot(args);
                assert(staged.verified && staged.staged && !staged.serving);
                for (const name of names) assert.equal(staged.counts[name], 1);
                assert.deepEqual(await stageContactSlot(args), { ...staged, staged: false });
            }
            const { rows } = await db.query(`SELECT o.total_minor::int total,p.amount_minor::int paid
                FROM public.contacts c JOIN public.veo_orders o ON o.contact_id=c.id
                JOIN public.veo_payments p ON p.order_id=o.id AND p.page_id=c.page_id
                JOIN app_private.veo_calendar_messages_compact m ON m.page_id=c.page_id
                    AND m.client_psid=decode('01','hex')||int8send(c.psid::bigint)
                WHERE c.id=$1`, [contact]);
            assert.deepEqual(rows, [{ total: 100*peer, paid: 100*peer }]);
            await assert.rejects(db.query('UPDATE public.veo_payments SET amount_minor=0 WHERE id=$1',
                [uuid(peer+40)]), { code: '23514' });
            await assert.rejects(db.query(`INSERT INTO public.veo_payments(id,request_id,order_id,kind,
                amount_minor,reference,occurred_at,verified_by,created_at,page_id)
                SELECT $1,$2,order_id,kind,amount_minor,' '||upper(reference)||' ',occurred_at,verified_by,
                    created_at,page_id FROM public.veo_payments WHERE id=$3`,
                [uuid(peer+60),uuid(peer+70),uuid(peer+40)]), { code: '23505', constraint: 'peer_payment_reference' });
            checks.push({ peer, slot, action: peer === 1 ? 'retain' : 'stage_verify_retire_and_retry', verified: true });
        }
        for(const {peer,slot} of fixtures.filter(r=>r.peer!==1)){
            const args={source:dbs[0],target:dbs[peer-1],from:1,to:peer,slot,mode:'isolated'};
            assert.equal(await finishFixtureSlot(args),true);
            assert.equal(await finishFixtureSlot(args),false);
        }
        for (const db of dbs) {
            for (const name of names) {
                const { rows: [r] } = await db.query('SELECT count(*)::int n FROM '+name);
                assert.equal(r.n, 1);
            }
        }
        return { planId, mode: 'isolated', tables: schema.tables.length, warnings: schema.warnings,
            checks, rules, syntheticSingleCopy: true, serving: false };
    } finally {
        await Promise.allSettled(dbs.map(db => db.close()));
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        assert.equal(process.argv.length, 2);
        const prepared = JSON.parse(readFileSync('.vercel/three-peer-proposal.json', 'utf8'));
        splitPlan(prepared);
        const schema = await loadSchema();
        console.log(JSON.stringify(await rehearse(schema, prepared), null, 2));
    } catch (error) {
        console.error('Rehearsal failed', error.code || error.name);
        process.exitCode = 1;
    }
}
