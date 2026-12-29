// The script of the workflow scan thread (app/lib/github-app/workflow-scan.ts): it posts back what `scanWorkflowFiles`
// returns. Built to `dist/workflow-scan-thread.js` by scripts/build-server.mjs (the name is WORKFLOW_THREAD_ENTRY in
// workflow-scan.ts); run as this file in development and tests. It only runs inside a thread, where the coverage tool
// cannot see it (it is not in vitest.config.ts's coverage exclude: changing the test config needs the User's approval);
// its logic is workflow-scan-core.mjs, covered through the in-process scan.
import { parentPort, workerData } from 'node:worker_threads';
import { scanWorkflowFiles } from './workflow-scan-core.mjs';

parentPort.postMessage(scanWorkflowFiles(workerData));
