#!/usr/bin/env node
/**
 * LucidSieve Multi-Agent Installer & Uninstaller
 *
 * Installs or removes LucidSieve cleanly across:
 *   - opencode  : OpenCode & Gambiarra Infinite (native V1/V2 plugin + MCP + skill)
 *   - claude    : Claude Code (MCP in ~/.claude.json + PostToolUse/PreCompact hooks + skill)
 *   - gemini    : Gemini CLI / Antigravity (MCP + AfterTool/PreCompress hooks in ~/.gemini/settings.json + skill)
 *   - codex     : OpenAI Codex CLI (MCP in ~/.codex/config.toml + skill)
 *   - cursor    : Cursor (MCP in ~/.cursor/mcp.json + rule ~/.cursor/rules/lucidsieve.mdc + skill)
 *
 * Usage:
 *   node scripts/install-agents.mjs --target all
 *   node scripts/install-agents.mjs --target claude,gemini,codex,cursor,opencode
 *   node scripts/install-agents.mjs --target all --uninstall
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { PROJECT_ROOT } from '../src/core/config.mjs';
import { discoverTargets, installIntoConfig } from './install.mjs';
import { uninstallFromConfig } from './uninstall.mjs';

export const SUPPORTED_AGENTS = Object.freeze(['opencode', 'claude', 'gemini', 'codex', 'cursor']);

const HOOK_MARKER = 'universal-hook.mjs';
const TOML_START = '# >>> lucidsieve-mcp start >>>';
const TOML_END = '# <<< lucidsieve-mcp end <<<';

function backupOnce(filePath) {
  if (!fs.existsSync(filePath)) return;
  const bakPath = `${filePath}.lucidsieve-bak`;
  if (!fs.existsSync(bakPath)) {
    fs.copyFileSync(filePath, bakPath);
  }
}

function readJsonOrEmpty(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  backupOnce(filePath);
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function copySkillFile(targetSkillPath, projectRoot = PROJECT_ROOT, usageNote = '') {
  const srcSkill = path.join(projectRoot, 'skills', 'lucidsieve', 'SKILL.md');
  if (!fs.existsSync(srcSkill)) return false;
  fs.mkdirSync(path.dirname(targetSkillPath), { recursive: true });
  if (usageNote) {
    const skill = fs.readFileSync(srcSkill, 'utf8').trimEnd();
    fs.writeFileSync(targetSkillPath, `${skill}\n\n${usageNote}\n`, 'utf8');
  } else {
    fs.copyFileSync(srcSkill, targetSkillPath);
  }
  return true;
}

function removeFileIfExists(filePath) {
  if (fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
    return true;
  }
  return false;
}

function buildHookCommand(hookPath, host, event) {
  return `node "${hookPath}" --host ${host} --event ${event}`;
}

function isLucidHookEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof entry.command === 'string' && entry.command.includes(HOOK_MARKER)) return true;
  if (Array.isArray(entry.hooks)) {
    return entry.hooks.some((h) => typeof h?.command === 'string' && h.command.includes(HOOK_MARKER));
  }
  return false;
}

function upsertHookEvent(hooksObj, eventName, commandStr) {
  const list = Array.isArray(hooksObj[eventName]) ? hooksObj[eventName].filter((e) => !isLucidHookEntry(e)) : [];
  list.push({
    matcher: '.*',
    hooks: [
      {
        type: 'command',
        command: commandStr,
      },
    ],
  });
  hooksObj[eventName] = list;
}

function removeHookEvent(hooksObj, eventName) {
  if (!hooksObj || !Array.isArray(hooksObj[eventName])) return;
  hooksObj[eventName] = hooksObj[eventName].filter((e) => !isLucidHookEntry(e));
  if (hooksObj[eventName].length === 0) {
    delete hooksObj[eventName];
  }
}

function tomlEscape(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function buildCursorRuleContent() {
  return [
    '---',
    'description: LucidSieve lossless vault recall, log archiving, and anti-amnesia anchoring',
    'alwaysApply: true',
    '---',
    '',
    '# LucidSieve Context Discipline',
    '',
    '1. Never guess around `[LucidSieve Vault #vNNN]` stubs — call `lucidsieve_vault_recall(ref_id="vNNN")` or `lucidsieve_vault_search(query="...")`.',
    '2. Pin critical constraints, architecture decisions, and bug root causes with `lucidsieve_anchor_pin(...)` so they survive compaction and handoffs verbatim.',
    '3. For very large logs/payloads you want archived losslessly, call `lucidsieve_vault_store(content="...", tool="bash")` to get a compact digest + `#vNNN` ref.',
    '4. Call `lucidsieve_context_pulse()` to check session health or `lucidsieve_session_handoff()` before starting a fresh chat.',
    '',
  ].join('\n');
}

export function installClaude({ homeDir = os.homedir(), projectRoot = PROJECT_ROOT } = {}) {
  const mcpServerPath = path.join(projectRoot, 'src', 'mcp', 'server.mjs');
  const hookPath = path.join(projectRoot, 'src', 'adapters', 'universal-hook.mjs');

  // 1. Register MCP server in ~/.claude.json
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  const claudeJson = readJsonOrEmpty(claudeJsonPath);
  claudeJson.mcpServers = claudeJson.mcpServers && typeof claudeJson.mcpServers === 'object' ? claudeJson.mcpServers : {};
  claudeJson.mcpServers.lucidsieve = {
    type: 'stdio',
    command: 'node',
    args: [mcpServerPath],
  };
  writeJsonFile(claudeJsonPath, claudeJson);

  // 2. Register PostToolUse + PreCompact hooks in ~/.claude/settings.json
  const settingsPath = path.join(homeDir, '.claude', 'settings.json');
  const settings = readJsonOrEmpty(settingsPath);
  settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  upsertHookEvent(settings.hooks, 'PostToolUse', buildHookCommand(hookPath, 'claude', 'post-tool'));
  upsertHookEvent(settings.hooks, 'PreCompact', buildHookCommand(hookPath, 'claude', 'pre-compact'));
  writeJsonFile(settingsPath, settings);

  // 3. Install skill in ~/.claude/skills/lucidsieve/SKILL.md
  const skillPath = path.join(homeDir, '.claude', 'skills', 'lucidsieve', 'SKILL.md');
  copySkillFile(skillPath, projectRoot);

  return { agent: 'claude', ok: true, files: [claudeJsonPath, settingsPath, skillPath] };
}

export function uninstallClaude({ homeDir = os.homedir() } = {}) {
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  if (fs.existsSync(claudeJsonPath)) {
    const claudeJson = readJsonOrEmpty(claudeJsonPath);
    if (claudeJson.mcpServers?.lucidsieve) {
      delete claudeJson.mcpServers.lucidsieve;
      writeJsonFile(claudeJsonPath, claudeJson);
    }
  }
  const settingsPath = path.join(homeDir, '.claude', 'settings.json');
  if (fs.existsSync(settingsPath)) {
    const settings = readJsonOrEmpty(settingsPath);
    if (settings.hooks) {
      removeHookEvent(settings.hooks, 'PostToolUse');
      removeHookEvent(settings.hooks, 'PreCompact');
      writeJsonFile(settingsPath, settings);
    }
  }
  const skillPath = path.join(homeDir, '.claude', 'skills', 'lucidsieve', 'SKILL.md');
  removeFileIfExists(skillPath);
  return { agent: 'claude', ok: true, removed: true };
}

export function installGemini({ homeDir = os.homedir(), projectRoot = PROJECT_ROOT } = {}) {
  const mcpServerPath = path.join(projectRoot, 'src', 'mcp', 'server.mjs');
  const hookPath = path.join(projectRoot, 'src', 'adapters', 'universal-hook.mjs');

  const settingsPath = path.join(homeDir, '.gemini', 'settings.json');
  const settings = readJsonOrEmpty(settingsPath);
  settings.mcpServers = settings.mcpServers && typeof settings.mcpServers === 'object' ? settings.mcpServers : {};
  settings.mcpServers.lucidsieve = {
    command: 'node',
    args: [mcpServerPath],
  };
  settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  upsertHookEvent(settings.hooks, 'AfterTool', buildHookCommand(hookPath, 'gemini', 'post-tool'));
  upsertHookEvent(settings.hooks, 'PreCompress', buildHookCommand(hookPath, 'gemini', 'pre-compact'));
  writeJsonFile(settingsPath, settings);

  const skillPath = path.join(homeDir, '.gemini', 'skills', 'lucidsieve', 'SKILL.md');
  copySkillFile(skillPath, projectRoot);

  return { agent: 'gemini', ok: true, files: [settingsPath, skillPath] };
}

export function uninstallGemini({ homeDir = os.homedir() } = {}) {
  const settingsPath = path.join(homeDir, '.gemini', 'settings.json');
  if (fs.existsSync(settingsPath)) {
    const settings = readJsonOrEmpty(settingsPath);
    let changed = false;
    if (settings.mcpServers?.lucidsieve) {
      delete settings.mcpServers.lucidsieve;
      changed = true;
    }
    if (settings.hooks) {
      removeHookEvent(settings.hooks, 'AfterTool');
      removeHookEvent(settings.hooks, 'PreCompress');
      changed = true;
    }
    if (changed) writeJsonFile(settingsPath, settings);
  }
  const skillPath = path.join(homeDir, '.gemini', 'skills', 'lucidsieve', 'SKILL.md');
  removeFileIfExists(skillPath);
  return { agent: 'gemini', ok: true, removed: true };
}

function stripLucidTomlSection(rawToml) {
  const markerRe = new RegExp(`\\r?\\n?${TOML_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${TOML_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?\\n?`, 'g');
  let cleaned = rawToml.replace(markerRe, '\n');
  // Also strip unmarked [mcp_servers.lucidsieve] table if present
  cleaned = cleaned.replace(/(?:^|\r?\n)\[mcp_servers\.lucidsieve\][^\[]*/g, '\n');
  return cleaned.replace(/\n{3,}/g, '\n\n').trimEnd();
}

