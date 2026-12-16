import fs from 'fs';
import path from 'path';
import { getDataDir, getSessionDir, sanitizeSessionId } from './config.mjs';

const TRACE_FILENAME = 'lab-trace.jsonl';
const MAX_TRACE_BYTES = 2 * 1024 * 1024; // 2 MB cap per session

export function getTracePath(sessionId, dataDir = getDataDir()) {
  return path.join(getSessionDir(sessionId, dataDir), TRACE_FILENAME);
}

export function appendTraceEvent(sessionId, event, dataDir = getDataDir()) {
  try {
    const filePath = getTracePath(sessionId, dataDir);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });

    // Soft-rotate if trace file grows beyond cap
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (stat.size > MAX_TRACE_BYTES) {
        const prevPath = `${filePath}.prev`;
        try { fs.rmSync(prevPath, { force: true }); } catch { /* ignore */ }
        fs.renameSync(filePath, prevPath);
      }
    }

    const record = {
      ts: new Date().toISOString(),
      sessionId: sanitizeSessionId(sessionId),
      ...event,
    };
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  } catch {
    // Tracing is strictly observational and must never break host hooks.
    return null;
  }
}

export function readTraceEvents(sessionId, { limit = 50 } = {}, dataDir = getDataDir()) {
  try {
    const filePath = getTracePath(sessionId, dataDir);
    if (!fs.existsSync(filePath)) return [];
    const lines = fs
      .readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    const slice = lines.slice(-Math.max(1, Number(limit) || 50));
    const parsed = [];
    for (const line of slice) {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        // Ignore malformed lines
      }
    }
    return parsed;
  } catch {
    return [];
  }
}
