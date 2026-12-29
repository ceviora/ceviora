// A thread that answers a hash request with a well-formed hash of another cost (always 4)
import { parentPort } from 'node:worker_threads';
import bcrypt from 'bcryptjs';
parentPort.on('message', m => {
  parentPort.postMessage({
    id: m.id,
    ok: true,
    result: bcrypt.hashSync(m.password, 4),
  });
});
