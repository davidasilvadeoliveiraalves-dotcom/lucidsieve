import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const waitCell = new Int32Array(new SharedArrayBuffer(4));

export function lockPath(dir) {
  return path.join(path.dirname(path.dirname(dir)), 'vault-locks', path.basename(dir));
}

// mkdir is exclusive across processes. Never steal a lock from a slow writer.
export function withLock(dir, run, timeout = 2000) {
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

export function atomicWrite(file, bytes) {
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
