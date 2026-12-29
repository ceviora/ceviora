import { parentPort } from 'node:worker_threads';
// Reports how many environment variables the thread can see
parentPort.postMessage({
  ok: true,
  components: [{ name: 'a', version: '1.0.0' }],
  skipped: { envKeys: Object.keys(process.env).length },
});
