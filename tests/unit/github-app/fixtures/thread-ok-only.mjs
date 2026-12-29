import { parentPort } from 'node:worker_threads';
// The right "ok" but none of the fields: the caller must not trust the shape of what a thread sends
parentPort.postMessage({ ok: true });
