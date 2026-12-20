import { createHash } from 'node:crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '../..');
export const DEFAULT_CONFIG_PATH = path.join(PROJECT_ROOT, 'lucidsieve.config.json');

export const DEFAULT_CONFIG = Object.freeze({
  profile: 'balanced',
  hotTurns: 6,
  cacheEpochStep: 4,
  minEpochSavingsTokens: 6000,
  maxOldToolOutputChars: 1800,
  maxWriteInputChars: 1800,
  maxHotToolOutputChars: 12000,
  maxOldReasoningChars: 1200,
  frontierNoiseClean: true,
  frontierLogChars: 4200,
  cacheRoiGate: true,
  minEpochSavingsRatio: 0.28,
  pressureBypassRatio: 0.45,
  maxImmediateVaultChars: 6000,
  adaptiveSmallWindow: true,
  vaultRetentionDays: 14,
  defaultContextLimit: 200000,
  compaction: {
    autoTrigger: true,
    triggerRatio: 0.68,
    warnRatio: 0.55,
    cooldownMs: 120000,
    minTurnsBetween: 6,
    maxLedgerChars: 4500,
    maxVaultIndexEntries: 25,
  },
  protectedTools: [
    'todowrite',
    'skill',
    'lucidsieve_anchor_pin',
    'lucidsieve_context_pulse',
    'lucidsieve_vault_recall',
    'lucidsieve_vault_search',
    'lucidsieve_vault_store',
    'lucidsieve_session_handoff',
  ],
  protectedFilePatterns: [
    'AGENTS.md',
    'GEMINI.md',
    'CLAUDE.md',
    'implementation_plan.md',
    'HANDOFF.md',
    '*.spec.md',
  ],
  testMode: {
    enabled: false,
    dryRun: false,
    trace: false,
    preset: 'none',
  },
});

export const ACCELERATED_PRESET = Object.freeze({
  hotTurns: 2,
  cacheEpochStep: 2,
  minEpochSavingsTokens: 1200,
  maxOldToolOutputChars: 600,
  maxWriteInputChars: 800,
  maxHotToolOutputChars: 4500,
  maxOldReasoningChars: 600,
  frontierLogChars: 2800,
  cacheRoiGate: true,
  minEpochSavingsRatio: 0.22,
  maxImmediateVaultChars: 2400,
  compaction: {
    triggerRatio: 0.35,
    warnRatio: 0.25,
    cooldownMs: 5000,
    minTurnsBetween: 2,
  },
});

export const PERFORMANCE_PRESET = Object.freeze({
  profile: 'performance',
  costAwarePruning: true,
  expectedTurns: 10,
  rewriteMargin: 1.15,
  hotTurns: 8,
  cacheEpochStep: 4,
  minEpochSavingsTokens: 6000,
  maxOldToolOutputChars: 6000,
  maxWriteInputChars: 8000,
  maxHotToolOutputChars: 32000,
  maxOldReasoningChars: 0,
  frontierNoiseClean: true,
  frontierLogChars: 0,
  cacheRoiGate: false,
  minEpochSavingsRatio: 0.28,
  pressureBypassRatio: 0.45,
  maxImmediateVaultChars: 12000,
  adaptiveSmallWindow: true,
  compaction: {
    triggerRatio: 0.62,
    warnRatio: 0.50,
    maxLedgerChars: 7500,
    maxVaultIndexEntries: 35,
  },
});

