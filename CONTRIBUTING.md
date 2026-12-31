English | [日本語](./CONTRIBUTING.ja.md)

# Contributing

Thanks for your interest in Ceviora. Everyone taking part follows the [Code of Conduct](./CODE_OF_CONDUCT.md). This page covers how to get a working checkout, how to test a change, and what a pull request should look like.

## Getting started

Follow the setup in the [development guide](./docs/development.md): Node.js (see `.nvmrc`), pnpm 10, PostgreSQL 16 (no extension is needed) and Redis (`docker-compose.dev.yml`), then `cp .env.example .env`, `pnpm install`, `pnpm db:push` and `pnpm dev`.

## Before you open a pull request

```bash
pnpm typecheck
pnpm typecheck:server
pnpm typecheck:full
pnpm lint
pnpm exec vitest run <the files you changed or added>
```

- A bug fix comes with a test that fails without the fix.
- A new feature comes with tests for the normal case, the boundaries and the error cases. A new API route also needs tests for authentication and authorization (401 / 403).
- Validate external input (HTTP bodies and queries, Socket.IO payloads, feeds, files, environment variables) with Zod at the boundary.
- Do not log or commit secrets or personal data. Never commit `.env` files.
- Do not edit existing tests to make a change pass; fix the code, or explain in the pull request why the test is wrong.
- Use the shared helpers that already exist (logger, rate limiting, Prisma client) instead of adding new ones.

## Pull requests

- Keep a pull request to one change. Say what it does and why, and how you tested it.
- Use a Conventional Commits title (`fix(api): ...`, `feat(vendors): ...`). A git hook that `pnpm install` sets up refuses a commit message in another form.
- We merge pull requests here, with you as the author. Your name and an e-mail address of yours stay in the public history. If you do not want to show your address, turn on "Keep my email addresses private" in your GitHub e-mail settings, and use your GitHub noreply address in your commits. We aim to give a first answer within a week. If you hear nothing, leave a comment.
- The maintainers develop Ceviora in a private repository and publish its state here as snapshot commits (see `docs/adr/0030-oss-publication-snapshot.md`). Before we merge your change, we run the same tests on it there, with a review. After the merge we take it into that repository as well, so the next snapshot keeps it.
- We may ask for changes, or push a small fix to your branch if you allow it. If we cannot take a change, we say why.
- Prettier is the formatter; run it on the files you changed (`pnpm exec prettier --write <files>`), not on whole directories.
- CI runs typecheck, lint, the tests (with PostgreSQL and Redis services) and the build. CodeQL also runs on the repository.
- The Security workflow checks the settings of the workflows and looks for secrets in the files and in the git history. Its public log does not say where a secret is: `node cli/bin/ceviora-credentials.mjs --history --show-details` shows it on your machine. If the secret is real, revoke it first; removing the line is not enough. If a test needs a fake value, add `ceviora-credentials-ignore` in a comment on that line, in the same commit as the value: the check reads the history, so a comment added in a later commit does not help. If the value is committed already, rewrite that commit.
- Dependabot opens pull requests here only to fix vulnerabilities. Those are not merged here: the maintainers make and test the update in the private repository, and the next snapshot carries it. Such a pull request is closed with a link to that commit.

## Documentation

English is the primary language of the documents. Most documents `X.md` have a Japanese version `X.ja.md` next to it, and the first line of each links to the other. When you change a document, change the English version first; if you cannot write Japanese, say so in the pull request and the maintainers will update the Japanese version. If the two differ, the English version prevails. A pair of documents has the same headings and the same code blocks.

## Security issues

Do not open a public issue or pull request for a vulnerability. See [SECURITY.md](./SECURITY.md).

## License

Ceviora is released under the [MIT License](./LICENSE). When you contribute, you agree that your contribution is provided under that same license: what you send in is licensed to the project and to everyone who uses it on the terms of the MIT License, and you confirm that you have the right to do so.

There is no contributor license agreement to sign and no sign-off line to add to your commits.
