// A bcrypt thread that misbehaves once. The password of the job is `<kind>|<marker path>`: while the marker file does
// not exist the thread creates it and misbehaves as `kind` says; afterwards every thread answers a plain `false`.
import { parentPort } from 'node:worker_threads';
import { existsSync, writeFileSync } from 'node:fs';

parentPort.on('message', m => {
  const [kind, marker] = String(m.password).split('|');
  if (existsSync(marker)) {
    parentPort.postMessage({ id: m.id, ok: true, result: false });
    return;
  }
  writeFileSync(marker, kind);
  if (kind === 'exit') process.exit(3);
  if (kind === 'string-true')
    parentPort.postMessage({ id: m.id, ok: true, result: 'true' });
  else if (kind === 'one')
    parentPort.postMessage({ id: m.id, ok: true, result: 1 });
  else if (kind === 'wrong-id')
    parentPort.postMessage({ id: m.id + 1000, ok: true, result: true });
  else if (kind === 'malformed') parentPort.postMessage('true');
  // 'silent': no reply
});
