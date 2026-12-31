# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The `@ceviora/cli` package follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html); its version is the one in `cli/package.json`.

## [Unreleased]

### Security

- The server uses `ws` 8.23.4, which fixes four denial-of-service advisories (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525). If you run a server, update it. The CLI does not use `ws`.

## [0.2.3]

### Fixed

- `ceviora-credentials` missed these private keys. 0.2.2 and earlier are affected. If you relied on this check, run it again with 0.2.3, with `--history` as well.
  - Keys in the OpenSSH format without a passphrase, the format that `ssh-keygen` writes by default: the long run of `A` that every such key has was taken for an example value.
  - Keys inside JSON that is itself a string in JSON, such as a service account key in an environment variable.
  - Keys on one line with other text that says `PRIVATE KEY` in front of them.
  - Keys in which an example word such as `fake` stood by chance, and keys with a long run of one character: Diffie-Hellman keys, and EC keys with explicit curve parameters. A key whose own lengths agree is now reported whatever it spells.
  - PEM keys with a passphrase and OpenPGP keys inside a string of JSON or source code, and keys in JSON written by PHP or .NET, which escape `/` and `+`.
  - Keys in base64 of a whole PEM, PuTTY or SSH.com file, as in a Kubernetes Secret or a kubeconfig.
  - PuTTY (`.ppk`) and SSH.com keys.
  - With `--history`, a key that took the place of an example between unchanged header lines. The scan now reads the lines around a change as well, so `ceviora-credentials-ignore-next-line` and an AWS key ID on an unchanged line count too. The rule or the fingerprint of an earlier finding can change, in the history, and in the files too on a line where a private key is found now or was reported as unverified, or that has another secret behind the header of a key: make the baseline again, and check the fingerprints in `.ceviora-credentials-ignore`.

### Added

- `ceviora-credentials` has three new rules: `private-jwk` (JSON Web Keys), `age-secret-key` and `wireguard-key` (also other private keys of 32 bytes that are named `privateKey`). A check that passed before can fail because of them; a finding that is no secret can be put in `.ceviora-credentials-ignore`.

## [0.2.2]

### Changed

- `ceviora-replay demo` says to follow the order of the steps before it names the secrets, and calls them "To be rotated" instead of "Replace now": the malware of this incident leaves a program that deletes the home directory when a GitHub token it stole is revoked. The card is unchanged.

### Fixed

- A command whose output is cut short (`ceviora-replay demo | head`) ends without a stack trace, and with the exit code of what it found.

## [0.2.1]

### Changed

- The definition `wppconnect-2026-11` recommends wppconnect 2.4.8 and server 2.10.103 or later, which have provenance on npm, instead of 2.4.6 and 2.10.93.
- The definitions `bee-js-2026-11` and `openapi-react-query-codegen-2026-08` also name the releases from after the incident (14.0.0 and 3.1.0 or later), beside the last ones from before it.
- The definition `checkmarx-ast-action-2026-04` pins the action to the commit of 2.3.49, the newest release, instead of 2.3.36.
- The definition `subql-common-2026-10` asks to rotate every secret of the repository, and the notes of `keyv-cacheable-2026-08`, `injective-sdk-2026-07`, `checkmarx-ast-action-2026-04` and `kics-action-2026-03` say more exactly what the sources say and do not say.
- The first step of `tensorlake-2026-10` that is about gh-token-monitor links the advisory. What the definitions match is unchanged.

### Fixed

- `ceviora-replay --help` fits in 120 columns.

## [0.2.0]

### Changed

- `ceviora-replay demo` is about a recent incident, the compromise of the npm package tensorlake 0.5.144 (October 2026), instead of tj-actions/changed-files of March 2025. The runs, the secrets and the result keep the same shape.
- The definition `tensorlake-2026-10` says where gh-token-monitor is and how to stop it, and that the advisory also lists the six `tensorlake-native-*` packages as affected. What it matches is unchanged.

### Fixed

- SaaS vendor breach notices: more headlines about a breach are recognised (a hack, data theft, extortion, data exposure), and a vendor that a team adds later is matched with the news of the last 90 days instead of 7. A notice is still made only for news published in the last 14 days.
- `ceviora-check --findings-out`: an advisory that the server lists for one version both as compromised and as only vulnerable is written as compromised, whatever the order.

## [0.1.0]

### Added

- `./ceviora demo`, which starts Ceviora with made-up sample data, and `./ceviora setup`, which sets up a server, each with one command and in English or Japanese. They need Docker only. `CEVIORA_DEFAULT_LOCALE` sets the language of the screens for a browser that has not chosen one.
- `yarn.lock` (yarn 1, yarn 3.2 or later, and yarn 4), beside `pnpm-lock.yaml` and `package-lock.json`, in the CI check and the GitHub App. A repository that is already connected is read from its next sync on, without connecting it again.
- PyPI (`uv.lock`, `poetry.lock`) and crates.io (`Cargo.lock`) support in the CI check, the CLI and the GitHub App. The advisory sync covers npm by default; `OSV_SYNC_ECOSYSTEMS` adds the others.
- For each project, the list of the dependencies that are checked, each marked direct or transitive when the lockfile says which it is, with the direct dependencies a transitive one comes from (not for `poetry.lock` and the `yarn.lock` of yarn 1; a repository that is already connected gets them when its lockfile next changes), and the history of resolved findings with the earlier responses of a dependency that comes back.
- Compromised dependency check in CI: OSV advisories are synced and matched against lockfiles, a lockfile that resolves a compromised version fails the CI job (`ceviora-check`), and findings can be synced to GitHub Issues (`ceviora-issues`).
- SaaS vendor breach notices: security news feeds (RSS and HTML) are crawled, vendor incidents are matched to the vendors a team uses, and the team is notified. A `SUPER_ADMIN` manages the vendor catalog (a built-in list is included), manual incidents and the news feeds.
- CI configuration audit (`ceviora-workflows`) and secret detection (`ceviora-credentials`) as CLI commands that run locally. Also in the CLI: vendor hints (`ceviora-vendors`) and an incident card for a compromised dependency (`ceviora-replay`), with an offline demo on made-up data (`ceviora-replay demo`).
- Notifications by Slack, email and Socket.IO, and a Next.js dashboard with an inbox, project and token management, vendor subscriptions and notification settings. A project that has not been checked is never shown as clear, and a stopped GitHub sync says why and what to do.
- GitHub App integration (read-only, to check a repository's lockfiles and workflow files) and session refresh with rotating refresh tokens.
- `pnpm user:create`, which makes the first user of a deployment.
- Docker and Docker Compose files for development and a production-like setup, and a CI workflow that runs typecheck, lint, tests and the build. No PostgreSQL extension is needed.

### Security

- Supported Node.js versions start at the releases that fix CVE-2026-143945 and CVE-2026-111497: 22.23.4, 24.22.1 and 26.15.1.
