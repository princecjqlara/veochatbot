import assert from 'node:assert/strict';
import {test} from 'vitest';
import {runPilot} from './calendar-pilot.mjs';

test('bounds the in-memory fixture and refuses a production-sized run',async()=>{
  for(const opts of [{rows:0},{rows:1000000},{rows:65},{depth:0},{depth:513}])
    await assert.rejects(()=>runPilot(opts),assert.AssertionError);
});

test('dense history validates replay, nullable evidence, and rollback for bad data or lookup entries',{timeout:60000},async()=>{
  const x=await runPilot({rows:512,depth:32});
  assert(x.synthetic&&x.productionConnections===0);
  assert(x.grouped>0&&x.grouped<x.rows);
  assert.equal(x.exactDifferences+x.reportDifferences,0);
  assert.equal(x.replayChecks,162);
  assert.deepEqual(x.verifiedFallbacks,['missing locator','bad digest','missing posting list']);
  assert.equal(x.bytes.hot+x.bytes.locator+x.bytes.bundles,x.bytes.candidate);
  assert(x.bytes.packed>x.bytes.hot);
});

test('sparse contacts never share a group across Pages or peers',{timeout:60000},async()=>{
  const x=await runPilot({rows:256,depth:2});
  assert.equal(x.grouped,0);
  assert.deepEqual(x.verifiedFallbacks,['missing hot row']);
  assert.equal(x.exactDifferences+x.reportDifferences,0);
});