function mergeDeep(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return base;
  }
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      base[key] !== null &&
      typeof base[key] === 'object' &&
      !Array.isArray(base[key])
    ) {
      result[key] = mergeDeep(base[key], value);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function applyEnvAndPreset(config) {
  let effective = config;
  const tm = { ...(effective.testMode || DEFAULT_CONFIG.testMode) };

  const envMode = String(process.env.LUCIDSIEVE_TEST_MODE || '').trim().toLowerCase();
  if (envMode === 'shadow' || envMode === 'dry-run' || envMode === 'dryrun') {
    tm.enabled = true;
    tm.dryRun = true;
    tm.trace = true;
  } else if (envMode === 'accelerated' || envMode === 'fast') {
    tm.enabled = true;
    tm.dryRun = false;
    tm.trace = true;
    tm.preset = 'accelerated';
  } else if (envMode === 'trace' || envMode === 'active') {
    tm.enabled = true;
    tm.trace = true;
  } else if (envMode === 'off' || envMode === 'false' || envMode === '0') {
    tm.enabled = false;
    tm.dryRun = false;
    tm.trace = false;
    tm.preset = 'none';
  }

  if (process.env.LUCIDSIEVE_DRY_RUN === '1' || process.env.LUCIDSIEVE_DRY_RUN === 'true') {
    tm.enabled = true;
    tm.dryRun = true;
  }
  if (process.env.LUCIDSIEVE_TRACE === '1' || process.env.LUCIDSIEVE_TRACE === 'true') {
    tm.enabled = true;
    tm.trace = true;
  }

  effective = { ...effective, testMode: tm };

  if (tm.enabled && tm.preset === 'accelerated') {
    effective = mergeDeep(effective, ACCELERATED_PRESET);
    effective.testMode = tm;
  }

  return effective;
}

function readConfigFile(configPath = process.env.LUCIDSIEVE_CONFIG_PATH || DEFAULT_CONFIG_PATH) {
  try {
    if (configPath && fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
  } catch {
    // Use defaults when no readable configuration is available.
  }
  return {};
}

export function resolveProfile(settings) {
  const profile = settings?.profile;
  let base = DEFAULT_CONFIG;
  if (['performance', 'adaptive', 'accelerated'].includes(profile)) {
    base = mergeDeep(base, PERFORMANCE_PRESET);
  }
  if (profile === 'adaptive') base.frontierLogChars = DEFAULT_CONFIG.frontierLogChars;
  if (profile === 'accelerated') base = mergeDeep(base, ACCELERATED_PRESET);
  return mergeDeep(base, settings);
}

export function loadConfig(configPath) {
  return applyEnvAndPreset(resolveProfile(readConfigFile(configPath)));
}

export function resolveEffectiveConfig(overrides = {}, baseConfig = null) {
  const settings = mergeDeep(baseConfig ?? readConfigFile() ?? {}, overrides);
  return applyEnvAndPreset(resolveProfile(settings));
}

// Comparisons and replays use the project settings without live test-mode overrides.
export function resolveLabConfig(overrides = {}) {
  const settings = { ...readConfigFile(), testMode: DEFAULT_CONFIG.testMode };
  const config = resolveProfile(mergeDeep(settings, overrides));
  return config.testMode?.enabled && config.testMode?.preset === 'accelerated'
    ? mergeDeep(config, ACCELERATED_PRESET)
    : config;
}

function getEnvOverrideKey() {
  return `${process.env.LUCIDSIEVE_TEST_MODE || ''}|${process.env.LUCIDSIEVE_DRY_RUN || ''}|${process.env.LUCIDSIEVE_TRACE || ''}`;
}

export function createConfigLoader(configPath = process.env.LUCIDSIEVE_CONFIG_PATH || DEFAULT_CONFIG_PATH) {
  const resolvedPath = configPath ? path.resolve(configPath) : null;
  let lastCheckedAt = 0;
  let lastMtimeMs = -1;
  let lastEnvKey = '';
  let cachedConfig = null;

  return function getConfig({ force = false } = {}) {
    const now = Date.now();
    const envKey = getEnvOverrideKey();
    if (!force && cachedConfig && envKey === lastEnvKey && now - lastCheckedAt < 1000) {
      return cachedConfig;
    }
    lastCheckedAt = now;

    let mtimeMs = -1;
    try {
      if (resolvedPath && fs.existsSync(resolvedPath)) {
        mtimeMs = fs.statSync(resolvedPath).mtimeMs;
      }
    } catch {
      mtimeMs = -1;
    }

    if (force || !cachedConfig || mtimeMs !== lastMtimeMs || envKey !== lastEnvKey) {
      lastMtimeMs = mtimeMs;
      lastEnvKey = envKey;
      cachedConfig = loadConfig(resolvedPath);
    }
    return cachedConfig;
  };
}

export function getDataDir() {
  if (process.env.LUCIDSIEVE_DATA_DIR) {
    return path.resolve(process.env.LUCIDSIEVE_DATA_DIR);
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'LucidSieve');
  }
  const xdgState = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(xdgState, 'lucidsieve');
}

export function sanitizeSessionId(sessionId) {
  const raw = String(sessionId || 'default').trim();
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96);
  if (raw && (safe !== raw || safe.endsWith('.') || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(safe))) {
    return 'sid-' + createHash('sha256').update(raw).digest('hex');
  }
  return safe || 'default';
}

