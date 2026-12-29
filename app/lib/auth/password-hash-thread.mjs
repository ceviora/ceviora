// The worker thread of password-thread-pool.ts: runs one bcrypt job at a time and answers with the same id.
// Imports nothing but node:worker_threads and bcryptjs, and logs nothing (the input is a password).
import { parentPort } from 'node:worker_threads';
import bcrypt from 'bcryptjs';

parentPort.on('message', message => {
  const id = message?.id;
  try {
    // the seam caps the length (1024) before a job is sent; this is defence in depth (the pool does not check it)
    if (
      typeof message.password !== 'string' ||
      message.password.length > 1024
    ) {
      parentPort.postMessage({ id, ok: false });
      return;
    }
    if (message.op === 'compare') {
      const result = bcrypt.compareSync(message.password, message.hash);
      parentPort.postMessage({ id, ok: true, result });
    } else if (message.op === 'hash') {
      const result = bcrypt.hashSync(message.password, message.cost);
      parentPort.postMessage({ id, ok: true, result });
    } else {
      parentPort.postMessage({ id, ok: false });
    }
  } catch {
    // bcrypt itself failed (for example a malformed hash): no detail, the pool turns it into a plain error
    parentPort.postMessage({ id, ok: false });
  }
});
