import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {sourceExecutionOwner} from '../scripts/source-execution-owner.mjs';
const run=async(status,body)=>{let calls=0;const result=await sourceExecutionOwner({baseUrl:'https://vigia-runtime.c-gamiz93.workers.dev',token:'fixture',fetchImpl:async(input,init)=>{calls++;assert.equal(init.method,'GET');assert.equal(new URL(input).pathname,'/api/source-reliability');return Response.json(body,{status});}});assert.equal(calls,1);return result;};
test('native ownership suppresses legacy producers even when watchdog is HOLD',async()=>{for(const status of [200,503])assert.deepEqual(await run(status,{mode:'five-source-coordinated',outcome:'HOLD',officialParityCertified:false}),{legacyAllowed:false,nativeOwned:true,reason:'native-execution-owner'});});
test('missing, disabled or ambiguous ownership never authorizes a legacy producer', async () => {
  for (const [status, body] of [[404, {}], [401, {}], [500, {}],
    [200, {mode:'rapna-rasff-oecd-pilot', outcome:'disabled'}],
    [200, {mode:'future-mode', outcome:'disabled'}], [200, {}],
    [503, {outcome:'disabled', mode:null}]]) {
    await assert.rejects(run(status, body), /ownership HOLD/i);
  }
});
test('lost ownership response never authorizes takeover',async()=>{await assert.rejects(sourceExecutionOwner({baseUrl:'https://vigia-runtime.c-gamiz93.workers.dev',token:'fixture',fetchImpl:async()=>{throw Error('lost response');}}));});
test('legacy source jobs require native ownership arbitration',()=>{
  for(const file of ['safety-gate-sync.yml','rapna-sync.yml','rasff-control.yml','oecd-historical-reconcile.yml','oecd-recent-freshness-retry.yml']){const yaml=readFileSync(new URL('../.github/workflows/'+file,import.meta.url),'utf8');const jobs=(yaml.match(/needs: \[writer_gate, runtime_target, native_owner(?:, current_parity)?\]/g)||[]).length;assert.ok(jobs>=1,file);assert.equal((yaml.match(/needs\.native_owner\.outputs\.legacy_allowed == 'true'/g)||[]).length,jobs,file);assert.match(yaml,/uses: \.\/\.github\/workflows\/source-execution-owner.yml/);}
});

test('legacy source jobs keep their schedules retired',()=>{
  for(const file of ['safety-gate-sync.yml','rapna-sync.yml','rasff-control.yml','oecd-historical-reconcile.yml','oecd-recent-freshness-retry.yml']){
    const yaml=readFileSync(new URL('../.github/workflows/'+file,import.meta.url),'utf8');
    assert.doesNotMatch(yaml,/\bschedule:|\bcron:/u,file);assert.match(yaml,/workflow_dispatch:/u,file);
    assert.match(yaml,/source-execution-owner.yml/u,file);
  }
});
