import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDataDir, getSessionDir, sanitizeSessionId } from './config.mjs';

const LEDGER_FILENAME = 'ledger.json';
const MAX_PINS = 40;
const MAX_COMMANDS = 10;
const MAX_ERRORS = 5;
const LEDGER_CACHE_MAX = 64;
const ledgerCache = new Map();

function cloneFilesTouched(obj) {
  const out = {};
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      out[k] = v && typeof v === 'object' ? { ...v } : v;
    }
  }
  return out;
}

function cloneLedger(ledger) {
  return {
    ...ledger,
    stats: { ...(ledger.stats || {}) },
    pins: Array.isArray(ledger.pins) ? ledger.pins.map((p) => ({ ...p })) : [],
    filesTouched: cloneFilesTouched(ledger.filesTouched),
    verifiedCommands: Array.isArray(ledger.verifiedCommands) ? ledger.verifiedCommands.map((c) => ({ ...c })) : [],
    activeErrors: Array.isArray(ledger.activeErrors) ? ledger.activeErrors.map((e) => ({ ...e })) : [],
  };
}

function setCachedLedger(filePath, mtimeMs, size, ledger) {
  if (ledgerCache.size >= LEDGER_CACHE_MAX) {
    const oldest = ledgerCache.keys().next().value;
    ledgerCache.delete(oldest);
  }
  ledgerCache.set(filePath, { mtimeMs, size, ledger: cloneLedger(ledger) });
}

function createEmptyLedger(sessionId) {
  return {
    version: 1,
    sessionId: sanitizeSessionId(sessionId),
    objective: '',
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
      lastContextLimit: 200000,
    },
    updatedAt: new Date().toISOString(),
  };
}

function getLedgerPath(sessionId, dataDir = getDataDir()) {
  return path.resolve(getSessionDir(sessionId, dataDir), LEDGER_FILENAME);
}

export function loadLedger(sessionId, dataDir = getDataDir()) {
  const cleanId = sanitizeSessionId(sessionId);
  const filePath = getLedgerPath(cleanId, dataDir);
  try {
    const stat = fs.statSync(filePath);
    const cached = ledgerCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cloneLedger(cached.ledger);
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      const base = createEmptyLedger(cleanId);
      const normalized = {
        ...base,
        ...parsed,
        stats: { ...base.stats, ...(parsed.stats || {}) },
        pins: Array.isArray(parsed.pins) ? parsed.pins : [],
        filesTouched: parsed.filesTouched && typeof parsed.filesTouched === 'object' ? parsed.filesTouched : {},
        verifiedCommands: Array.isArray(parsed.verifiedCommands) ? parsed.verifiedCommands : [],
        activeErrors: Array.isArray(parsed.activeErrors) ? parsed.activeErrors : [],
      };
      setCachedLedger(filePath, stat.mtimeMs, stat.size, normalized);
      return cloneLedger(normalized);
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      ledgerCache.delete(filePath);
    }
    // Fall back to fresh ledger
  }
  return createEmptyLedger(cleanId);
}

