import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDataDir, getSessionDir, sanitizeSessionId } from './config.mjs';
import { buildVaultStub, extractSignalSummary } from './noise-trimmer.mjs';

const INDEX_FILENAME = 'vault-index.json';
const waitCell = new Int32Array(new SharedArrayBuffer(4));
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function lockPath(dir) {
  return path.join(path.dirname(path.dirname(dir)), 'vault-locks', path.basename(dir));
}

// mkdir is exclusive across processes. Never steal a lock from a slow writer.
function withLock(dir, run, timeout = 2000) {
  const lock = lockPath(dir);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = performance.now() + timeout;
  while (true) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      // Windows may report access denied while the previous directory is
      // delete-pending. A retry must still acquire the lock exclusively.
      const pending = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code);
      if ((!pending && err.code !== 'EEXIST') || performance.now() >= deadline) throw err;
      Atomics.wait(waitCell, 0, 0, 5);
    }
  }
  try { return run(); }
  finally { fs.rmdirSync(lock); }
}

function atomicWrite(file, bytes) {
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function validFile(file, hash) {
  try { return digest(fs.readFileSync(file)) === hash; }
  catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

// Optional 16 KiB byte blocks. Concatenate before UTF-8 decoding so a block
// boundary inside a multibyte character is lossless. Blocks never span sessions.
function storeBlocks(dir, content) {
  const bytes = Buffer.from(content);
  const root = path.join(dir, 'blocks');
  fs.mkdirSync(root, { recursive: true });
  const blocks = [];
  for (let i = 0; i < bytes.length; i += 16384) {
    const part = bytes.subarray(i, i + 16384);
    const hash = digest(part);
    const file = path.join(root, hash);
    if (!validFile(file, hash)) atomicWrite(file, part);
    blocks.push(hash);
  }
  return blocks;
}

function readEntry(dir, entry) {
  try {
    const bytes = entry.blocks
      ? Buffer.concat(entry.blocks.map(id => fs.readFileSync(path.join(dir, 'blocks', id))))
      : fs.readFileSync(path.join(dir, entry.refId + '.txt'));
    return digest(bytes) === entry.hash ? bytes : null;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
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

function loadIndex(sessionId, dataDir = getDataDir(), indexPath = getIndexPath(sessionId, dataDir)) {
  try {
    const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    if (raw?.sessionId !== sanitizeSessionId(sessionId)
        || !Number.isSafeInteger(raw?.nextSeq) || raw.nextSeq < 1 || !Array.isArray(raw.entries)
        || raw.entries.some(e => !/^v\d+$/.test(e?.refId) || !/^[a-f0-9]{64}$/.test(e.hash)
          || (e.blocks != null && (!Array.isArray(e.blocks) || e.blocks.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)))))
        || new Set(raw.entries.map(e => e.refId)).size !== raw.entries.length) {
      throw new Error('Invalid Vault index: ' + indexPath);
    }
    return raw;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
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

export function storeInVault(sessionId, payload, dataDir = getDataDir()) {
  const dir = getSessionDir(sessionId, dataDir);
  return withLock(dir, () => commitEntry(sessionId, payload, dataDir));
}

export function archiveToolOutput(sessionId, { tool, target, content, summary, isError }, dataDir) {
  const entry = storeInVault(sessionId, {
    tool,
    target,
    summary: summary || extractSignalSummary(tool, content, target),
    content,
  }, dataDir);
  return buildVaultStub({ refId: entry.refId, tool, target, content, isError });
}

function commitEntry(cleanSession, payload, dataDir) {
  const indexPath = getIndexPath(cleanSession, dataDir);
  const vaultDir = getVaultDir(cleanSession, dataDir);
  fs.mkdirSync(vaultDir, { recursive: true });
  const content = typeof payload?.content === 'string'
    ? payload.content
    : JSON.stringify(payload?.content ?? '', null, 2);

  // The pending snapshot is published only after all payloads are complete.
  // If publication failed, finish it before allocating another reference.
  const pending = indexPath + '.pending';
  if (fs.existsSync(pending)) {
    const next = loadIndex(cleanSession, dataDir, pending);
    const current = loadIndex(cleanSession, dataDir);
    if (next.sessionId !== sanitizeSessionId(cleanSession) || next.nextSeq < current.nextSeq ||
        current.entries.some((e, i) => e.hash !== next.entries[i]?.hash || e.refId !== next.entries[i]?.refId) ||
        next.entries.slice(current.entries.length).some(e => !readEntry(vaultDir, e))) {
      throw new Error('Cannot safely replay pending Vault snapshot');
    }
    fs.renameSync(pending, indexPath);
  }
  function publish(index) {
    atomicWrite(pending, JSON.stringify(index));
    fs.renameSync(pending, indexPath);
  }
  const hash = digest(content);
  const index = loadIndex(cleanSession, dataDir);
  const existing = index.entries.find(e => e.hash === hash);
  if (existing) {
    const file = path.join(vaultDir, existing.refId + '.txt');
    if (existing.blocks) existing.blocks = storeBlocks(vaultDir, content);
    else if (!validFile(file, hash)) atomicWrite(file, content);
    existing.hits = (existing.hits || 1) + 1;
    existing.lastSeenAt = new Date().toISOString();
    publish(index);
    return existing;
  }

  // Never overwrite an orphan left by an interrupted commit.
  const blocks = process.env.LUCIDSIEVE_BLOCKS === '1' && Buffer.byteLength(content) >= 32768
    ? storeBlocks(vaultDir, content) : undefined;
  let refId;
  for (;;) {
    if (!Number.isSafeInteger(index.nextSeq)) throw new Error('Vault sequence exhausted');
    refId = formatRefId(index.nextSeq++);
    if (index.entries.some(e => e.refId === refId)) continue;
    if (blocks) {
      if (fs.existsSync(path.join(vaultDir, refId + '.txt'))) continue;
      break;
    }
    try {
      fs.writeFileSync(path.join(vaultDir, refId + '.txt'), content,
        { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }

  const lines = content ? content.split(/\r?\n/).length : 0;
  const entry = {
    refId,
    tool: String(payload?.tool || 'unknown'),
    target: String(payload?.target || '').slice(0, 200),
    summary: String(payload?.summary || '').slice(0, 260),
    lines,
    chars: content.length,
    hash,
    blocks,
    hits: 1,
    createdAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  };

  index.entries.push(entry);
  publish(index);
  return entry;
}

// Compatibility for callers using the old deferred-write API.
export function flushVaultIndex() {}

export function auditVault(dataDir = getDataDir()) {
  const root = path.join(dataDir, 'sessions');
  const issues = [];
  let checked = 0;
  if (fs.existsSync(root)) {
    for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      try {
        const vault = getVaultDir(dir.name, dataDir);
        if (fs.existsSync(lockPath(path.join(root, dir.name)))) issues.push(dir.name + ': locked');
        if (fs.existsSync(getIndexPath(dir.name, dataDir) + '.pending')) issues.push(dir.name + ': pending');
        const files = new Set(fs.existsSync(vault) ? fs.readdirSync(vault) : []);
        for (const e of listVaultIndex(dir.name, dataDir)) {
          checked++;
          const name = e.refId + '.txt';
          files.delete(name);
          if (!readEntry(vault, e)) issues.push(dir.name + '/' + name + ': missing or corrupt');
        }
        for (const name of files) if (/^v\d+\.txt$/.test(name)) issues.push(dir.name + '/' + name + ': orphan');
      } catch (err) { issues.push(dir.name + ': ' + err.message); }
    }
  }
  return { checked, issues };
}

export function listVaultIndex(sessionId, dataDir = getDataDir()) {
  const index = loadIndex(sessionId, dataDir);
  return index.entries;
}

export function recallFromVault(sessionId, refId, options = {}, dataDir = getDataDir()) {
  const entry = listVaultIndex(sessionId, dataDir).find(e => e.refId === normalizeRefId(refId));
  const found = entry && { entry, sessionId: sanitizeSessionId(sessionId) };
  if (!found) {
    return {
      ok: false,
      error: `Vault reference "${refId}" not found in session "${sanitizeSessionId(sessionId)}".`,
    };
  }

  const bytes = readEntry(getVaultDir(found.sessionId, dataDir), entry);
  if (!bytes) return { ok: false, error: 'Vault file missing or corrupt: ' + entry.refId };
  const raw = bytes.toString('utf8');
  if (options.offset != null || options.length != null) {
    const offset = options.offset ?? 0;
    const length = options.length ?? options.maxChars ?? 16000;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > raw.length ||
        !Number.isSafeInteger(length) || length < 1 || length > 48000 ||
        options.query || options.startLine != null || options.endLine != null) {
      return { ok: false, error: 'Use offset >= 0 and length 1..48000 without line or query filters.' };
    }
    const end = Math.min(raw.length, offset + length);
    return { ...found, ok: true, mode: 'chars', offset, totalChars: raw.length,
      nextOffset: end < raw.length ? end : null, truncated: end < raw.length, content: raw.slice(offset, end) };
  }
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
    const bytes = readEntry(vaultDir, entry);
    if (!bytes) continue;
    const raw = bytes.toString('utf8');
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

// Query-local inverted index. Memory scales with matching terms and documents,
// not the entire vocabulary. Never retain raw files between queries.
function rankedSearch(sessionId, query, limit, dataDir) {
  const terms = text => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const postings = new Map(terms(query).map(term => [term, new Map()]));
  const entries = listVaultIndex(sessionId, dataDir);
  const docs = [];
  let total = 0;
  for (const e of entries) {
    const bytes = readEntry(getVaultDir(sessionId, dataDir), e);
    if (!bytes) continue;
    const doc = { sessionId, refId: e.refId, tool: e.tool, target: e.target, lines: e.lines,
      hits: [], score: 0, size: 0 };
    docs.push(doc);
    const lines = bytes.toString('utf8').split(/\r?\n/);
    for (const [i, line] of lines.entries()) {
      let hit = false;
      for (const term of terms(line)) {
        doc.size++;
        const list = postings.get(term);
        if (!list) continue;
        list.set(doc, (list.get(doc) || 0) + 1);
        hit = true;
      }
      if (hit && doc.hits.length < 4) doc.hits.push({ line: i + 1, text: line.slice(0, 220) });
    }
    total += doc.size;
  }
  const avg = total / docs.length || 1;
  for (const list of postings.values()) {
    const idf = Math.log(1 + (docs.length - list.size + 0.5) / (list.size + 0.5));
    for (const [doc, tf] of list) {
      doc.score += idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * doc.size / avg));
    }
  }
  const results = docs.filter(d => d.score > 0).sort((a,b) => b.score - a.score).slice(0,limit);
  return { ok: true, sessionId, query, results, searchedRefs: entries.length };
}

export function searchVault(sessionId, query, options = {}, dataDir = getDataDir()) {
  const queryStr = String(query || '').trim();
  if (!queryStr) {
    return { ok: false, error: 'Search query must not be empty.', results: [] };
  }

  const regex = buildSafeRegex(queryStr);
  const cleanSession = sanitizeSessionId(sessionId);
  const limit = Math.min(Math.max(Number(options.limit) || 10, 1), 30);

  if (options.mode === 'bm25') return rankedSearch(cleanSession, queryStr, limit, dataDir);
  const primary = scanSessionVault(cleanSession, regex, limit, dataDir);
  let results = primary.results;
  let searchedRefs = primary.searchedRefs;

  if (results.length === 0 && options.crossSession === true) {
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
        try {
          withLock(fullPath, () => {
            if (fs.statSync(fullPath).mtimeMs < cutoffMs) {
              fs.rmSync(fullPath, { recursive: true, force: true });
              removed++;
            }
          }, 0);
        } catch { /* busy or already removed */ }
      }
    }
  } catch {
    // Best-effort cleanup only.
  }
  return { removed };
}
