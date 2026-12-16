import fs from 'fs';
import os from 'os';
import path from 'path';
import { PROJECT_ROOT } from '../src/core/config.mjs';

const CONFLICTING_PLUGINS = ['billion-context', '@tarquinen/opencode-dcp', 'opencode-dcp'];

export function discoverTargets() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

  const targets = [];

  // 1. Gambiarra Infinite (mirrors gambiarra.cmd precedence)
  const larpXdg = path.join(appData, 'ai.larpcode.desktop.dev', 'xdg', 'config', 'opencode', 'opencode.json');
  const gambiarraXdg = path.join(appData, 'GambiarraInfinite', 'xdg', 'config', 'opencode', 'opencode.json');

  if (fs.existsSync(path.dirname(larpXdg))) {
    targets.push({ name: 'Gambiarra Infinite', configPath: larpXdg });
  } else if (fs.existsSync(path.dirname(gambiarraXdg))) {
    targets.push({ name: 'Gambiarra Infinite', configPath: gambiarraXdg });
  }

  // 2. Standard OpenCode
  const standardOpenCode = path.join(home, '.config', 'opencode', 'opencode.json');
  targets.push({ name: 'OpenCode (Global)', configPath: standardOpenCode });

  return targets;
}

export function installIntoConfig(configPath, { removeConflicts = true } = {}) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });

  let config = {};
  const existed = fs.existsSync(configPath);
  if (existed) {
    const raw = fs.readFileSync(configPath, 'utf8');
    config = JSON.parse(raw);
    const bakPath = `${configPath}.lucidsieve-bak`;
    if (!fs.existsSync(bakPath)) {
      fs.writeFileSync(bakPath, raw, 'utf8');
    }
  }

  // 1. Register plugin path (deduplicated) and optionally remove conflicting plugins
  const pluginKey = Array.isArray(config.plugins) && !Array.isArray(config.plugin) ? 'plugins' : 'plugin';
  const currentPlugins = Array.isArray(config[pluginKey]) ? [...config[pluginKey]] : [];
  const removedConflicts = [];

  const filteredPlugins = currentPlugins.filter((entry) => {
    if (typeof entry !== 'string') return true;
    const lower = entry.trim().toLowerCase();
    if (removeConflicts && CONFLICTING_PLUGINS.some((c) => lower === c || lower.endsWith(`/${c}`) || lower.endsWith(`\\${c}`))) {
      removedConflicts.push(entry);
      return false;
    }
    if (path.resolve(entry).toLowerCase() === path.resolve(PROJECT_ROOT).toLowerCase()) {
      return false;
    }
    return true;
  });

  filteredPlugins.push(PROJECT_ROOT);
  config[pluginKey] = filteredPlugins;

  // 2. Register companion local MCP server
  const mcpServerPath = path.join(PROJECT_ROOT, 'src', 'mcp', 'server.mjs');
  config.mcp = config.mcp && typeof config.mcp === 'object' ? config.mcp : {};
  config.mcp.servers = config.mcp.servers && typeof config.mcp.servers === 'object' ? config.mcp.servers : {};
  config.mcp.servers.lucidsieve = {
    type: 'local',
    command: ['node', mcpServerPath],
    enabled: true,
  };

  // 3. Keep native cliff-edge auto-compaction off so LucidSieve orchestrates compaction cleanly
  config.compaction = config.compaction && typeof config.compaction === 'object' ? config.compaction : {};
  if (config.compaction.auto === undefined) {
    config.compaction.auto = false;
  }

  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { configPath, existed, removedConflicts, pluginKey };
}

function main() {
  const targets = discoverTargets();
  console.log(`Installing LucidSieve from: ${PROJECT_ROOT}\n`);

  for (const target of targets) {
    try {
      const res = installIntoConfig(target.configPath, { removeConflicts: true });
      console.log(`[OK] ${target.name}`);
      console.log(`     Config: ${res.configPath}`);
      if (res.removedConflicts.length > 0) {
        console.log(`     Removed conflicting plugins: ${res.removedConflicts.join(', ')}`);
      }
      if (res.existed) {
        console.log(`     Backup preserved: ${res.configPath}.lucidsieve-bak`);
      }
    } catch (err) {
      console.error(`[FAIL] ${target.name} (${target.configPath}): ${err.message}`);
      process.exitCode = 1;
    }
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  main();
}
