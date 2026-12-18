import { auditVault } from '../src/core/vault.mjs';
import fs from 'fs';
import path from 'path';
import { getDataDir, loadConfig, PROJECT_ROOT } from '../src/core/config.mjs';
import { discoverTargets } from './install.mjs';

const CONFLICTING_PLUGINS = ['billion-context', '@tarquinen/opencode-dcp', 'opencode-dcp'];

function checkFileExists(label, filePath) {
  const ok = fs.existsSync(filePath);
  console.log(`${ok ? '[OK]  ' : '[FAIL]'} ${label}: ${filePath}`);
  return ok;
}

function main() {
  let healthy = true;
  console.log('=== LucidSieve Doctor ===\n');

  const audit = auditVault();
  console.log('[INFO] Vault checked:', audit.checked);
  for (const issue of audit.issues) console.log('[WARN]', issue);
  if (audit.issues.length) healthy = false;
  // 1. Verify project files
  healthy &= checkFileExists('Plugin Entry', path.join(PROJECT_ROOT, 'src', 'plugin', 'index.mjs'));
  healthy &= checkFileExists('MCP Server  ', path.join(PROJECT_ROOT, 'src', 'mcp', 'server.mjs'));
  healthy &= checkFileExists('Skill File  ', path.join(PROJECT_ROOT, 'skills', 'lucidsieve', 'SKILL.md'));
  healthy &= checkFileExists('Config File ', path.join(PROJECT_ROOT, 'lucidsieve.config.json'));

  const cfg = loadConfig();
  const tmLabel = cfg.testMode?.enabled
    ? cfg.testMode.dryRun
      ? 'SHADOW (dry-run + trace)'
      : cfg.testMode.preset === 'accelerated'
        ? 'ACCELERATED (low thresholds + trace)'
        : 'TRACE'
    : 'OFF';
  const reasoningLabel = cfg.maxOldReasoningChars > 0 ? cfg.maxOldReasoningChars : 'OFF';
  console.log(
    `\n[INFO] Settings: profile=${cfg.profile || 'balanced'}, hotTurns=${cfg.hotTurns}, cacheEpochStep=${cfg.cacheEpochStep}, frontierLogChars=${cfg.frontierLogChars}, maxHot=${cfg.maxHotToolOutputChars}, reasoningPrune=${reasoningLabel}, compactTrigger=${Math.round((cfg.compaction?.triggerRatio ?? 0.68) * 100)}%, retention=${cfg.vaultRetentionDays}d, testMode=${tmLabel}`,
  );

  // 2. Verify data dir / vault health
  const dataDir = getDataDir();
  const sessionsDir = path.join(dataDir, 'sessions');
  const sessionCount = fs.existsSync(sessionsDir)
    ? fs.readdirSync(sessionsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length
    : 0;
  console.log(`[INFO] Vault Data Dir: ${dataDir} (${sessionCount} session(s) stored)\n`);

  // 3. Verify target OpenCode / Gambiarra Infinite configs
  const targets = discoverTargets();
  for (const target of targets) {
    console.log(`--- ${target.name} ---`);
    if (!fs.existsSync(target.configPath)) {
      console.log(`[WARN] Config not found: ${target.configPath}`);
      healthy = false;
      continue;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(target.configPath, 'utf8'));
      const plugins = [
        ...(Array.isArray(parsed.plugin) ? parsed.plugin : []),
        ...(Array.isArray(parsed.plugins) ? parsed.plugins : []),
      ];
      const hasLucid = plugins.some(
        (p) => typeof p === 'string' && path.resolve(p).toLowerCase() === path.resolve(PROJECT_ROOT).toLowerCase(),
      );
      const conflicts = plugins.filter(
        (p) => typeof p === 'string' && CONFLICTING_PLUGINS.some((c) => p.toLowerCase().includes(c)),
      );
      const hasMcp = Boolean(parsed.mcp?.servers?.lucidsieve);
      const autoCompact = parsed.compaction?.auto;

      console.log(`${hasLucid ? '[OK]  ' : '[FAIL]'} Plugin registered in ${target.configPath}`);
      console.log(`${hasMcp ? '[OK]  ' : '[FAIL]'} MCP server registered (mcp.servers.lucidsieve)`);
      if (conflicts.length > 0) {
        console.log(`[WARN] Conflicting context plugin(s) detected: ${conflicts.join(', ')}`);
        healthy = false;
      } else {
        console.log('[OK]   No conflicting context plugins');
      }
      console.log(`[INFO] Native compaction.auto = ${String(autoCompact)}\n`);

      if (!hasLucid || !hasMcp) healthy = false;
    } catch (err) {
      console.log(`[FAIL] Could not read/parse ${target.configPath}: ${err.message}\n`);
      healthy = false;
    }
  }

  console.log(healthy ? '=== RESULT: HEALTHY ===' : '=== RESULT: ISSUES DETECTED ===');
  if (!healthy) process.exitCode = 1;
}

main();
