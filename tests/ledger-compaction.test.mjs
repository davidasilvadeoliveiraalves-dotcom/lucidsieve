import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULT_CONFIG, getSessionDir } from '../src/core/config.mjs';
import {
  buildCompactionBlock,
  evaluateCompactionNeed,
  markCompactionFinished,
  markCompactionStarted,
} from '../src/core/compaction.mjs';
import {
  captureObjectiveFromMessages,
  loadLedger,
  pinAnchor,
  recordToolObservation,
  saveLedger,
  unpinAnchor,
} from '../src/core/ledger.mjs';
import { handleToolCall } from '../src/mcp/server.mjs';
import { storeInVault } from '../src/core/vault.mjs';

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lucidsieve-ledger-'));
}

describe('Anti-Amnesia State Ledger & Compaction Orchestrator', () => {
  it('rejects stale full-ledger saves without losing a pin from another writer', (t) => {
    const dir = mkTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const first = loadLedger('save', dir);
    first.stats.prunePasses = 1;
    saveLedger('save', first, dir);
    const stale = loadLedger('save', dir);
    pinAnchor('save', { key: 'keep', value: 'recent' }, dir);
    assert.throws(() => saveLedger('save', stale, dir), /stale/i);
    const latest = loadLedger('save', dir);
    assert.equal(latest.pins[0].value, 'recent');
    assert.equal(latest.stats.prunePasses, 1);
  });

  it('refuses to replace a damaged ledger with a partial update', (t) => {
    const dir = mkTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const session = getSessionDir('damaged', dir);
    fs.mkdirSync(session, { recursive: true });
    const file = path.join(session, 'ledger.json');
    fs.writeFileSync(file, '{"pins":[');
    assert.throws(() => pinAnchor('damaged', { key: 'new', value: 'new' }, dir));
    assert.equal(fs.readFileSync(file, 'utf8'), '{"pins":[');
  });

  it('can remove an objective stored by 5.0 without leaving it in the handoff', (t) => {
    const dir = mkTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const session = getSessionDir('old', dir);
    fs.mkdirSync(session, { recursive: true });
    fs.writeFileSync(path.join(session, 'ledger.json'), JSON.stringify({
      objective: 'legacy', pins: [{ category: 'objective', key: 'old', value: 'legacy' }],
    }));
    unpinAnchor('old', { key: 'old' }, dir);
    const handoff = handleToolCall('lucidsieve_session_handoff', { session_id: 'old' }, dir);
    assert.doesNotMatch(handoff.content[0].text, /legacy/);
  });

  it('preserves pins, file observations and counters written by independent processes', async (t) => {
    const dir = mkTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const core = new URL('../src/core/', import.meta.url).href;
    const code = `
      import { pinAnchor, recordToolObservation } from '${core}ledger.mjs';
      import { markCompactionFinished } from '${core}compaction.mjs';
      const [, dir, worker] = process.argv;
      for (let i = 0; i < 5; i++) {
        pinAnchor('shared', { key: worker + '-' + i, value: 'keep' }, dir);
        recordToolObservation('shared', { tool: 'edit', args: { path: 'shared.js' } }, dir);
        markCompactionFinished('shared', i, dir);
      }`;
    const runs = await Promise.allSettled([1, 2, 3, 4].map((worker) =>
      promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, dir, String(worker)])));
    for (const run of runs) if (run.status === 'rejected') throw run.reason;
    const ledger = loadLedger('shared', dir);
    assert.equal(new Set(ledger.pins.map(p => p.key)).size, 20);
    assert.equal(ledger.filesTouched['shared.js'].count, 20);
    assert.equal(ledger.stats.compactionsRecorded, 20);
  });

  it('restores the previous objective on unpin and forgets a pin with no original objective', (t) => {
    const dir = mkTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pin = (key, value) => pinAnchor('s', { category: 'objective', key, value }, dir);
    pin('one', 'temporary');
    unpinAnchor('s', { key: 'one' }, dir);
    assert.equal(loadLedger('s', dir).objective, '');
    captureObjectiveFromMessages('s', [{ role: 'user', content: 'original goal' }], dir);
    pin('one', 'first goal');
    pin('two', 'second goal');
    pin('one', 'updated goal');
    unpinAnchor('s', { key: 'ONE', category: 'objective' }, dir);
    assert.equal(loadLedger('s', dir).objective, 'second goal');
    unpinAnchor('s', { key: 'two' }, dir);
    const block = buildCompactionBlock('s', DEFAULT_CONFIG, dir);
    assert.match(block, /original goal/);
    assert.doesNotMatch(block, /temporary|updated goal|second goal/);
  });

  it('only clears failures for the command and working directory verified by a retry', (t) => {
    const dir = mkTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const observe = (command, cwd, output) =>
      recordToolObservation('checks', { tool: 'bash', args: { command, cwd }, output }, dir);
    observe('npm test', 'api', 'FAIL api');
    observe('npm test', 'ui', 'FAIL ui');
    observe('npm run lint', 'ui', 'OK');
    assert.equal(loadLedger('checks', dir).activeErrors.length, 2);
    observe('npm test', 'api', 'PASS');
    assert.deepEqual(loadLedger('checks', dir).activeErrors.map(e => e.message), ['FAIL ui']);
    observe('npm test', 'ui', 'PASS');
    assert.equal(loadLedger('checks', dir).activeErrors.length, 0);
  });

  it('tracks objective, pins, edited files, verified commands, errors, and renders compaction block', () => {
    const dir = mkTempDir();
    try {
      captureObjectiveFromMessages(
        's-led',
        [
          { info: { role: 'user' }, parts: [{ type: 'text', text: '<EXTREMELY_IMPORTANT>bootstrap</EXTREMELY_IMPORTANT>' }] },
          { info: { role: 'user' }, parts: [{ type: 'text', text: 'Build payment retry queue without altering DB schema' }] },
        ],
        dir,
      );

      pinAnchor('s-led', { category: 'constraint', key: 'db-lock', value: 'Never drop existing columns' }, dir);
      pinAnchor('s-led', { category: 'decision', key: 'backoff', value: 'Exponential backoff capped at 30s' }, dir);

      recordToolObservation('s-led', { tool: 'edit', args: { filePath: 'src/retry.ts' }, output: 'ok' }, dir);
      recordToolObservation('s-led', { tool: 'bash', args: { command: 'npm test' }, output: 'FAIL: timeout', isError: true }, dir);
      storeInVault('s-led', { tool: 'bash', target: 'npm test', summary: 'timeout trace', content: 'FAIL: timeout\nline2' }, dir);

      const block = buildCompactionBlock('s-led', DEFAULT_CONFIG, dir);
      assert.match(block, /<lucidsieve-anchor-ledger>/);
      assert.match(block, /Build payment retry queue without altering DB schema/);
      assert.match(block, /Never drop existing columns/);
      assert.match(block, /src\/retry\.ts/);
      assert.match(block, /#v001/);
      assert.match(block, /Anti-Lobotomy Compaction Rubric/);

      // Passing test command clears active errors
      recordToolObservation('s-led', { tool: 'bash', args: { command: 'npm test' }, output: 'All tests passed', isError: false }, dir);
      const ledger = loadLedger('s-led', dir);
      assert.equal(ledger.activeErrors.length, 0);

      const unpin = unpinAnchor('s-led', { key: 'backoff' }, dir);
      assert.equal(unpin.removed, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces threshold, child-session skip, in-flight lock, and anti-loop cooldown', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        defaultContextLimit: 100000,
        compaction: {
          ...DEFAULT_CONFIG.compaction,
          autoTrigger: true,
          triggerRatio: 0.68,
          cooldownMs: 60000,
          minTurnsBetween: 6,
        },
      };

      // Child subagent never triggers auto compaction
      const child = evaluateCompactionNeed('s-c', { estimatedTokens: 90000, turnCount: 20, isChild: true }, cfg, dir);
      assert.equal(child.shouldCompact, false);
      assert.equal(child.reason, 'child-session');

      // Below threshold stays healthy
      const low = evaluateCompactionNeed('s-c', { estimatedTokens: 40000, turnCount: 10, isChild: false }, cfg, dir);
      assert.equal(low.shouldCompact, false);

      // Above 68% triggers compaction
      const high = evaluateCompactionNeed('s-c', { estimatedTokens: 70000, turnCount: 12, isChild: false }, cfg, dir);
      assert.equal(high.shouldCompact, true);

      // While in-flight, blocks re-entry
      markCompactionStarted('s-c');
      const locked = evaluateCompactionNeed('s-c', { estimatedTokens: 75000, turnCount: 13, isChild: false }, cfg, dir);
      assert.equal(locked.shouldCompact, false);
      assert.equal(locked.reason, 'in-flight');

      // After finishing, cooldown prevents immediate loop
      markCompactionFinished('s-c', 13, dir);
      const cooled = evaluateCompactionNeed('s-c', { estimatedTokens: 75000, turnCount: 14, isChild: false }, cfg, dir);
      assert.equal(cooled.shouldCompact, false);
      assert.equal(cooled.reason, 'cooldown');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
