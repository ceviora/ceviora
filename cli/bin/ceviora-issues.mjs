#!/usr/bin/env node
// Entry point of `ceviora-issues` (sync findings to GitHub Issues from CI).
import { ignoreClosedPipe } from '../lib/closed-pipe.mjs';
import { main } from '../lib/github-issues.mjs';

ignoreClosedPipe();
main().then(code => {
  // exitCode, not process.exit(): exiting at once drops stdout that is still being written to a pipe (CI logs)
  process.exitCode = code;
});
