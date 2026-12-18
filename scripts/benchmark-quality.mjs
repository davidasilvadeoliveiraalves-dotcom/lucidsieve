import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig } from '../src/core/config.mjs';
import { buildCompactionBlock } from '../src/core/compaction.mjs';
import { pinAnchor } from '../src/core/ledger.mjs';
import { pruneMessagesInPlace } from '../src/core/pruner.mjs';
import { listVaultIndex, recallFromVault, searchVault } from '../src/core/vault.mjs';
import { buildCustomStressTranscript } from '../src/lab/scenarios.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-quality-'));
const cfg = loadConfig();
const sid = 'quality';
const goal = 'Preserve public interface Zephyr42';
const constraint = 'Never retry command build-713';
const marker = 'STRESS_MARK_1';
try {
  const messages = [];
  const snapshots = [];
  const transcript = [60,40].flatMap(turns => buildCustomStressTranscript(sid,{turns}).messages);
  const original = transcript[1].parts[0].state.output;
  pinAnchor(sid, {category:'objective',key:'goal',value:goal},dir);
  pinAnchor(sid, {category:'constraint',key:'attempt',value:constraint},dir);
  for (const message of transcript) {
    messages.push(message);
    pruneMessagesInPlace(sid, messages, cfg, dir);
    if (messages.length % 20 === 0) snapshots.push(buildCompactionBlock(sid,cfg,dir));
  }
  const start = performance.now();
  const results = searchVault(sid, marker, {}, dir).results;
  const recovered = results.some(({refId}) => {
    const page = recallFromVault(sid, refId, {offset:0,length:48000},dir);
    return page.ok && page.content === original;
  });
  const report = {
    messages:messages.length, snapshots:snapshots.length, refs:listVaultIndex(sid,dir).length,
    goalsRetained:snapshots.filter(s=>s.includes(goal)).length,
    constraintsRetained:snapshots.filter(s=>s.includes(constraint)).length,
    firstFileRecovered:recovered, searchAndRecallMs:performance.now()-start, agent:null
  };
  // Optional explicitly selected agent adapter. Only synthetic data goes to stdin.
  const [runner, ...args] = process.argv.slice(2);
  if (runner) {
    const prompt = snapshots.at(-1) + '\nReturn JSON only with keys interfaceName and forbiddenCommand, each containing just the identifier.';
    const run = spawnSync(runner,args,{input:prompt,encoding:'utf8',timeout:120000,cwd:dir});
    if (run.error || run.status !== 0) throw run.error || new Error('Agent failed: '+run.status);
    const answer = JSON.parse(run.stdout);
    report.agent = {goal:answer.interfaceName==='Zephyr42',constraint:answer.forbiddenCommand==='build-713'};
  }
  console.log(JSON.stringify(report,null,2));
  if (!recovered || report.goalsRetained!==5 || report.constraintsRetained!==5 ||
    (report.agent && (!report.agent.goal || !report.agent.constraint))) process.exitCode=1;
} finally {
  fs.rmSync(dir,{recursive:true,force:true});
}
