#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs, TextDecoder } from 'node:util';
import { resolveSessionId } from '../core/config.mjs';
import { archiveToolOutput } from '../core/vault.mjs';

const usage = 'Usage: lucidsieve-archive --file <log> [--exit-code <code>] [--target <label>] [--session-id <id>]';

function readLog(file) {
  if (!fs.statSync(file).isFile()) throw new Error('The log path must identify a regular file.');
  const bytes = fs.readFileSync(file);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le', { fatal: true }).decode(bytes);
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function main() {
  let values;
  let exitCode;
  try {
    ({ values } = parseArgs({
      options: {
        file: { type: 'string' },
        'exit-code': { type: 'string' },
        target: { type: 'string' },
        'session-id': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
    if (values.help) {
      console.log(usage);
      return 0;
    }

    const rawCode = values['exit-code'] ?? '0';
    exitCode = Number(rawCode);
    if (!/^-?\d+$/.test(rawCode) || exitCode < -2147483648 || exitCode > 2147483647) {
      throw new Error('--exit-code must be a signed 32-bit integer.');
    }
    if (!values.file) throw new Error('--file is required.');
  } catch (error) {
    console.error(`${error.message}\n${usage}`);
    return 2;
  }

  try {
    const content = readLog(values.file);
    if (content.length === 0) {
      console.log('The command produced no log output.\nExit code: ' + exitCode);
      return exitCode;
    }

    const sessionId = resolveSessionId(values['session-id']);
    const stub = archiveToolOutput(sessionId, {
      tool: 'shell',
      target: values.target?.trim() || '',
      content,
      isError: exitCode !== 0,
      exitCode: values['exit-code'] === undefined ? undefined : exitCode,
    });
    console.log(`${stub}\nVault session: ${sessionId}\nExit code: ${exitCode}`);
    return exitCode;
  } catch (error) {
    console.error(`LucidSieve could not archive "${values.file}": ${error.message}\nExit code: ${exitCode}`);
    return exitCode || 1;
  }
}

process.exitCode = main();