export function saveLedger(sessionId, ledger, dataDir = getDataDir()) {
  const cleanId = sanitizeSessionId(sessionId);
  const filePath = getLedgerPath(cleanId, dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  ledger.updatedAt = new Date().toISOString();
  const payload = JSON.stringify(ledger, null, 2);
  const rand = crypto.randomBytes(3).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  fs.writeFileSync(tmpPath, payload, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.writeFileSync(filePath, payload, 'utf8');
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  }
  try {
    const stat = fs.statSync(filePath);
    setCachedLedger(filePath, stat.mtimeMs, stat.size, ledger);
  } catch {
    ledgerCache.delete(filePath);
  }
  return ledger;
}

export function pinAnchor(sessionId, { category = 'decision', key, value }, dataDir = getDataDir()) {
  const cleanCat = String(category || 'decision').trim().toLowerCase().slice(0, 32);
  const cleanKey = String(key || '').trim().slice(0, 80);
  const cleanVal = String(value || '').trim().slice(0, 600);
  if (!cleanKey || !cleanVal) {
    return { ok: false, error: 'Both "key" and "value" are required to pin an anchor.' };
  }

  const ledger = loadLedger(sessionId, dataDir);
  if (cleanCat === 'objective') {
    ledger.objective = cleanVal;
  }

  const idx = ledger.pins.findIndex(
    (p) => p.category === cleanCat && p.key.toLowerCase() === cleanKey.toLowerCase(),
  );
  const entry = {
    category: cleanCat,
    key: cleanKey,
    value: cleanVal,
    updatedAt: new Date().toISOString(),
  };

  if (idx >= 0) {
    ledger.pins[idx] = entry;
  } else {
    ledger.pins.push(entry);
    if (ledger.pins.length > MAX_PINS) {
      ledger.pins.splice(0, ledger.pins.length - MAX_PINS);
    }
  }

  saveLedger(sessionId, ledger, dataDir);
  return { ok: true, pin: entry, totalPins: ledger.pins.length };
}

export function unpinAnchor(sessionId, { category, key }, dataDir = getDataDir()) {
  const cleanKey = String(key || '').trim().toLowerCase();
  const cleanCat = category ? String(category).trim().toLowerCase() : null;
  if (!cleanKey) {
    return { ok: false, error: '"key" is required to unpin an anchor.' };
  }

  const ledger = loadLedger(sessionId, dataDir);
  const before = ledger.pins.length;
  ledger.pins = ledger.pins.filter((p) => {
    const keyMatch = p.key.toLowerCase() === cleanKey;
    const catMatch = cleanCat ? p.category === cleanCat : true;
    return !(keyMatch && catMatch);
  });
  const removed = before - ledger.pins.length;
  saveLedger(sessionId, ledger, dataDir);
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

function looksLikeFailure(outputText, isError) {
  if (isError) return true;
  if (typeof outputText !== 'string') return false;
  return /(exit code [1-9]|command exited with code [1-9]|FAIL\b|AssertionError|TypeError:|SyntaxError:|ReferenceError:|ERR!|error TS\d{4})/i.test(
    outputText,
  );
}

export function recordToolObservation(sessionId, observation, dataDir = getDataDir()) {
  const { tool, args, output, isError = false, refId = null } = observation || {};
  const lowerTool = String(tool || '').toLowerCase();
  if (!lowerTool) return null;

  const ledger = loadLedger(sessionId, dataDir);
  let dirty = false;
  const now = new Date().toISOString();

  // 1. Track mutated files automatically (including all files in multi-file patches)
  if (['write', 'edit', 'apply_patch', 'patch', 'write_file', 'edit_file'].includes(lowerTool)) {
    const filePaths = extractAllTargetPathsFromArgs(args);
    for (const filePath of filePaths) {
      const prev = ledger.filesTouched[filePath];
      ledger.filesTouched[filePath] = {
        action: lowerTool,
        count: (prev?.count || 0) + 1,
        lastAt: now,
      };
      dirty = true;
    }
  }

  // 2. Track shell/bash commands and active errors
  if (['bash', 'shell', 'run_command'].includes(lowerTool)) {
    const cmd = extractCommandFromArgs(args);
    const outStr = typeof output === 'string' ? output : JSON.stringify(output ?? '');
    const failed = looksLikeFailure(outStr, isError);
    if (cmd) {
      const firstLine = outStr.split(/\r?\n/).find((l) => l.trim()) || '';
      ledger.verifiedCommands.push({
        command: cmd.slice(0, 140),
        ok: !failed,
        summary: firstLine.trim().slice(0, 140),
        refId: refId || undefined,
        at: now,
      });
      if (ledger.verifiedCommands.length > MAX_COMMANDS) {
        ledger.verifiedCommands.splice(0, ledger.verifiedCommands.length - MAX_COMMANDS);
      }
      dirty = true;
    }

    if (failed) {
      const errLine =
        outStr
          .split(/\r?\n/)
          .find((l) => /(error|fail|exception|traceback|ts\d{4}|exit code)/i.test(l)) ||
        outStr.slice(0, 180);
      ledger.activeErrors.push({
        source: cmd ? cmd.slice(0, 80) : lowerTool,
        message: errLine.trim().slice(0, 200),
        refId: refId || undefined,
        at: now,
      });
      if (ledger.activeErrors.length > MAX_ERRORS) {
        ledger.activeErrors.splice(0, ledger.activeErrors.length - MAX_ERRORS);
      }
      dirty = true;
    } else if (ledger.activeErrors.length > 0 && cmd) {
      // A passing test/build/check command clears older active errors from matching tooling
      if (/(test|build|check|lint|tsc|vitest|jest|pytest|cargo|go test|bun test)/i.test(cmd)) {
        ledger.activeErrors = [];
        dirty = true;
      }
    }
  } else if (isError) {
    const outStr = typeof output === 'string' ? output : JSON.stringify(output ?? '');
    ledger.activeErrors.push({
      source: lowerTool,
      message: outStr.trim().slice(0, 200),
      refId: refId || undefined,
      at: now,
    });
    if (ledger.activeErrors.length > MAX_ERRORS) {
      ledger.activeErrors.splice(0, ledger.activeErrors.length - MAX_ERRORS);
    }
    dirty = true;
  }

  if (dirty) saveLedger(sessionId, ledger, dataDir);
  return ledger;
}

export function captureObjectiveFromMessages(sessionId, messages, dataDir = getDataDir()) {
  if (!Array.isArray(messages) || messages.length === 0) return;
  const ledger = loadLedger(sessionId, dataDir);
  if (ledger.objective && ledger.objective.trim().length > 0) return;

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
      ledger.objective = text.slice(0, 600);
      saveLedger(sessionId, ledger, dataDir);
      return;
    }
  }
}

export function updateLedgerStats(sessionId, patch, dataDir = getDataDir()) {
  const ledger = loadLedger(sessionId, dataDir);
  ledger.stats = { ...ledger.stats, ...patch };
  return saveLedger(sessionId, ledger, dataDir);
}
