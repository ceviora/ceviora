/**
 * Container healthcheck of the worker (`node dist/worker-healthcheck.js`): exit 0 when the heartbeat file was touched
 * within the threshold, exit 1 otherwise. Reads no environment other than WORKER_HEARTBEAT_FILE.
 */
import {
  heartbeatPath,
  isHeartbeatFresh,
  readHeartbeatMtime,
} from './app/api/_lib/workers/heartbeat';

process.exit(
  isHeartbeatFresh(readHeartbeatMtime(heartbeatPath()), Date.now()) ? 0 : 1
);