export function getSessionDir(sessionId, dataDir = getDataDir()) {
  return path.join(dataDir, 'sessions', sanitizeSessionId(sessionId));
}

export function getGlobalStatePath(dataDir = getDataDir()) {
  return path.join(dataDir, 'state.json');
}

const lastTouchByDir = new Map();
const TOUCH_THROTTLE_MS = 5000;

export function touchActiveSession(sessionId, meta = {}, dataDir = getDataDir()) {
  if (!sessionId) return;
  try {
    const resolvedDir = path.resolve(dataDir);
    const statePath = getGlobalStatePath(resolvedDir);
    const cleanId = sanitizeSessionId(sessionId);
    const now = Date.now();
    const last = lastTouchByDir.get(resolvedDir);
    if (last && last.sessionId === cleanId && now - last.at < TOUCH_THROTTLE_MS && fs.existsSync(statePath)) {
      return;
    }

    fs.mkdirSync(resolvedDir, { recursive: true });
    let state = { activeSessionId: null, recentSessions: [] };
    if (fs.existsSync(statePath)) {
      try {
        state = JSON.parse(fs.readFileSync(statePath, 'utf8')) || state;
      } catch {
        state = { activeSessionId: null, recentSessions: [] };
      }
    }
    state.activeSessionId = cleanId;
    const recent = Array.isArray(state.recentSessions) ? state.recentSessions : [];
    const filtered = recent.filter((item) => item && item.id !== cleanId);
    filtered.unshift({
      id: cleanId,
      rawId: String(sessionId),
      updatedAt: new Date(now).toISOString(),
      directory: meta.directory || undefined,
    });
    state.recentSessions = filtered.slice(0, 20);
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');

    if (lastTouchByDir.size >= 64) {
      const oldestKey = lastTouchByDir.keys().next().value;
      lastTouchByDir.delete(oldestKey);
    }
    lastTouchByDir.set(resolvedDir, { sessionId: cleanId, at: now });
  } catch {
    // Non-fatal: never interrupt the host session.
  }
}

export function resolveSessionId(explicitSessionId, dataDir = getDataDir()) {
  if (explicitSessionId && String(explicitSessionId).trim()) {
    return sanitizeSessionId(explicitSessionId);
  }
  try {
    const statePath = getGlobalStatePath(dataDir);
    if (fs.existsSync(statePath)) {
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const recent = Array.isArray(state?.recentSessions) ? state.recentSessions : [];
      const active = recent.find(e => e.id === state.activeSessionId);
      if (active && !active.directory) return sanitizeSessionId(active.id);
      const cwd = process.env.LUCIDSIEVE_PROJECT_ROOT || process.cwd();
      const local = recent.find(e => e.directory && path.relative(e.directory, cwd) === '');
      if (local) return sanitizeSessionId(local.id);
    }
  } catch {
    // Fallback below
  }
  return projectSessionId();
}

export function projectSessionId(directory) {
  return 'project-' + path.basename(projectMemoryDir(getDataDir(), directory));
}

export function matchesProtectedFile(filePath, patterns = DEFAULT_CONFIG.protectedFilePatterns) {
  if (!filePath || typeof filePath !== 'string') return false;
  const normalized = filePath.replace(/\\/g, '/');
  const base = path.posix.basename(normalized).toLowerCase();
  const fullLower = normalized.toLowerCase();
  for (const rawPattern of patterns || []) {
    const pattern = String(rawPattern).trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.startsWith('*')) {
      const suffix = pattern.slice(1);
      if (base.endsWith(suffix) || fullLower.endsWith(suffix)) return true;
    } else if (base === pattern || fullLower.endsWith('/' + pattern)) {
      return true;
    }
  }
  return false;
}

// Keep curated project facts outside the expiring session store.
export function projectMemoryDir(dataDir = getDataDir(), directory = process.cwd()) {
  const root = path.resolve(process.env.LUCIDSIEVE_PROJECT_ROOT || directory || process.cwd());
  return path.join(dataDir, 'projects', createHash('sha256').update(root).digest('hex'));
}
