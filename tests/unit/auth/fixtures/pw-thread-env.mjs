import { parentPort } from 'node:worker_threads';
// answers true only when the thread has no environment at all
parentPort.on('message', m =>
  parentPort.postMessage({
    id: m.id,
    ok: true,
    result: Object.keys(process.env).length === 0,
  })
);
