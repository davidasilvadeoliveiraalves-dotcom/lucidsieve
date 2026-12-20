import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as a from '../src/core/vault.mjs?plugin';
import * as b from '../src/core/vault.mjs?mcp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { handleToolCall } from '../src/mcp/server.mjs';
import { getSessionDir, touchActiveSession, resolveSessionId } from '../src/core/config.mjs';
import { buildCompactionBlock } from '../src/core/compaction.mjs';
import { evaluateEpochCost, pruneMessagesInPlace } from '../src/core/pruner.mjs';
import { estimateTimelineCost } from '../src/lab/cost-model.mjs';
import { DEFAULT_CONFIG } from '../src/core/config.mjs';
import { runComparison } from '../src/lab/compare.mjs';

function sandbox(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lucid-check-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('Sessão explícita sem a referência deve retornar erro',t=>{
  const d=sandbox(t);
  const x=a.storeInVault('alfa',{content:'texto alfa'},d);
  const r=b.recallFromVault('beta',x.refId,{},d);
  assert.equal(r.ok,false,'Sessão retornada: '+r.sessionId);
});
test('Dois escritores independentes devem preservar as duas entradas',t=>{
  const d=sandbox(t);
  const x=a.storeInVault('alfa',{content:'plugin'},d,{deferIndexWrite:true});
  const y=b.storeInVault('alfa',{content:'mcp'},d);
  a.flushVaultIndex('alfa',d);
  const r=a.recallFromVault('alfa',x.refId,{},d);
  assert.notEqual(x.refId,y.refId,'Referência duplicada '+x.refId+'; leitura do plugin: '+r.content);
  assert.match(r.content,/plugin/);
  assert.match(a.recallFromVault('alfa',y.refId,{},d).content,/mcp/);
});
test('Rearquivar deve restaurar arquivo ausente',t=>{
  const d=sandbox(t);
  const p={content:'recuperar'};
  const x=a.storeInVault('alfa',p,d);
  const file=fs.readdirSync(d,{recursive:true}).find(f=>f.endsWith(x.refId+'.txt'));
  fs.unlinkSync(path.join(d,file));
  const y=a.storeInVault('alfa',p,d);
  const r=a.recallFromVault('alfa',y.refId,{},d);
  assert.ok(r.ok,r.error);
  assert.match(r.content,/recuperar/);
});

test('Independent Node processes do not lose updates', async t => {
  const dir = sandbox(t);
  const moduleUrl = new URL('../src/core/vault.mjs', import.meta.url).href;
  const code = "import {storeInVault} from " + JSON.stringify(moduleUrl) +
    ";for(let i=0;i<5;i++)storeInVault('parallel',{content:process.argv[2]+':'+i},process.argv[1]);";
  const children = await Promise.allSettled([1,2,3,4].map(n => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', code, dir, String(n)])));
  for (const child of children) if (child.status === 'rejected') throw child.reason;
  const entries = a.listVaultIndex('parallel', dir);
  assert.equal(new Set(entries.map(e => e.refId)).size, 20);
  assert.equal(new Set(entries.map(e => e.hash)).size, 20);
  assert.deepEqual(a.auditVault(dir), { checked: 20, issues: [] });
});

test('Raw MCP paging round-trips a single long line', t => {
  const d = sandbox(t);
  const content = 'abcdef🥭'.repeat(18000);
  const {refId} = a.storeInVault('page', {content}, d);
  let result = '';
  for (let offset=0; offset<content.length; offset+=48000) {
    const r = handleToolCall('lucidsieve_vault_recall',
      {session_id:'page',ref_id:refId,offset,length:48000},d);
    const text = r.content[0].text;
    assert.match(text,/session=page/);
    result += text.slice(text.indexOf('\n')+1);
  }
  assert.equal(result,content);
  assert.equal(a.recallFromVault('page',refId,{offset:-1},d).ok,false);
});

test('Search stays local, ambiguous IDs stay separate and unbound MCP ignores other projects', t=>{
  const d=sandbox(t);
  a.storeInVault('a/b',{content:'test'},d);
  assert.equal(a.searchVault('a_b','test',{},d).results.length,0);
  assert.equal(a.searchVault('a/b','test',{},d).results.length,1);
  assert.equal(a.searchVault('unrelated','test',{},d).results.length,0);
  touchActiveSession('other',{directory:d},d);
  assert.notEqual(resolveSessionId(null,d),'other');
});

test('Damaged content is rejected and then repaired, damaged index never overwritten', t=>{
  const d=sandbox(t);
  const p={content:'original'};
  a.storeInVault('x',p,d);
  const dir=getSessionDir('x',d);
  fs.writeFileSync(path.join(dir,'vault','v001.txt'),'wrong');
  assert.equal(a.auditVault(d).issues.length,1);
  assert.equal(a.recallFromVault('x','v001',{},d).ok,false);
  assert.equal(a.searchVault('x','wrong',{},d).results.length,0);
  a.storeInVault('x',p,d);
  assert.deepEqual(a.auditVault(d),{checked:1,issues:[]});
  const index=path.join(dir,'vault-index.json');
  fs.writeFileSync(index,'{');
  assert.throws(()=>a.storeInVault('x',p,d));
  assert.equal(fs.readFileSync(index,'utf8'),'{');
});


test('BM25 ranks accented terms in arbitrary order inside the selected session',t=>{
  const d=sandbox(t);
  a.storeInVault('s',{content:'JWT para autenticação'},d);
  a.storeInVault('s',{content:'JWT'},d);
  a.storeInVault('other',{content:'JWT autenticacao'},d);
  const r=a.searchVault('s','autenticacao JWT',{mode:'bm25'},d);
  assert.deepEqual(r.results.map(e=>e.refId),['v001','v002']);
  assert.ok(r.results[0].score>r.results[1].score);
});

test('Project pins survive session changes and respect project isolation',t=>{
  const d=sandbox(t);
  const args={scope:'project',session_id:'alpha',key:'module',value:'project-pin'};
  handleToolCall('lucidsieve_anchor_pin',args,d);
  assert.match(buildCompactionBlock('beta',DEFAULT_CONFIG,d),/project-pin/);
  if (!process.env.LUCIDSIEVE_PROJECT_ROOT)
    assert.doesNotMatch(buildCompactionBlock('beta',DEFAULT_CONFIG,d,d),/project-pin/);
  handleToolCall('lucidsieve_anchor_pin',{...args,action:'unpin'},d);
  assert.doesNotMatch(buildCompactionBlock('beta',DEFAULT_CONFIG,d),/project-pin/);
});

test('Incremental blocks share unchanged bytes and survive UTF-8 boundaries',t=>{
  const d=sandbox(t);
  const prev=process.env.LUCIDSIEVE_BLOCKS;
  process.env.LUCIDSIEVE_BLOCKS='1';
  t.after(()=>{if(prev===undefined) delete process.env.LUCIDSIEVE_BLOCKS; else process.env.LUCIDSIEVE_BLOCKS=prev;});
  const base='a'.repeat(16383)+'🥭'+'b'.repeat(18000);
  const first=a.storeInVault('x',{content:base},d);
  const second=a.storeInVault('x',{content:base+'!'},d);
  assert.equal(first.blocks.length,3);
  assert.equal(new Set([...first.blocks,...second.blocks]).size,4);
  assert.equal(a.recallFromVault('x',first.refId,{offset:0,length:48000},d).content,base);
  assert.equal(a.auditVault(d).issues.length,0);
});

test('A pending index replays before the next allocation',t=>{
  const d=sandbox(t);
  a.storeInVault('s',{content:'first'},d);
  const idx=path.join(getSessionDir('s',d),'vault-index.json');
  fs.renameSync(idx,idx+'.pending');
  assert.equal(a.storeInVault('s',{content:'second'},d).refId,'v002');
  assert.equal(a.listVaultIndex('s',d).length,2);
});

test('Cache simulator charges only the rewritten suffix',()=>{
  const cost=estimateTimelineCost([{tokensAfter:1000},{tokensAfter:800,prefixMutated:true,preservedPrefixTokens:600}],'claude-sonnet-4');
  assert.equal(cost.cacheReadTokens,600);
  assert.equal(cost.cacheWriteTokens,1200);
  assert.equal(evaluateEpochCost(1000,10000,12.5).profitable,false);
  assert.equal(evaluateEpochCost(1000,10000,1.2).profitable,true);
});

test('Economic gate defers expensive epochs without writing the Vault',()=>{
  const {arms}=runComparison({turns:36,customConfig:{profile:'performance',costAwarePruning:true,expectedTurns:0}});
  assert.ok(arms[1].timeline.some(t=>t.costDecision?.due && !t.costDecision.profitable && !t.epochAdvanced));
  assert.ok(arms[3].timeline.some(t=>t.costDecision?.due && !t.costDecision.profitable && !t.epochAdvanced));
  assert.equal(arms[3].vaultRefs,0);
  assert.ok(arms[1].timeline.some(t=>t.epochAdvanced && t.preservedPrefixTokens>0));
});

test('Adaptive profile advances under high context pressure even with a high penalty',t=>{
  const d=sandbox(t);
  const cfg={...DEFAULT_CONFIG,profile:'adaptive',rewriteMargin:1000,maxHotToolOutputChars:0};
  const messages=[{info:{role:'assistant'},parts:[{type:'tool',tool:'read',state:{status:'completed',input:{filePath:'a.txt'},output:'text '.repeat(3000)}}]}];
  for(let i=0;i<3;i++) messages.push({info:{role:'user'},parts:[{type:'text',text:'goal '.repeat(3000)}]});
  const r=pruneMessagesInPlace('pressure',messages,cfg,d,{hostLimit:16000});
  assert.ok(r.costDecision?.pressureBypass);
  assert.ok(r.epochAdvanced);
});
