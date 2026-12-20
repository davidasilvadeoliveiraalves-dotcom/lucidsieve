import { createHash } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { getDataDir, getSessionDir, sanitizeSessionId } from './config.mjs';
import { extractExitCode, firstFailureLine } from './noise-trimmer.mjs';
import { atomicWrite, withLock } from './session-storage.mjs';

const LEDGER_FILENAME = 'ledger.json';
const MAX_PINS = 40;
const MAX_COMMANDS = 10;
const MAX_ERRORS = 5;

function createEmptyLedger(sessionId) {
  return {
    version: 1,
    revision: 0,
    sessionId: sanitizeSessionId(sessionId),
    objective: '',
    capturedObjective: '',
    pins: [],
    filesTouched: {},
    verifiedCommands: [],
    activeErrors: [],
    stats: {
      totalTokensSaved: 0,
      prunePasses: 0,
      cacheEpochsAdvanced: 0,
      activePruneBoundary: 0,
      lastTransformedCount: 0,
      compactionsRecorded: 0,
      lastCompactionAt: 0,
      lastCompactionTurn: 0,
      lastEstimatedTokens: 0,
      lastContextLimit: null,
    },
    updatedAt: new Date().toISOString(),
  };
}

function getLedgerPath(sessionId, dataDir = getDataDir()) {
  return path.resolve(getSessionDir(sessionId, dataDir), LEDGER_FILENAME);
}

function readLedger(sessionId, dataDir) {
  const base = createEmptyLedger(sessionId);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(getLedgerPath(sessionId, dataDir), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return base;
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid LucidSieve ledger for session ' + base.sessionId);
  }
  const pins = Array.isArray(parsed.pins) ? parsed.pins : [];
  // In 5.0 a pin replaced the captured text. Never restore that pin as a user message.
  const wasPinned = pins.some(p => p.category === 'objective' && p.value === parsed.objective);
  return {
    ...base,
    ...parsed,
    capturedObjective: parsed.capturedObjective ?? (wasPinned ? '' : parsed.objective || ''),
    stats: { ...base.stats, ...parsed.stats },
    pins,
    filesTouched: parsed.filesTouched || {},
    verifiedCommands: Array.isArray(parsed.verifiedCommands) ? parsed.verifiedCommands : [],
    activeErrors: Array.isArray(parsed.activeErrors) ? parsed.activeErrors : [],
  };
}

export function loadLedger(sessionId, dataDir = getDataDir()) {
  try {
    return readLedger(sessionId, dataDir);
  } catch {
    // Read-only consumers can still render a block if the ledger needs repair.
    return createEmptyLedger(sessionId);
  }
}

function updateLedger(sessionId, dataDir, mutate) {
  const dir = getSessionDir(sessionId, dataDir);
  return withLock(dir, () => {
    const ledger = readLedger(sessionId, dataDir);
    if (mutate(ledger) === false) return ledger;
    ledger.revision++;
    ledger.updatedAt = new Date().toISOString();
    fs.mkdirSync(dir, { recursive: true });
    atomicWrite(getLedgerPath(sessionId, dataDir), JSON.stringify(ledger, null, 2));
    return ledger;
  });
}

export function saveLedger(sessionId, ledger, dataDir = getDataDir()) {
  const saved = updateLedger(sessionId, dataDir, current => {
    if (current.revision !== (ledger.revision ?? 0)) {
      throw new Error('Stale ledger. Reload the session before saving.');
    }
    Object.assign(current, ledger);
  });
  return Object.assign(ledger, saved);
}

function refreshObjective(ledger) {
  ledger.objective = ledger.pins.findLast(p => p.category === 'objective')?.value ?? ledger.capturedObjective;
}

export function pinAnchor(sessionId, { category = 'decision', key, value }, dataDir = getDataDir()) {
  const cleanCat = String(category || 'decision').trim().toLowerCase().slice(0, 32);
  const cleanKey = String(key || '').trim().slice(0, 80);
  const cleanVal = String(value || '').trim().slice(0, 600);
  if (!cleanKey || !cleanVal) {
    return { ok: false, error: 'Both "key" and "value" are required to pin an anchor.' };
  }

  const entry = { category: cleanCat, key: cleanKey, value: cleanVal, updatedAt: new Date().toISOString() };
  const ledger = updateLedger(sessionId, dataDir, current => {
    const idx = current.pins.findIndex(
      p => p.category === cleanCat && p.key.toLowerCase() === cleanKey.toLowerCase(),
    );
    if (idx >= 0) current.pins.splice(idx, 1);
    current.pins.push(entry);
    if (current.pins.length > MAX_PINS) current.pins.splice(0, current.pins.length - MAX_PINS);
    refreshObjective(current);
  });
  return { ok: true, pin: entry, totalPins: ledger.pins.length };
}

export function unpinAnchor(sessionId, { category, key }, dataDir = getDataDir()) {
  const cleanKey = String(key || '').trim().toLowerCase();
  const cleanCat = category ? String(category).trim().toLowerCase() : null;
  if (!cleanKey) {
    return { ok: false, error: '"key" is required to unpin an anchor.' };
  }

  let removed = 0;
  const ledger = updateLedger(sessionId, dataDir, current => {
    const before = current.pins.length;
    current.pins = current.pins.filter(p =>
      p.key.toLowerCase() !== cleanKey || (cleanCat && p.category !== cleanCat));
    removed = before - current.pins.length;
    if (!removed) return false;
    refreshObjective(current);
  });
  return { ok: true, removed, totalPins: ledger.pins.length };
}

