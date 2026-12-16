import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDataDir, getSessionDir, sanitizeSessionId } from './config.mjs';

const INDEX_FILENAME = 'vault-index.json';
const INDEX_CACHE_MAX = 64;
const indexCache = new Map();

function cloneIndex(index) {
  return {
    ...index,
    entries: Array.isArray(index.entries) ? index.entries.map((e) => ({ ...e })) : [],
  };
}

function setCachedIndex(filePath, mtimeMs, size, data, dirty = false) {
  if (indexCache.size >= INDEX_CACHE_MAX && !indexCache.has(filePath)) {
    const oldestKey = indexCache.keys().next().value;
    const oldestVal = indexCache.get(oldestKey);
    if (oldestVal && oldestVal.dirty) {
      try {
        writeJsonSafe(oldestKey, oldestVal.data);
      } catch {
        /* ignore */
      }
    }
    indexCache.delete(oldestKey);
  }
  indexCache.set(filePath, { mtimeMs, size, dirty, data: cloneIndex(data) });
}

function readJsonSafe(filePath, fallback) {
  const cached = indexCache.get(filePath);
  if (cached && cached.dirty) {
    return cloneIndex(cached.data);
  }
  try {
    const stat = fs.statSync(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cloneIndex(cached.data);
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
      setCachedIndex(filePath, stat.mtimeMs, stat.size, parsed, false);
      return cloneIndex(parsed);
    }
    return parsed;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      indexCache.delete(filePath);
    }
    return fallback;
  }
}

function writeJsonSafe(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = JSON.stringify(data, null, 2);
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
    if (data && typeof data === 'object' && Array.isArray(data.entries)) {
      setCachedIndex(filePath, stat.mtimeMs, stat.size, data);
    }
  } catch {
    indexCache.delete(filePath);
  }
}

function getVaultDir(sessionId, dataDir = getDataDir()) {
  return path.join(getSessionDir(sessionId, dataDir), 'vault');
}

function getIndexPath(sessionId, dataDir = getDataDir()) {
  return path.resolve(getSessionDir(sessionId, dataDir), INDEX_FILENAME);
}

export function buildSafeRegex(queryStr) {
  const raw = String(queryStr || '');
  const escaped = () => new RegExp(raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  if (!raw || raw.length > 200) return escaped();
  // Guard against nested quantifiers / catastrophic backtracking (ReDoS)
  if (/(\([^)]*[+*][^)]*\)[+*?{])|([+*?]{2,})/.test(raw)) {
    return escaped();
  }
  try {
    return new RegExp(raw, 'i');
  } catch {
    return escaped();
  }
}

function loadIndex(sessionId, dataDir = getDataDir()) {
  const indexPath = getIndexPath(sessionId, dataDir);
  const raw = readJsonSafe(indexPath, null);
  if (raw && typeof raw === 'object' && Array.isArray(raw.entries)) {
    return raw;
  }
  return {
    version: 1,
    sessionId: sanitizeSessionId(sessionId),
    nextSeq: 1,
    entries: [],
  };
}

function formatRefId(seq) {
  return `v${String(seq).padStart(3, '0')}`;
}