export function installCodex({ homeDir = os.homedir(), projectRoot = PROJECT_ROOT } = {}) {
  const mcpServerPath = path.join(projectRoot, 'src', 'mcp', 'server.mjs');
  const tomlPath = path.join(homeDir, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
  backupOnce(tomlPath);

  const existing = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, 'utf8') : '';
  const stripped = stripLucidTomlSection(existing);
  const block = [
    TOML_START,
    '[mcp_servers.lucidsieve]',
    'command = "node"',
    `args = ["${tomlEscape(mcpServerPath)}"]`,
    TOML_END,
  ].join('\n');

  const nextToml = stripped ? `${stripped}\n\n${block}\n` : `${block}\n`;
  fs.writeFileSync(tomlPath, nextToml, 'utf8');

  const skillPath = path.join(homeDir, '.codex', 'skills', 'lucidsieve', 'SKILL.md');
  const archivePath = path.resolve(projectRoot, 'src', 'cli', 'archive-log.mjs');
  copySkillFile(skillPath, projectRoot, `Run the local archive CLI with Node at \`${archivePath}\`.`);

  return { agent: 'codex', ok: true, files: [tomlPath, skillPath] };
}

export function uninstallCodex({ homeDir = os.homedir() } = {}) {
  const tomlPath = path.join(homeDir, '.codex', 'config.toml');
  if (fs.existsSync(tomlPath)) {
    const existing = fs.readFileSync(tomlPath, 'utf8');
    const stripped = stripLucidTomlSection(existing);
    fs.writeFileSync(tomlPath, stripped ? `${stripped}\n` : '', 'utf8');
  }
  const skillPath = path.join(homeDir, '.codex', 'skills', 'lucidsieve', 'SKILL.md');
  removeFileIfExists(skillPath);
  return { agent: 'codex', ok: true, removed: true };
}