export function extractAllTargetPathsFromArgs(args) {
  if (!args || typeof args !== 'object') return [];
  const paths = [];
  const seen = new Set();
  const addPath = (raw) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    paths.push(trimmed);
  };

  const candidates = [
    args.filePath,
    args.file_path,
    args.path,
    args.Path,
    args.targetPath,
    args.filename,
    args.file,
  ];
  for (const c of candidates) {
    addPath(c);
  }
  if (typeof args.patchText === 'string') {
    for (const m of args.patchText.matchAll(/\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)/g)) {
      if (m[1]) addPath(m[1]);
    }
  }
  return paths;
}

export function extractTargetPathFromArgs(args) {
  return extractAllTargetPathsFromArgs(args)[0] || '';
}

export function extractCommandFromArgs(args) {
  if (!args || typeof args !== 'object') return '';
  const candidates = [args.command, args.cmd, args.CommandLine];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

export function commandKey(args, defaultCwd = '') {
  const command = extractCommandFromArgs(args);
  if (!command) return null;
  const cwd = args.cwd ?? args.workdir ?? args.workDir ?? args.working_directory ?? args.workingDirectory ?? defaultCwd;
  // Keep the full command out of the persisted error record, including long arguments.
  return createHash('sha256').update(JSON.stringify([cwd, command])).digest('hex');
}

export function recordToolObservation(sessionId, observation, dataDir = getDataDir()) {
  const { tool, args, output, isError = false, refId = null, cwd } = observation || {};
  const lowerTool = String(tool || '').toLowerCase();
  if (!lowerTool) return null;
  const writes = ['write', 'edit', 'apply_patch', 'patch', 'write_file', 'edit_file'].includes(lowerTool);
  const filePaths = writes ? extractAllTargetPathsFromArgs(args) : [];
  const shell = ['bash', 'shell', 'run_command'].includes(lowerTool);
  const exitCode = extractExitCode(observation);
  if (!shell && !isError && !exitCode && !filePaths.length) return loadLedger(sessionId, dataDir);

  const cmd = shell ? extractCommandFromArgs(args) : '';
  const check = cmd ? commandKey(args, cwd) : undefined;
  const outStr = typeof output === 'string' ? output : JSON.stringify(output ?? '');
  const errorLine = shell && exitCode !== 0 ? firstFailureLine(outStr) : undefined;
  const failed = isError || (exitCode != null ? exitCode !== 0 : Boolean(errorLine));
  const firstLine = cmd ? outStr.split(/\r?\n/).find(line => line.trim()) : '';
  if (!cmd && !filePaths.length && !failed) return loadLedger(sessionId, dataDir);

  return updateLedger(sessionId, dataDir, ledger => {
    const now = new Date().toISOString();
    for (const filePath of filePaths) {
      const prev = ledger.filesTouched[filePath];
      ledger.filesTouched[filePath] = {
        action: lowerTool,
        count: (prev?.count || 0) + 1,
        lastAt: now,
      };
    }

    if (cmd) {
      ledger.verifiedCommands.push({
        command: cmd.slice(0, 140),
        ok: !failed,
        summary: firstLine?.trim().slice(0, 140) || '',
        refId: refId || undefined,
        at: now,
      });
      ledger.verifiedCommands = ledger.verifiedCommands.slice(-MAX_COMMANDS);
    }

    if (failed) {
      ledger.activeErrors.push({
        source: cmd ? cmd.slice(0, 80) : lowerTool,
        check,
        message: (errorLine || outStr).trim().slice(0, 200),
        refId: refId || undefined,
        at: now,
      });
      ledger.activeErrors = ledger.activeErrors.slice(-MAX_ERRORS);
    } else if (check) {
      ledger.activeErrors = ledger.activeErrors.filter(error => error.check !== check);
    }
  });
}

export function captureObjectiveFromMessages(sessionId, messages, dataDir = getDataDir()) {
  if (!Array.isArray(messages) || messages.length === 0) return;
  if (loadLedger(sessionId, dataDir).capturedObjective) return;

  for (const msg of messages) {
    const role = msg?.info?.role || msg?.role;
    if (role !== 'user') continue;
    const parts = Array.isArray(msg.parts)
      ? msg.parts
      : Array.isArray(msg.content)
        ? msg.content
        : typeof msg.content === 'string'
          ? [{ type: 'text', text: msg.content }]
          : [];

    for (const part of parts) {
      if (part?.type !== 'text' || typeof part.text !== 'string') continue;
      const text = part.text.trim();
      if (!text) continue;
      // Ignore injected bootstrap blocks (e.g. superpowers)
      if (text.startsWith('<EXTREMELY_IMPORTANT>') || text.startsWith('<lucidsieve-')) continue;
      updateLedger(sessionId, dataDir, ledger => {
        if (ledger.capturedObjective) return false;
        ledger.capturedObjective = text.slice(0, 600);
        refreshObjective(ledger);
      });
      return;
    }
  }
}

export function updateLedgerStats(sessionId, patch, dataDir = getDataDir()) {
  return updateLedger(sessionId, dataDir, ledger => {
    const changes = typeof patch === 'function' ? patch(ledger.stats) : patch;
    if (Object.keys(changes).every(key => ledger.stats[key] === changes[key])) return false;
    Object.assign(ledger.stats, changes);
  });
}
