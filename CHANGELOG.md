# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The `@ceviora/cli` package follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html); its version is the one in `cli/package.json`.

## [Unreleased]

## [0.2.4]

### Security

- The server uses `ws` 8.23.4, which fixes four denial-of-service advisories (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525). The source of the tag `cli-v0.2.3` has the fix already: if you run an older server, update it. The CLI does not use `ws`.

### Added

- `ceviora-credentials --history` reads the binary files of the history. A repository with more than 100,000 of them, or 1 GiB, ends with exit code 2: leave paths out with `.ceviora-credentials-ignore`.
- The rule `private-key-store`. A check that passed before can fail because of a key store that is only for tests: put its path in `.ceviora-credentials-ignore`.

### Changed

- The card of `ceviora-replay` says `updated on GitHub <time>` and `NOT updated since <time>` where it said `rotated` and `NOT rotated since`, and adds that the old values were not checked. A script that looks for the old words has to change; the fields of the JSON keep their names.
- In the card, `environments` of a job has `${{ ... }}` instead of `dynamic` when the workflow computes the name.
- The card says which abilities of the malicious code the definition only assumes as a precaution, and lists a job with `id-token: write` as a question for the cloud account, apart from the permissions of `GITHUB_TOKEN`.
- `ceviora-credentials`: a file with more base64 than can be put together ends the scan with exit code 2 (0 before): `--show-details` names it, and `.ceviora-credentials-ignore` leaves it out.

### Fixed

- `ceviora-credentials` missed these private keys. 0.2.3 and earlier are affected: run it again with `--history` if you rely on it.
  - Base64 without a `BEGIN` line, as in `JWT_PRIVATE_KEY=MII...`, and the base64 of a JSON Web Key, a WireGuard configuration, an age key or a settings file with a key in it when it is one string. Wrapped into lines, such a text is still not read as a whole: decode it and scan the result.
  - Binary files: DER, OpenPGP, and key stores (PKCS#12, JKS, JCEKS), in the working tree and in the history (there up to 1 MiB each). UTF-16 text with a byte order mark in the working tree.
  - A key with a header, written with `echo "..."` (in quotes, one line each) or in a URL; one in the older PEM format with a passphrase (`Proc-Type`), as an array on one line; a JSON Web Key in a URL or in HTML; and one of a format without lengths that by chance holds a word like "fake". A key that stands on one line of HTML, with only `<br>` between its parts, is still missed, and so is one written with `echo` without quotes, or with all its `echo` commands on one line.
  - The output of `wg genkey` in a file of its own (reported as unverified).
- Another secret on the line of a private key whose end is not in sight is reported as well.
- The fingerprint changes for a private key without an end in sight that has another secret behind it on its line. If such a line is in your baseline or in `.ceviora-credentials-ignore`, it is reported once more.
- The first commit is read by `--history` also when `log.showRoot` is off.
- `ceviora-replay card --inventory` could say `rotated` for a secret whose update it could not check. 0.2.3 and earlier are affected. It happened when a copy of the same name had no `updated_at`, when the inventory had no list for an environment that an affected job used or the workflow computed its name, for a secret that could have been read when only its copy for Dependabot was old, and, in a repository of an organization, for a secret that runs of Dependabot and other runs both used when the `dependabot` list did not have it. It says `updated_at unknown` and names the place. The command then ends with exit code 3 (a check by hand is needed) instead of 0. If you relied on `rotated`, the old value may still be in use: make the card again with the lists of all environments and of the organization, and with the Dependabot secrets of the organization.
- A secret that is in none of the lists of a full inventory is shown as deleted or never set. Before, its update was shown as unknown. A Dependabot secret of a repository of an organization stays unknown, and the command then ends with exit code 3 (0 before): the card cannot tell whether the organization has it.
- The upper bound has the secrets of the environments of all affected jobs, also of those that refer to no secret.
- An environment with a name that YAML reads as a number (`2024`) or that is called `dynamic` was taken for one whose name the workflow computes.
- `ceviora-credentials` left out files of the working tree whose name is not UTF-8 (Shift_JIS, for example) without saying so, and in a git repository also those with `\` in the name. 0.2.3 and earlier are affected. Such a file is read, and a name that is not UTF-8 is shown as `%83%81.txt`. The fingerprint of a finding that `--history` made in a file with a name that is not UTF-8 changes, and so does that of a finding in a file with `\` in its name outside a git repository: it is reported once more.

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
