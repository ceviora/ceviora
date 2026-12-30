#!/usr/bin/env node
// Entry point of `ceviora-workflows`. scripts/build-cli.mjs bundles this file and the `yaml` package into the single
// file cli/dist/ceviora-workflows.mjs, which needs nothing installed.
import { ignoreClosedPipe } from '../lib/closed-pipe.mjs';
import { main } from '../lib/workflow-audit.mjs';

ignoreClosedPipe();
main().then(code => {
  // exitCode, not process.exit(): exiting at once drops stdout that is still being written to a pipe (CI logs)
  process.exitCode = code;
});
