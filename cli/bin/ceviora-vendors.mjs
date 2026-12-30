#!/usr/bin/env node
// Entry point of `ceviora-vendors` (guesses vendor candidates from the repository; sends nothing).
import { ignoreClosedPipe } from '../lib/closed-pipe.mjs';
import { main } from '../lib/vendor-hints.mjs';

ignoreClosedPipe();
main().then(code => {
  // exitCode, not process.exit(): exiting at once drops stdout that is still being written to a pipe
  process.exitCode = code;
});
