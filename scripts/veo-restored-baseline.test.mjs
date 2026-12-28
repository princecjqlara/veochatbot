import { describe, expect, it } from 'vitest';
import { schemaMigrationPlan, VEO_RECOVERY_PROJECT } from './lib/database-migration-safety.mjs';
import { RESTORED_PROJECT, migrationInventory } from './lib/veo-restored-baseline.mjs';
import { applicationRpcs } from './lib/application-rpcs.mjs';

const plan = schemaMigrationPlan();
const original = plan.map(m => ({ filename: m.name, sha256: m.sha256, project_ref: RESTORED_PROJECT }));
const evidence = {
    functions: '46a89e3e10c3eed1dfe64a5d84df3ab47c56e02e25e005caaaf6722fc728fc7d',
    archive_triggers: true, archive_policies: true, archive_tables: true, salary_seed: true,
    calendar_keys: true, workspace_domain: true
};
const legacy = original
    .filter(r => !/^(202612020002|202612030003|20261204000[12]|20261211000[12])_/.test(r.filename))
    .map(r => r.filename < '202612110003' && !r.filename.startsWith('202612080001')
        ? { ...r, project_ref: VEO_RECOVERY_PROJECT } : r);

describe('restored VEO project inventory', () => {
    it('keeps native receipts distinct from restored receipts and observed schema', () => {
        expect(migrationInventory(plan, original, RESTORED_PROJECT)).toMatchObject({ native: plan.length, failures: [] });
        const report = migrationInventory(plan, legacy, RESTORED_PROJECT, evidence);
        expect(report).toMatchObject({ native: plan.length - 218, inherited: 211, failures: [] });
        expect(report.verifiedBySchema).toHaveLength(7);
    });
    it('binds the reporting hook to its exact migration receipt', () => {
        const beforeEchoes = {...evidence, functions:'5470ba39c51f22071ac854b69d792a8154afb9dbe71d6a2b4fd979323d31b214'};
        expect(migrationInventory(plan,legacy,RESTORED_PROJECT,beforeEchoes).failures).toHaveLength(7);
        expect(migrationInventory(plan,legacy.filter(r=>!r.filename.startsWith('202612190001')),RESTORED_PROJECT,beforeEchoes)
            .failures).toEqual(['202612190001_veo_archive_completed_echoes.sql']);
        const dense = {...evidence, functions:'a0e8563b29bdf527cd95e38f81a356a904c81eec7fb64f6127899a0c20cbd931'};
        expect(migrationInventory(plan,legacy,RESTORED_PROJECT,dense).failures).toHaveLength(7);
        expect(migrationInventory(plan,legacy.filter(r=>!r.filename.startsWith('202612150027')),RESTORED_PROJECT,dense)
            .failures).toEqual(['202612150027_veo_calendar_history.sql']);
        const old = { ...evidence, functions: '11e151fd51a6c09f90b1f000843b9639ee9a912b9ee2b10c5de88ea24cdea915' };
        const previous = legacy.filter(row => !row.filename.startsWith('202612150015'));
        const prior = { ...evidence, functions:'5806750534511b3215c7790b5393ed20538a0a13a62deafba628eb4e6731b236' };
        expect(migrationInventory(plan,previous,RESTORED_PROJECT,prior).failures).toEqual(['202612150015_veo_dense_archive_batches.sql']);
        expect(migrationInventory(plan,legacy,RESTORED_PROJECT,prior).failures).toHaveLength(7);
        const remaining = previous.filter(row => !row.filename.startsWith('202612150005'));
        expect(migrationInventory(plan,remaining,RESTORED_PROJECT,old).failures).toEqual(['202612150005_veo_history_reporting.sql','202612150015_veo_dense_archive_batches.sql']);
        expect(migrationInventory(plan,legacy,RESTORED_PROJECT,old).failures).toHaveLength(7);
        expect(migrationInventory(plan,remaining,RESTORED_PROJECT,evidence).failures).toHaveLength(9);
    });
    it('requires complete evidence on the intended project', () => {
        for (const key of Object.keys(evidence)) {
            const copy = { ...evidence };
            delete copy[key];
            expect(migrationInventory(plan, legacy, RESTORED_PROJECT, copy).failures).toHaveLength(7);
        }
        expect(migrationInventory(plan, legacy, VEO_RECOVERY_PROJECT, evidence).failures.length).toBeGreaterThan(0);
    });
    it('rejects a modified baseline, missing new migration, unexpected receipt or incorrect digest', () => {
        const altered = plan.map((m,i) => i ? m : { ...m, compatibleSha256: ['other'] });
        expect(migrationInventory(altered,legacy,RESTORED_PROJECT,evidence).inherited).toBe(0);
        for (const rows of [
            legacy.filter(r=>!r.filename.startsWith('202612150004_')), [...legacy,{ ...legacy[0],filename: 'unreviewed.sql' }],
            [{ ...legacy[0],sha256: 'other' }, ...legacy.slice(1)],
            legacy.map(r=>r.filename.startsWith('202612150004_') ? {...r,project_ref:VEO_RECOVERY_PROJECT} : r)
        ]) expect(migrationInventory(plan,rows,RESTORED_PROJECT,evidence).failures).toHaveLength(1);
    });
    it('includes archive, report and nested client calls in the release inventory', () => {
        const { calls } = applicationRpcs();
        for (const name of ['veo_event_archive_cleanup_candidates','veo_event_archive_cleanup_finalize',
            'veo_access_context','veo_dashboard_summary','veo_calendar_day_details']) expect(calls.has(name)).toBe(true);
    });
});
