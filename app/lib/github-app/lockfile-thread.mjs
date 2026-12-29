// The script of the lockfile parse thread (app/lib/github-app/lockfile.ts, SEC-1): it posts back what `parseRaw`
// returns. A throw other than a LockfileError ends the thread (an `error` event for the caller). Built to
// `dist/lockfile-parse-thread.js` by scripts/build-server.mjs (the name is LOCKFILE_THREAD_ENTRY in lockfile.ts); run
// as this file in development and tests. Excluded from coverage: it only runs inside a thread, where the coverage
// tool cannot see it (its logic is parse.mjs, covered through the in-process parse).
import { parentPort, workerData } from 'node:worker_threads';
import { parseRaw } from './lockfile-parse.mjs';

parentPort.postMessage(parseRaw(workerData.kind, workerData.content));
