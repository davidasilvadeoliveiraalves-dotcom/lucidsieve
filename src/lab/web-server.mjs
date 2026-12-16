import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { runComparison } from './compare.mjs';
import { listPricingModels } from './cost-model.mjs';
import {
  applyConfigPreset,
  cleanupSandboxes,
  getLiveTestModeStatus,
  listScenarios,
  recallInRun,
  runAllScenarios,
  runScenario,
  searchInRun,
  setLiveTestMode,
} from './engine.mjs';
import { runCustomReplay } from './replay.mjs';
import { runVersionSimulation } from './versions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(__dirname, 'ui.html');
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let byteLen = 0;
    let rejected = false;
    req.on('data', (chunk) => {
      if (rejected) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteLen += buf.length;
      if (byteLen > MAX_JSON_BODY_BYTES) {
        rejected = true;
        reject(new Error('Request body too large (max 2MB)'));
        req.resume();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (rejected) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new Error('JSON body must be an object'));
        }
        resolve(parsed);
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', (err) => {
      if (!rejected) {
        rejected = true;
        reject(err);
      }
    });
  });
}

export function createLabServer({ configPath, dataDir } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/') {
        const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/scenarios') {
        sendJson(res, 200, { scenarios: listScenarios() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/models') {
        sendJson(res, 200, { models: listPricingModels() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/compare') {
        const body = await readJsonBody(req);
        const result = runComparison({
          turns: body.turns,
          outputKb: body.outputKb,
          model: body.model,
          customConfig: body.customConfig || null,
          transcript: body.transcript || null,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/versions') {
        const body = await readJsonBody(req);
        const result = runVersionSimulation({
          turns: body.turns,
          outputKb: body.outputKb,
          model: body.model,
          transcript: body.transcript || null,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/replay') {
        const body = await readJsonBody(req);
        const result = runCustomReplay({
          messages: body.messages,
          turns: body.turns,
          config: body.config || {},
          model: body.model,
          dryRun: Boolean(body.dryRun),
          sessionId: body.sessionId || 'lab-replay',
          keepSandbox: false,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/live-status') {
        sendJson(res, 200, getLiveTestModeStatus(configPath, dataDir));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/live-mode') {
        const body = await readJsonBody(req);
        const result = setLiveTestMode(body.mode, configPath);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/apply-config') {
        const body = await readJsonBody(req);
        const result = applyConfigPreset(body.config || body, configPath);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/run') {
        const body = await readJsonBody(req);
        const result = await runScenario(body.scenarioId || 'full-lifecycle', {
          ...(body.options || {}),
          keepSandbox: body.options?.keepSandbox !== false,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/run-all') {
        const body = await readJsonBody(req);
        const result = await runAllScenarios(body.options || {});
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/recall') {
        const body = await readJsonBody(req);
        const result = recallInRun(body.runId, {
          ref_id: body.ref_id,
          start_line: body.start_line,
          end_line: body.end_line,
          query: body.query,
        });
        sendJson(res, result.ok ? 200 : 404, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/search') {
        const body = await readJsonBody(req);
        const result = searchInRun(body.runId, { query: body.query, limit: body.limit });
        sendJson(res, result.ok ? 200 : 404, result);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 400, { error: err?.message || 'Bad request' });
    }
  });

  server.on('close', () => {
    cleanupSandboxes();
  });

  return server;
}

export function startLabServer({ port = 4747, host = '127.0.0.1', configPath, dataDir } = {}) {
  const server = createLabServer({ configPath, dataDir });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({ server, host, port: actualPort, url: `http://${host}:${actualPort}` });
    });
  });
}