export function installCursor({ homeDir = os.homedir(), projectRoot = PROJECT_ROOT } = {}) {
  const mcpServerPath = path.join(projectRoot, 'src', 'mcp', 'server.mjs');
  const mcpJsonPath = path.join(homeDir, '.cursor', 'mcp.json');
  const mcpJson = readJsonOrEmpty(mcpJsonPath);
  mcpJson.mcpServers = mcpJson.mcpServers && typeof mcpJson.mcpServers === 'object' ? mcpJson.mcpServers : {};
  mcpJson.mcpServers.lucidsieve = {
    command: 'node',
    args: [mcpServerPath],
  };
  writeJsonFile(mcpJsonPath, mcpJson);

  const rulePath = path.join(homeDir, '.cursor', 'rules', 'lucidsieve.mdc');
  fs.mkdirSync(path.dirname(rulePath), { recursive: true });
  fs.writeFileSync(rulePath, buildCursorRuleContent(), 'utf8');

  const skillPath = path.join(homeDir, '.cursor', 'skills', 'lucidsieve', 'SKILL.md');
  copySkillFile(skillPath, projectRoot);

  return { agent: 'cursor', ok: true, files: [mcpJsonPath, rulePath, skillPath] };
}

export function uninstallCursor({ homeDir = os.homedir() } = {}) {
  const mcpJsonPath = path.join(homeDir, '.cursor', 'mcp.json');
  if (fs.existsSync(mcpJsonPath)) {
    const mcpJson = readJsonOrEmpty(mcpJsonPath);
    if (mcpJson.mcpServers?.lucidsieve) {
      delete mcpJson.mcpServers.lucidsieve;
      writeJsonFile(mcpJsonPath, mcpJson);
    }
  }
  removeFileIfExists(path.join(homeDir, '.cursor', 'rules', 'lucidsieve.mdc'));
  removeFileIfExists(path.join(homeDir, '.cursor', 'skills', 'lucidsieve', 'SKILL.md'));
  return { agent: 'cursor', ok: true, removed: true };
}

