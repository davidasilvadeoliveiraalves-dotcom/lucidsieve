import fs from 'fs';
import path from 'path';
import { PROJECT_ROOT } from '../src/core/config.mjs';
import { discoverTargets } from './install.mjs';

export function uninstallFromConfig(configPath) {
  if (!fs.existsSync(configPath)) {
    return { configPath, skipped: true };
  }
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  for (const key of ['plugin', 'plugins']) {
    if (Array.isArray(config[key])) {
      config[key] = config[key].filter((entry) => {
        if (typeof entry !== 'string') return true;
        return path.resolve(entry).toLowerCase() !== path.resolve(PROJECT_ROOT).toLowerCase();
      });
    }
  }

  if (config.mcp?.servers?.lucidsieve) {
    delete config.mcp.servers.lucidsieve;
  }

  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { configPath, skipped: false };
}

function main() {
  const targets = discoverTargets();
  console.log('Uninstalling LucidSieve from OpenCode & Gambiarra Infinite...\n');
  for (const target of targets) {
    try {
      const res = uninstallFromConfig(target.configPath);
      if (res.skipped) {
        console.log(`[SKIP] ${target.name} (config not found: ${res.configPath})`);
      } else {
        console.log(`[OK] Removed LucidSieve from ${target.name}: ${res.configPath}`);
      }
    } catch (err) {
      console.error(`[FAIL] ${target.name}: ${err.message}`);
      process.exitCode = 1;
    }
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  main();
}