export function normalizeRefId(refId) {
  const raw = String(refId || '').trim().replace(/^#/, '').toLowerCase();
  return raw;
}

export function storeInVault(sessionId, payload, dataDir = getDataDir(), options = {}) {
  const cleanSession = sanitizeSessionId(sessionId);
  const deferIndexWrite = Boolean(options?.deferIndexWrite);
  const indexPath = getIndexPath(cleanSession, dataDir);
  const content = typeof payload?.content === 'string'
    ? payload.content
    : JSON.stringify(payload?.content ?? '', null, 2);

  const hash = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
  const index = loadIndex(cleanSession, dataDir);
  const existing = index.entries.find((e) => e.hash === hash);
  if (existing) {
    existing.hits = (existing.hits || 1) + 1;
    existing.lastSeenAt = new Date().toISOString();
    if (deferIndexWrite) {
      const prev = indexCache.get(indexPath);
      setCachedIndex(indexPath, prev?.mtimeMs ?? 0, prev?.size ?? 0, index, true);
    } else {
      writeJsonSafe(indexPath, index);
    }
    return existing;
  }

  const refId = formatRefId(index.nextSeq++);
  const vaultDir = getVaultDir(cleanSession, dataDir);
  fs.mkdirSync(vaultDir, { recursive: true });

  const filePath = path.join(vaultDir, `${refId}.txt`);
  fs.writeFileSync(filePath, content, 'utf8');

  const lines = content ? content.split(/\r?\n/).length : 0;
  const entry = {
    refId,
    tool: String(payload?.tool || 'unknown'),
    target: String(payload?.target || '').slice(0, 200),
    summary: String(payload?.summary || '').slice(0, 260),
    lines,
    chars: content.length,
    hash,
    hits: 1,
    createdAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  };

  index.entries.push(entry);
  if (deferIndexWrite) {
    const prev = indexCache.get(indexPath);
    setCachedIndex(indexPath, prev?.mtimeMs ?? 0, prev?.size ?? 0, index, true);
  } else {
    writeJsonSafe(indexPath, index);
  }
  return entry;
}

export function flushVaultIndex(sessionId, dataDir = getDataDir()) {
  const cleanSession = sanitizeSessionId(sessionId);
  const indexPath = getIndexPath(cleanSession, dataDir);
  const cached = indexCache.get(indexPath);
  if (cached && cached.dirty) {
    writeJsonSafe(indexPath, cached.data);
  }
}

export function listVaultIndex(sessionId, dataDir = getDataDir()) {
  const index = loadIndex(sessionId, dataDir);
  return index.entries;
}

function findEntryAcrossSessions(sessionId, refId, dataDir = getDataDir()) {
  const cleanRef = normalizeRefId(refId);
  const primarySession = sanitizeSessionId(sessionId);
  const primaryIndex = loadIndex(primarySession, dataDir);
  const direct = primaryIndex.entries.find((e) => e.refId.toLowerCase() === cleanRef);
  if (direct) {
    return { sessionId: primarySession, entry: direct };
  }

  // Fallback: check other recent sessions in case session_id was omitted or rotated.
  const sessionsRoot = path.join(dataDir, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return null;
  const dirs = fs.readdirSync(sessionsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== primarySession)
    .map((d) => ({ name: d.name, mtime: fs.statSync(path.join(sessionsRoot, d.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 10);

  for (const dir of dirs) {
    const idx = loadIndex(dir.name, dataDir);
    const hit = idx.entries.find((e) => e.refId.toLowerCase() === cleanRef);
    if (hit) return { sessionId: dir.name, entry: hit };
  }
  return null;
}

export function recallFromVault(sessionId, refId, options = {}, dataDir = getDataDir()) {
  const found = findEntryAcrossSessions(sessionId, refId, dataDir);
  if (!found) {
    return {
      ok: false,
      error: `Vault reference "${refId}" not found in session "${sanitizeSessionId(sessionId)}" or recent sessions.`,
    };
  }

  const filePath = path.join(getVaultDir(found.sessionId, dataDir), `${found.entry.refId}.txt`);
  if (!fs.existsSync(filePath)) {
    return {
      ok: false,
      error: `Vault file for "${found.entry.refId}" is missing on disk.`,
    };
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const allLines = raw.split(/\r?\n/);
  const totalLines = allLines.length;
  const maxLines = Math.min(Math.max(Number(options.maxLines) || 120, 1), 400);
  const rawMaxChars = Number(options.maxChars);
  const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars > 0
    ? Math.min(Math.max(rawMaxChars, 500), 48000)
    : 16000;

  if (options.query && String(options.query).trim()) {
    const queryStr = String(options.query).trim();
    const regex = buildSafeRegex(queryStr);
    const matches = [];
    const matchedLineIndices = new Set();
    for (let i = 0; i < totalLines; i++) {
      if (regex.test(allLines[i])) {
        const from = Math.max(0, i - 2);
        const to = Math.min(totalLines - 1, i + 2);
        for (let j = from; j <= to; j++) matchedLineIndices.add(j);
        if (matchedLineIndices.size >= maxLines) break;
      }
    }
    const sorted = [...matchedLineIndices].sort((a, b) => a - b);
    let prev = -2;
    let charCount = 0;
    let charTruncated = false;
    let shownLines = 0;
    for (const idx of sorted) {
      const separator = prev >= 0 && idx > prev + 1 ? '---' : null;
      let lineText = `${idx + 1}: ${allLines[idx]}`;
      const addedLen = lineText.length + (separator ? separator.length + 1 : 0) + (matches.length > 0 ? 1 : 0);
      if (matches.length > 0 && charCount + addedLen > maxChars) {
        charTruncated = true;
        break;
      }
      if (matches.length === 0 && lineText.length > maxChars) {
        lineText = `${lineText.slice(0, maxChars)}... [clipped to ${maxChars} chars]`;
        charTruncated = true;
      }
      if (separator) {
        matches.push(separator);
        charCount += separator.length + 1;
      }
      matches.push(lineText);
      charCount += lineText.length + (matches.length > 1 ? 1 : 0);
      shownLines++;
      prev = idx;
    }
    return {
      ok: true,
      sessionId: found.sessionId,
      entry: found.entry,
      totalLines,
      mode: 'query',
      query: queryStr,
      matchCount: shownLines,
      truncated: charTruncated || sorted.length > shownLines,
      content: matches.length > 0 ? matches.join('\n') : '(no lines matched query)',
    };
  }

  const startLine = Math.max(1, Number(options.startLine) || 1);
  const requestedEnd = options.endLine ? Number(options.endLine) : startLine + maxLines - 1;
  const targetEnd = Math.min(totalLines, Math.max(startLine, Math.min(requestedEnd, startLine + maxLines - 1)));
  const slice = [];
  let charCount = 0;
  let charTruncated = false;
  let actualEnd = startLine - 1;
  for (let i = startLine - 1; i < targetEnd; i++) {
    let lineText = `${i + 1}: ${allLines[i]}`;
    const addedLen = lineText.length + (slice.length > 0 ? 1 : 0);
    if (slice.length > 0 && charCount + addedLen > maxChars) {
      charTruncated = true;
      break;
    }
    if (slice.length === 0 && lineText.length > maxChars) {
      lineText = `${lineText.slice(0, maxChars)}... [clipped to ${maxChars} chars]`;
      charTruncated = true;
    }
    slice.push(lineText);
    charCount += addedLen;
    actualEnd = i + 1;
  }

  return {
    ok: true,
    sessionId: found.sessionId,
    entry: found.entry,
    totalLines,
    mode: 'range',
    startLine,
    endLine: Math.max(startLine, actualEnd),
    truncated: charTruncated || actualEnd < totalLines,
    content: slice.join('\n'),
  };
}

function scanSessionVault(sessionId, regex, limit, dataDir) {
  const cleanSession = sanitizeSessionId(sessionId);
  const index = loadIndex(cleanSession, dataDir);
  const vaultDir = getVaultDir(cleanSession, dataDir);
  const results = [];

  for (let eIdx = index.entries.length - 1; eIdx >= 0 && results.length < limit; eIdx--) {
    const entry = index.entries[eIdx];
    const filePath = path.join(vaultDir, `${entry.refId}.txt`);
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i])) {
        hits.push({ line: i + 1, text: lines[i].slice(0, 220) });
        if (hits.length >= 4) break;
      }
    }
    if (hits.length > 0) {
      results.push({
        refId: entry.refId,
        sessionId: cleanSession,
        tool: entry.tool,
        target: entry.target,
        lines: entry.lines,
        hits,
      });
    }
  }
  return { results, searchedRefs: index.entries.length };
}

export function searchVault(sessionId, query, options = {}, dataDir = getDataDir()) {
  const queryStr = String(query || '').trim();
  if (!queryStr) {
    return { ok: false, error: 'Search query must not be empty.', results: [] };
  }

  const regex = buildSafeRegex(queryStr);
  const cleanSession = sanitizeSessionId(sessionId);
  const limit = Math.min(Math.max(Number(options.limit) || 10, 1), 30);

  const primary = scanSessionVault(cleanSession, regex, limit, dataDir);
  let results = primary.results;
  let searchedRefs = primary.searchedRefs;

  if (results.length === 0 && options.crossSession !== false) {
    const sessionsRoot = path.join(dataDir, 'sessions');
    if (fs.existsSync(sessionsRoot)) {
      const dirs = fs.readdirSync(sessionsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name !== cleanSession)
        .map((d) => ({ name: d.name, mtime: fs.statSync(path.join(sessionsRoot, d.name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 5);

      for (const dir of dirs) {
        if (results.length >= limit) break;
        const extra = scanSessionVault(dir.name, regex, limit - results.length, dataDir);
        searchedRefs += extra.searchedRefs;
        results = results.concat(extra.results);
      }
    }
  }

  return {
    ok: true,
    sessionId: cleanSession,
    query: queryStr,
    searchedRefs,
    results,
  };
}

export function pruneExpiredVaultSessions(retentionDays = 14, dataDir = getDataDir()) {
  const sessionsRoot = path.join(dataDir, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return { removed: 0 };
  const cutoffMs = Date.now() - Math.max(1, retentionDays) * 24 * 60 * 60 * 1000;
  let removed = 0;
  try {
    for (const dirent of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const fullPath = path.join(sessionsRoot, dirent.name);
      const stat = fs.statSync(fullPath);
      if (stat.mtimeMs < cutoffMs) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        removed++;
      }
    }
  } catch {
    // Best-effort cleanup only.
  }
  return { removed };
}
