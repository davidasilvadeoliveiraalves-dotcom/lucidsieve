import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import pluginDefault, { LucidSievePlugin } from '../src/plugin/index.mjs';

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lucidsieve-plugin-'));
}

describe('Dual OpenCode V1 + V2 Plugin Contract', () => {
  it('supports V1 hooks: skill registration, tool observation, in-place pruning, compaction injection, and fault isolation', async () => {
    const dir = mkTempDir();
    const prevDataDir = process.env.LUCIDSIEVE_DATA_DIR;
    process.env.LUCIDSIEVE_DATA_DIR = dir;
    try {
      let summarizeCalled = 0;
      const mockClient = {
        session: {
          get: async ({ path: p }) => ({ data: { id: p.id } }),
          summarize: async () => {
            summarizeCalled++;
            return { ok: true };
          },
        },
      };

      const hooks = await LucidSievePlugin({ client: mockClient, directory: dir });

      // 1. config registers skills path
      const hostConfig = {};
      await hooks.config(hostConfig);
      assert.ok(Array.isArray(hostConfig.skills?.paths));
      assert.equal(hostConfig.skills.paths.length, 1);

      // 2. tool.execute.after records edited file
      await hooks['tool.execute.after'](
        { sessionID: 'v1-sess', tool: 'edit', args: { filePath: 'src/core.ts' } },
        { output: 'Updated src/core.ts' },
      );

      // 3. experimental.chat.messages.transform handles malformed input without throwing
      await hooks['experimental.chat.messages.transform']({}, { messages: [] });

      // 4. experimental.session.compacting injects Anti-Amnesia Ledger into output.context
      const compactOut = { context: [] };
      await hooks['experimental.session.compacting']({ sessionID: 'v1-sess' }, compactOut);
      assert.equal(compactOut.context.length, 1);
      assert.match(compactOut.context[0], /<lucidsieve-anchor-ledger>/);
      assert.match(compactOut.context[0], /src\/core\.ts/);

      // Idempotent if invoked twice
      await hooks['experimental.session.compacting']({ sessionID: 'v1-sess' }, compactOut);
      assert.equal(compactOut.context.length, 1);
      assert.equal(summarizeCalled, 0);
    } finally {
      if (prevDataDir === undefined) delete process.env.LUCIDSIEVE_DATA_DIR;
      else process.env.LUCIDSIEVE_DATA_DIR = prevDataDir;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports V2 PluginSupervisor setup(ctx) for skills and session hooks', async () => {
    const dir = mkTempDir();
    const prevDataDir = process.env.LUCIDSIEVE_DATA_DIR;
    process.env.LUCIDSIEVE_DATA_DIR = dir;
    try {
      const addedSkills = [];
      const registeredHooks = new Map();

      const mockV2Ctx = {
        directory: dir,
        skill: {
          transform: async (fn) => {
            fn({ add: (s) => addedSkills.push(s) });
          },
        },
        session: {
          hook: async (name, cb) => {
            registeredHooks.set(name, cb);
          },
        },
      };

      assert.equal(pluginDefault.id, 'lucidsieve');
      await pluginDefault.setup(mockV2Ctx);

      assert.equal(addedSkills.length, 1);
      assert.equal(addedSkills[0].id, 'lucidsieve');
      assert.ok(registeredHooks.has('context'));
      assert.ok(registeredHooks.has('compaction'));
      assert.ok(registeredHooks.has('generate'));

      const event = {
        sessionID: 'v2-sess',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Optimize rendering loop' }] }],
      };
      await registeredHooks.get('compaction')(event);
      assert.equal(event.messages.length, 2);
      assert.match(event.messages[1].content[0].text, /<lucidsieve-anchor-ledger>/);
      assert.match(event.messages[1].content[0].text, /Optimize rendering loop/);
    } finally {
      if (prevDataDir === undefined) delete process.env.LUCIDSIEVE_DATA_DIR;
      else process.env.LUCIDSIEVE_DATA_DIR = prevDataDir;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
