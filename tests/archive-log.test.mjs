import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { listVaultIndex, recallFromVault } from '../src/core/vault.mjs';

const archivePath = fileURLToPath(new URL('../src/cli/archive-log.mjs', import.meta.url));

function makeFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidsieve-archive-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { file: path.join(directory, 'test output.log'), dataDir: path.join(directory, 'state') };
}

function runArchive(file, dataDir, args) {
  const result = spawnSync(process.execPath, [archivePath, '--file', file, ...args], {
    env: { ...process.env, LUCIDSIEVE_DATA_DIR: dataDir },
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  return result;
}

it('summarizes passing tests without treating their titles or zero counters as failures', (t) => {
  const { file, dataDir } = makeFixture(t);
  const passing = Array.from({ length: 12 }, (_, i) => `✔ handles error and failed retry ${i}`);
  const log = [...passing, 'ℹ pass 12', 'ℹ fail 0', '0 errors, 0 warnings'].join('\n');
  fs.writeFileSync(file, log);
  for (const args of [[], ['--exit-code', '0']]) {
    const result = runArchive(file, dataDir, ['--session-id', 'passing', ...args]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /12 passing lines collapsed, 0 failure/);
    assert.doesNotMatch(result.stdout, /Failures:|Key error lines:/);
    assert.doesNotMatch(listVaultIndex('passing', dataDir)[0].summary, /^errors:/);
  }
});

it('respects an explicit zero exit code while still detecting failures when it is omitted', (t) => {
  const { file, dataDir } = makeFixture(t);
  fs.writeFileSync(file, 'FAIL expected example\n');
  const success = runArchive(file, dataDir, ['--session-id', 'success', '--exit-code', '0']);
  assert.doesNotMatch(success.stdout, /Key error lines:/);
  assert.doesNotMatch(listVaultIndex('success', dataDir)[0].summary, /^errors:/);
  const unknown = runArchive(file, dataDir, ['--session-id', 'unknown']);
  assert.match(unknown.stdout, /Key error lines:/);
});

it('archives a noisy failure and returns its diagnostic and original exit code', (t) => {
  const { file, dataDir } = makeFixture(t);
  const noise = Array.from({ length: 150 }, (_, index) => `Verbose build trace ${index}: scanned workspace input`);
  const diagnostic = 'Error: missing handler';
  const frame = '    at run (src/runner.mjs:47:9)';
  const log = [...noise.slice(0, 75), diagnostic, frame, ...noise.slice(75), ''].join('\r\n');
  fs.writeFileSync(file, log);

  const result = runArchive(file, dataDir, ['--session-id', 'capture-test', '--exit-code', '7', '--target', 'npm test']);

  assert.equal(result.status, 7, result.stderr);
  const reference = result.stdout.match(/\[LucidSieve Vault #(v\d+) \| shell npm test \|/);
  assert.ok(reference, result.stdout);
  assert.ok(result.stdout.includes(diagnostic));
  assert.ok(result.stdout.includes(frame.trim()));
  assert.match(result.stdout, /Vault session: capture-test/);
  assert.match(result.stdout, /Exit code: 7\b/);
  assert.doesNotMatch(result.stdout, /Verbose build trace 42:/);
  assert.ok(result.stdout.length < log.length / 4);

  const recalled = recallFromVault('capture-test', reference[1], { offset: 0, length: log.length }, dataDir);
  assert.equal(recalled.ok, true, recalled.error);
  assert.equal(recalled.content, log);
});

it('keeps the full text of a BOM-marked UTF-16LE PowerShell log', (t) => {
  const { file, dataDir } = makeFixture(t);
  const log = 'Concluído ✓\r\narquivo: ação.txt\r\n';
  fs.writeFileSync(file, `\ufeff${log}`, 'utf16le');

  const result = runArchive(file, dataDir, ['--session-id', 'powershell-test']);

  assert.equal(result.status, 0, result.stderr);
  const reference = result.stdout.match(/\[LucidSieve Vault #(v\d+) \|/);
  assert.ok(reference, result.stdout);
  const recalled = recallFromVault('powershell-test', reference[1], { offset: 0, length: log.length }, dataDir);
  assert.equal(recalled.ok, true, recalled.error);
  assert.equal(recalled.content, log);
});

it('preserves a nonzero command status when the Vault cannot be written', (t) => {
  const { file, dataDir } = makeFixture(t);
  const log = 'Error: entire failing log should stay in the source file\n';
  fs.writeFileSync(file, log);
  fs.writeFileSync(dataDir, 'A regular file cannot be used as a Vault directory.');

  for (const [args, expectedStatus] of [[['--exit-code', '7'], 7], [[], 1]]) {
    const result = runArchive(file, dataDir, args);

    assert.equal(result.status, expectedStatus, result.stderr);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.trim());
    assert.ok(!result.stderr.includes(log.trim()));
  }
  assert.equal(fs.readFileSync(file, 'utf8'), log);
});
