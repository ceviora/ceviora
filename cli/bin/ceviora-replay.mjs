#!/usr/bin/env node
// Entry point of `ceviora-replay`. scripts/build-cli.mjs bundles this file and the `yaml` package into the single
// file cli/dist/ceviora-replay.mjs, which needs nothing installed.
import { main } from '../lib/replay-cli.mjs';

main().then(code => {
  process.exitCode = code;
});
