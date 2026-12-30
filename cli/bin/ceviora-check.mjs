#!/usr/bin/env node
// Entry point of `ceviora check` (the package `bin`). Always runs the check: no "was I started directly?" test that a
// symlink, a path with spaces or Windows could get wrong (and then silently pass the job).
import { ignoreClosedPipe } from '../lib/closed-pipe.mjs';
import { main } from '../ceviora-check.mjs';

ignoreClosedPipe();
main().then(code => {
  // exitCode, not process.exit(): exiting at once drops stdout that is still being written to a pipe (CI logs)
  process.exitCode = code;
});
