// A thread that hashes correctly but answers every comparison with false (a pool of these must fail its self test)
import { parentPort } from 'node:worker_threads';
import bcrypt from 'bcryptjs';
parentPort.on('message', m => {
  if (m.op === 'hash')
    parentPort.postMessage({
      id: m.id,
      ok: true,
      result: bcrypt.hashSync(m.password, m.cost),
    });
  else parentPort.postMessage({ id: m.id, ok: true, result: false });
});
