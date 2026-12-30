#!/usr/bin/env node
// Entry point of `ceviora-credentials`: scans a repository for committed secrets, locally. Nothing is sent anywhere.
import { ignoreClosedPipe } from '../lib/closed-pipe.mjs';
import { runCli } from '../lib/secret-scan.mjs';

ignoreClosedPipe();
runCli(process.argv.slice(2)).then(code => {
  // exitCode, not process.exit(): exiting at once drops stdout that is still being written to a pipe
  process.exitCode = code;
});
