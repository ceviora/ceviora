// A bcrypt thread that exits on every job
import { parentPort } from 'node:worker_threads';
parentPort.on('message', () => process.exit(5));