export function installOpenCodeTargets() {
  const targets = discoverTargets();
  const files = [];
  for (const t of targets) {
    const res = installIntoConfig(t.configPath, { removeConflicts: true });
    files.push(res.configPath);
  }
  return { agent: 'opencode', ok: true, files };
}

export function uninstallOpenCodeTargets() {
  const targets = discoverTargets();
  for (const t of targets) {
    uninstallFromConfig(t.configPath);
  }
  return { agent: 'opencode', ok: true, removed: true };
}

export function installAgents(targets = ['all'], { uninstall = false, homeDir = os.homedir(), projectRoot = PROJECT_ROOT } = {}) {
  const expanded = targets.flatMap((t) =>
    String(t)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const resolved = expanded.includes('all') || expanded.length === 0 ? [...SUPPORTED_AGENTS] : [...new Set(expanded)];
  const results = [];

  for (const agent of resolved) {
    if (!SUPPORTED_AGENTS.includes(agent)) {
      results.push({ agent, ok: false, error: `Unknown target "${agent}". Supported: ${SUPPORTED_AGENTS.join(', ')}` });
      continue;
    }
    try {
      if (agent === 'opencode') {
        results.push(uninstall ? uninstallOpenCodeTargets() : installOpenCodeTargets());
      } else if (agent === 'claude') {
        results.push(uninstall ? uninstallClaude({ homeDir }) : installClaude({ homeDir, projectRoot }));
      } else if (agent === 'gemini') {
        results.push(uninstall ? uninstallGemini({ homeDir }) : installGemini({ homeDir, projectRoot }));
      } else if (agent === 'codex') {
        results.push(uninstall ? uninstallCodex({ homeDir }) : installCodex({ homeDir, projectRoot }));
      } else if (agent === 'cursor') {
        results.push(uninstall ? uninstallCursor({ homeDir }) : installCursor({ homeDir, projectRoot }));
      }
    } catch (err) {
      results.push({ agent, ok: false, error: err?.message || String(err) });
    }
  }
  return results;
}

function parseCliArgs(argv) {
  const targets = [];
  let uninstall = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--uninstall' || a === '-u') uninstall = true;
    else if ((a === '--target' || a === '-t') && argv[i + 1]) targets.push(argv[++i]);
    else if (!a.startsWith('-')) targets.push(a);
  }
  return { targets: targets.length > 0 ? targets : ['all'], uninstall };
}

function main() {
  const { targets, uninstall } = parseCliArgs(process.argv.slice(2));
  const action = uninstall ? 'Uninstalling' : 'Installing';
  console.log(`${action} LucidSieve (${PROJECT_ROOT}) for: ${targets.join(', ')}\n`);

  const results = installAgents(targets, { uninstall });
  for (const r of results) {
    if (r.ok) {
      console.log(`[OK]   ${r.agent}${r.files ? ` -> ${r.files.join(', ')}` : ' (removed)'}`);
    } else {
      console.error(`[FAIL] ${r.agent}: ${r.error}`);
      process.exitCode = 1;
    }
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  main();
}
