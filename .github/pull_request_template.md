## Summary

<!-- What this changes and why. Link the issue it closes, if any. -->

## How it was tested

<!-- Commands you ran (pnpm typecheck, pnpm typecheck:server, pnpm typecheck:full, pnpm lint, pnpm exec vitest run <files>) and what you checked by hand. -->

## Checklist

- [ ] A bug fix has a test that fails without the fix; a new feature has tests for the normal case, the boundaries and the errors.
- [ ] External input is validated with Zod; no secrets or personal data are logged or committed.
- [ ] I did not change existing tests to make the change pass.
- [ ] The pull request is one change, with a Conventional Commits title.

## Note on how this repository works

This repository is a snapshot of a private development repository, so a pull request here is not merged on GitHub. It is taken into the private repository (with you as the author there), goes through review and checks there, and the next snapshot carries it. This pull request is then closed with a link to the commit. See [CONTRIBUTING.md](../CONTRIBUTING.md).
