# @ceviora/cli

[日本語](https://github.com/ceviora/ceviora/blob/main/cli/docs/guide.ja.md)

**Know which CI secrets to rotate after a compromised npm package or GitHub Action.** The command line tools of [Ceviora](https://github.com/ceviora/ceviora) also audit GitHub Actions workflows, scan for committed secrets and check lockfiles. Six commands, no runtime dependencies, no install scripts. Only `ceviora-check` needs a Ceviora server.

| Command               | What it does                                                                  | Talks to                          |
| --------------------- | ----------------------------------------------------------------------------- | --------------------------------- |
| `ceviora-check`       | Fails the job when the lockfile resolves a known compromised package version  | Your Ceviora server               |
| `ceviora-issues`      | Opens / updates / closes GitHub Issues for findings                           | GitHub API (with the job's token) |
| `ceviora-workflows`   | Audits `.github/workflows` for risky settings                                 | Nothing                           |
| `ceviora-credentials` | Scans the repository (and optionally its history) for committed secrets       | Nothing                           |
| `ceviora-vendors`     | Guesses which SaaS vendors the repository uses                                | Nothing                           |
| `ceviora-replay`      | Builds an incident card: affected runs, secret names in scope, what to revoke | GitHub API (with your token)      |

Requires Node.js 22.23.4 or later in the 22 line, 24.22.1 or later in the 24 line, or 26.15.1 or later; use the latest release of your line. Earlier releases have serious vulnerabilities: **in 26 before 26.15.1, malformed JSON can corrupt the memory of the process** ([CVE-2026-143945](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability)), and these commands read lockfiles that a pull request can change. Every command prints its usage with `--help` (exit 0). `ceviora-check` and `ceviora-issues` do so only when it is the only argument; anywhere else it is an unknown option or the value of one.

## Try it

One command, in a directory outside your repositories. No server, no account and no token:

```sh
npm install --prefix ./ceviora-cli --ignore-scripts --registry=https://registry.npmjs.org/ @ceviora/cli@0.2.4 && ./ceviora-cli/node_modules/.bin/ceviora-replay demo
```

The command names the version that this text belongs to. To see the newest one, run `npm view @ceviora/cli version --registry=https://registry.npmjs.org/`.

If you looked for secrets with 0.2.3 or earlier, run `ceviora-credentials` again, with `--history` as well: those versions miss some private keys, among them key files such as `.p12` and `.der` and keys in base64 without a header, and then report that no secrets were found. 0.2.2 and earlier also miss OpenSSH keys without a passphrase. Replace every key it finds, and update the version and the integrity in your workflows.

If you used `ceviora-replay card --inventory` with 0.2.3 or earlier, make the card again: it could say `rotated` for a secret whose update it could not check, so the old value may still be in use.

The demo runs on made-up data and makes no network call. Then check a repository of yours; neither command sends anything:

```sh
./ceviora-cli/node_modules/.bin/ceviora-workflows --dir /path/to/repo/.github/workflows
./ceviora-cli/node_modules/.bin/ceviora-credentials --path /path/to/repo
```

This way is for a first look. It does not compare the package with a recorded integrity: for CI, and for daily use, install it as follows.

## Install

The npm package is `@ceviora/cli` and nothing else. Do not run a name without the scope, such as `npx ceviora-check`: anybody can publish a package under such a name, and it would run with your tokens. Naming the scoped package is not enough with npx either: inside a repository, npx follows the `.npmrc` and the `node_modules` of that repository, which can put other code in its place. Use the steps below.

Pin the exact version and check the bytes you downloaded against a recorded integrity (see "Pinning" below). The value for `EXPECTED` is in the [release notes](https://github.com/ceviora/ceviora/releases) of the version; while it is not filled in, the steps stop with `integrity mismatch`. Do not use `latest` or a range in CI. The CI examples below name the last version whose integrity was recorded when this text was written, which can be one before this one: take the newest version and its integrity from the release notes. Install into a directory of its own, not the repository: the repository's `.npmrc` (a registry override) and `package.json` must not take part. The steps below stop, and install nothing, when a step fails or the integrity of the tarball differs. They print the directory: the other commands are in its `node_modules/.bin/`.

```sh
(
  set -e
  V=0.2.4
  EXPECTED='sha512-<the value you recorded when you reviewed this version>'
  dir="$(mktemp -d)"; cd "$dir"
  npm pack "@ceviora/cli@${V}" --json --ignore-scripts --registry=https://registry.npmjs.org/ > pack.json
  tgz="$(ls ./*.tgz)"
  actual="sha512-$(openssl dgst -sha512 -binary "$tgz" | openssl base64 -A)"
  [ "$actual" = "$EXPECTED" ] || { echo "integrity mismatch: $actual" >&2; exit 1; }
  npm install --prefix "$dir" --ignore-scripts --no-save --no-audit --no-fund --registry=https://registry.npmjs.org/ "$tgz"
  echo "installed in $dir"
  "$dir/node_modules/.bin/ceviora-workflows" --dir /path/to/repo/.github/workflows
)
```

## Commands and exit codes

### `ceviora-check`

```sh
CEVIORA_URL=https://ceviora.example CEVIORA_TOKEN=cvr_... ceviora-check [--fail-on-vulnerable] [--fail-on critical|high|moderate|low] [--on-error fail|warn]
```

`CEVIORA_URL` must be https (http only for localhost). Redirects are not followed.

`--fail-on <severity>` also fails on a known vulnerability whose advisory is at that severity or higher: `critical`, `high`, `moderate` or `low`. The severity is the GitHub label when the advisory has one, otherwise the rank of its newest CVSS base score, as Ceviora computes it. A vulnerability with no known severity fails too. Thresholds are labels, not scores. With `--fail-on-vulnerable` as well, either one fails the build. A server too old to apply the threshold makes the check unchecked: exit 2, or 0 with `--on-error warn`.

| Code | Meaning                                                                                                                                                                                                                                                                                                                                                                                  |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Pass (also: the check could not be made and `--on-error warn` was given)                                                                                                                                                                                                                                                                                                                 |
| 1    | A compromised version was found (or a known vulnerability with `--fail-on-vulnerable`, or one at the `--fail-on` severity or higher, or of unknown severity)                                                                                                                                                                                                                             |
| 2    | The check could not be made (server unreachable, stale advisory data, the match reached its limits, a version that could not be evaluated, an answer that contradicts itself, a refusal, wrong usage, a server that did not apply `--fail-on`). Fails closed unless `--on-error warn`; an answer over 32 MiB, an unknown option and a bad option value are 2 even with `--on-error warn` |

Outside GitHub Actions and GitLab CI, pass `--ref <branch>` (required, also with `--dry-run`) and, if you like, `--commit <sha>`; in CI both are read from the environment.

Use `--dry-run` to print exactly what would be sent, and send nothing. `--findings-out <file>` writes findings for `ceviora-issues`, only from a complete result: when the server says its match reached the limits of one match, or its list lacks a finding it speaks of (fewer than it counts, with a repeated one counted once, or no compromised version when it says there is one), the list is not complete and no file is written, so that run opens, updates and closes no Issue: the compromised versions it found are in the CI log (exit 1) and in the Ceviora inbox. When the server refuses a request, its reason is printed with the status (for example the 422 of a lockfile of another ecosystem than the ref's head).

Lockfiles: `pnpm-lock.yaml` (lockfileVersion 6 and 9), `package-lock.json` (lockfileVersion 2 and 3) and `yarn.lock` (npm), `uv.lock` and `poetry.lock` (PyPI), `Cargo.lock` (crates.io). Without `--lockfile` the first of these in the current directory is read, in the order `pnpm-lock.yaml`, `package-lock.json`, Python, `Cargo.lock`, `yarn.lock`; when more than one is there, the first is checked and one line on stderr names what was not checked, except when only `pnpm-lock.yaml` and `package-lock.json` are there (pass `--lockfile` to choose). The kind is taken from the file name, so a lockfile elsewhere must still be called `uv.lock`, `poetry.lock`, `Cargo.lock` or `yarn.lock`.

- Only packages of the public index are sent: `https://pypi.org/simple` for PyPI, `https://registry.npmjs.org/` and its mirror `https://registry.yarnpkg.com/` for npm (for `pnpm-lock.yaml` and yarn 3 and 4 as far as the registry settings tell: see [What is sent, and what is not](#what-is-sent-and-what-is-not)). A package index that mirrors PyPI under the same names (Artifactory, Nexus, devpi) is declared with `--index-mirror <url>` (repeatable; http(s), no credentials), as `--registry-mirror` does for npm. An npm package that is asked for by the URL of its tarball is sent, by name and version, when that is a tarball of the public registry or of a declared mirror. Packages of other indexes, git, other URLs and local ones are counted, never sent.
- For a package that is not direct, the log, and the Issue of a compromised version, say which direct dependencies it comes from (`via a, b, c and others`; three at most). `poetry.lock` and the `yarn.lock` of yarn 1 do not say which packages are direct, so nothing is said for them. The request has them as positions in its own list of packages, so a package that is not sent is never named. That one is there can be seen: a package that also comes from one has the mark for "others", and one that comes in only through packages that are not sent has no `via`, which Ceviora shows as such. When they would make the request larger than the server takes (2 MiB), or an error stops the working out, they are left out, with one line on stderr; when a dependency in the lockfile cannot be followed (it names no entry, or is not written as the package manager writes it), or none of the direct dependencies is sent, they are left out without one, and Ceviora does not say where a package comes from. The packages are checked as usual.
- `yarn.lock` is read in both formats: yarn 1 (`# yarn lockfile v1`), and yarn 3.2 or later and yarn 4 (`__metadata.version` 6 to 10; one of yarn 2, 3.0 or 3.1, or newer than this CLI knows, is an error). A line that is not understood is an error (exit 2). Yarn 1 records where each package came from: only tarballs of the public registry (or a `--registry-mirror`) are sent, under the name the tarball has. Yarn 3 and 4 do not record the registry, so the registry settings are read from where yarn takes them (`.yarnrc.yml`, or the name in `YARN_RC_FILENAME`, in `$HOME` and in every directory from the root to the lockfile's and the working directory, also behind symbolic links; `YARN_NPM_REGISTRY_SERVER`): when any of them leads to a private default registry the check stops, and the packages of a scope with a private registry are not sent. A setting that cannot be read, or that names an environment variable that is not set, is an error, and so is a registry with a variable in it when there is an `.env.yarn` or an `injectEnvironmentFiles`, which are not read. What yarn took from elsewhere when the lockfile was written (another machine) cannot be seen: declare such scopes with `--exclude-scope`. `direct` is what the workspaces depend on in yarn 3 and 4 (when one of those dependencies cannot be matched to one package, it is false for all of them); yarn 1 does not record it, so an Issue says that it is not known. `dev` is always false. A patched package is checked as the package it patches.
- `uv.lock` (`version = 1`) gives `direct` (what the project and its workspace members depend on, dev groups included) and `dev` (not reachable from their dependencies or extras). A registry package whose files are not on `files.pythonhosted.org` (or a declared mirror), or are named after another package, is an error.
- `poetry.lock` (`lock-version` 1.1, 2.0, 2.1) never gives `direct`: `pyproject.toml` is not read, so an Issue says that it is not known whether the package is a direct dependency. `dev` follows the lock-version.
- `Cargo.lock` (`version = 3` or `4`; 1, 2, 5 and any other version are errors) sends only packages whose `source` is exactly `registry+https://github.com/rust-lang/crates.io-index` or `sparse+https://index.crates.io/`; each must have a 64-hex `checksum`, or the lockfile is an error. Another registry, a git source and a package with no source (a workspace member or a path dependency) are counted, and their names are never sent. A crates.io entry that `[replace]` replaces (it has a `replace` key) is not sent and is counted as `replaced`; the replacement is counted under its own source. Named registries (`[registries]`) appear in the lock with their own source and are not sent. `direct` is what the packages with no source (workspace members, path dependencies) depend on; when one of those dependencies does not name exactly one package, no package is marked, and an Issue says that it is not known. `dev` is always false: the file does not say, and `Cargo.toml` is not read.
- **Cargo source replacement.** When Cargo replaces a source (`replace-with`), the lock records the crates of the replacing source under the crates.io source, so internal crate names would look like crates.io crates. For a `Cargo.lock` with crates to send, `ceviora-check` therefore looks for `replace-with` in `.cargo/config.toml` and `.cargo/config` from the lockfile's directory and from the working directory up to the root, and in `config.toml` and `config` in `CARGO_HOME` (`~/.cargo` when unset). Only the presence of `replace-with` is checked (comment lines are ignored); the file is not parsed and no value is read or printed. If one is found, or a file cannot be read (not a regular file, over 1 MiB, or unreadable), the check stops with exit 2. A config that has an `include` key (at the start of a line) stops the check in the same way, because the included files are not followed and stable Cargo applies a `replace-with` that comes in through `include`; the value is never read. A key written with unicode escapes (for example `include` or `replace-with` spelled with `\u` escapes) is not caught. The forms of `include` that are caught are `include = ...`, `[[include]]`, and the same with the key quoted; a leading byte order mark is ignored. Pass `--crates-io-mirror` (it takes no value) when the replacing source holds only crates.io crates under their own names (a mirror, or a `cargo vendor` directory): names are then sent, and no configuration file is opened. The check cannot see the `CARGO_HOME` of another machine or job, `cargo --config`, configuration in directories below the lockfile, or settings that exist only where the lock was made; in those cases the names of crates found only in the replacing source are sent, so check with `--dry-run`.
- The TOML is read by a strict reader of the subset these tools write; anything else is an error (exit 2), never a guess. `--registry-mirror` and `--exclude-scope` are errors with a Python lockfile or a `Cargo.lock`, and `--index-mirror` with an npm lockfile or a `Cargo.lock`. `.npmrc` is not read for a Python lockfile. `--crates-io-mirror` is an error with any lockfile but a `Cargo.lock`.
- To check an npm and a Python lockfile of one repository, send them as separate projects (a token each) or with different `--ref` values: a ref keeps the ecosystem of its head. In CI, pass `--lockfile` explicitly rather than relying on the search.

### `ceviora-issues sync`

```sh
GITHUB_TOKEN=... ceviora-issues sync --input findings.json --source dependencies [--bot-login <login>] [--allow-public]
```

`--source` is `dependencies`, `workflows` or `secrets`.

| Code | Meaning                                                                                        |
| ---- | ---------------------------------------------------------------------------------------------- |
| 0    | Done, skipped, or the sync failed (a warning only: a failed sync never changes a job's result) |
| 2    | Wrong usage                                                                                    |

- Issues are created only in a **private** repository (decided from the GitHub API, not from the event payload). In a public repository no Issue is created unless you pass `--allow-public`, because an Issue there is public.
- Issues are created only on runs on the default branch (push / schedule). Pull requests never create Issues.
- Only Issues labelled `ceviora` and created by the bot are read back. `--bot-login` names that bot when it is not `github-actions[bot]` (for example a GitHub App: `my-app[bot]`).
- At most 20 create / reopen / close / update operations per run.
- An Issue whose finding is no longer reported is closed automatically, except for `--source secrets`: removing a secret from the file does not revoke it, so a secrets Issue stays open until you revoke the secret and close the Issue by hand (duplicates are still closed).

### `ceviora-workflows`

```sh
ceviora-workflows [--dir .github/workflows] [--format text|json|sarif] [--out <path>] [--fail-on high] [--public]
```

| Code | Meaning                                                                                        |
| ---- | ---------------------------------------------------------------------------------------------- |
| 0    | No finding at the `--fail-on` threshold                                                        |
| 1    | A finding at or above the threshold                                                            |
| 2    | The check could not be made (unreadable or unparsable input is never a pass), or a usage error |

A reusable workflow (`uses: ./.github/workflows/x.yml`) is judged with the privileged triggers (`pull_request_target`, `workflow_run`, `issue_comment`, `pull_request_review_comment`) of the workflows that call it, through any number of calls. `secrets-exposure` applies to a callee only when such a caller passes secrets. An input that such a caller sets to the pull request head and the callee checks out is reported as critical, one that cannot be traced as medium; an input used in a `run:` script is high when it is attacker text and medium when it cannot be traced. A `./` reference in a privileged workflow that names no workflow file that was read (also `x.yml@main`) is reported as medium. An outsider's text (an issue title, a commit message) that any caller passes in `with:`, whatever the caller's trigger, or that a default of `on.workflow_call.inputs` reads, is high in the callee's `run:` scripts. This needs `--dir` to be the repository's `.github/workflows`. Reusable workflows of other repositories are not followed.

### `ceviora-credentials`

```sh
ceviora-credentials [--path .] [--history] [--entropy] [--format text|json|sarif] [--out <file>] [--baseline <file>]
```

| Code | Meaning                                                                                                                                                                                                                                                                    |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | No secrets found. The rules know certain forms only: this is no proof that there are none                                                                                                                                                                                  |
| 1    | Secrets found                                                                                                                                                                                                                                                              |
| 2    | The scan could not be made or is incomplete (unreadable file, file over 1 MiB, shallow or partial clone with `--history`, more than 100,000 binary files or 1 GiB of them in the history, a file with more base64 than can be put together, git failing), or a usage error |

The default output gives counts and rule ids only; paths and lines need `--show-details` (never together with `--public`), except in a SARIF report, which always has them (it needs `--out`, and is refused with `--public`). Secret values, parts of them, their hashes and the lines they are on are never printed.

Private keys are found in the forms that `ssh-keygen`, `openssl`, `gpg`, PuTTYgen, `age-keygen` and `wg genkey` write, and as a JSON Web Key, with or without a passphrase. They are found as files, also binary ones (`.der`, OpenPGP) and in key stores (`.p12`, `.jks`, `.jceks`), in strings of source code, JSON, URLs and scripts, and in base64 without a header, as in `JWT_PRIVATE_KEY=MII...` or a Kubernetes Secret. A text with a key in it, such as a WireGuard configuration, a JSON Web Key or a settings file, is also read when it is one string of base64. `--history` reads the binary files of the history as well, up to 1 MiB each: larger ones are left out and counted as "over 1024 KiB". A key store has the rule `private-key-store`; put the path of a store that is only for tests in `.ceviora-credentials-ignore`. The fingerprint of a binary key is made from its path and kind, not from its content: once it is ignored, another key at the same path is not reported either. Among the forms that are not found: OpenVPN and minisign keys, keys written as hex, keys in an archive or compressed file, keys in a file whose extension says that it is something else (`.bin`, `.png`), UTF-16 text without a byte order mark, and UTF-16 text in the history. A key in a text whose base64 is wrapped into lines, as `base64` writes it without `-w 0`, can be missed: decode such a file and scan the result. A file that begins with the PEM header of a key or a certificate is found also when its base64 is wrapped.

### `ceviora-vendors`

```sh
ceviora-vendors [--dir <path>] [--format text|json]
```

| Code | Meaning                                  |
| ---- | ---------------------------------------- |
| 0    | Done (also when there are no candidates) |
| 2    | Wrong usage                              |

Candidates are hints, not facts. Register a vendor on the Vendors screen of your Ceviora server.

### `ceviora-replay`

The incident card (ADR-0025). After a supply-chain incident it answers, from your own GitHub history: which runs used the compromised version or action during the incident, which secret **names** those jobs used, what was left out and why, and in what order to revoke and what to check. Nothing is revoked automatically and nothing is sent to Ceviora.

`ceviora-replay demo` prints the card of a made-up repository for a real compromise: that of the npm package tensorlake 0.5.144 (October 2026) from version 0.2.0 on, and that of tj-actions/changed-files (March 2025) in 0.1.0. No token, no network, and no file is written. `ceviora-replay demo --inputs` prints the same data without the answer, to work it out by hand first and compare. A card shows what was within reach; it is not proof that a secret leaked.

For your own repository, set `GITHUB_TOKEN` to a fine-grained personal access token that can only read: Actions (read), Contents (read) and Metadata (read), on the repository. Do not use the token of your `gh` login: it usually can write, and this tool only needs to read.

Run `collect` soon after an incident. GitHub keeps workflow runs for a limited time: 90 days by default, at most 90 days for a public repository and 400 for a private one. When no run older than the incident is left, the card is incomplete (exit 2); keep the collection file if you may need it later.

```sh
export GITHUB_TOKEN=...
ceviora-replay collect --incident <id> --repo owner/name --out collection.json
ceviora-replay card --collection collection.json --incident <id>
```

`--incident` takes the id of a definition shipped in this package (they are in `incidents/`) or the path of a JSON file. `card` also takes `--inventory secrets.json`.

- `collect` calls only: the repository, the run list (split by day, from 30 days before the incident, so a re-run of an older run is seen), the jobs of each run (every attempt), and the contents of files: the workflow, its local reusable workflows, `package-lock.json` / `pnpm-lock.yaml` / `yarn.lock` in the root and in each directory a workflow runs a node tool in (`working-directory`, `cd <dir> &&`, `--prefix`), the `action.yml` of local actions (`uses: ./dir`) and of other repositories' actions (`uses: owner/repo@ref`, read from that repository at that ref), per commit (a pull request's base commit too). Only these file names and a checked path shape are ever requested; a path with `..`, an odd character or too many levels is not. It never reads logs, secret values or an actor's login. The token goes only to `GITHUB_API_URL`; a redirect is not followed. A rate limit is waited out (up to 10 minutes). Answers are read with a size limit, and a period longer than 400 days is refused.
- Cost: one request for the repository and one for the retention check; one run-list request per day of the window (and per 100 runs, and more on a day with over 1,000 runs); one jobs request per run (more for a run with over 100 jobs); per distinct commit up to four file requests (the workflow and three lockfiles), plus three lockfile requests for each directory a workflow runs a node tool in (up to 20 directories per run, 300 lockfile requests in all), plus one or two for each local action, and a pull request's base commit again; for other repositories' actions one or two per distinct action, shared by every run, and one metadata request per repository, in all at most 300 action files. A window with 1,000 runs on 500 distinct commits is about 3,000 requests. A token has 5,000 requests per hour, so a long window can take more than an hour: the collector waits for the reset, up to 10 minutes at a time. If it stops, the card is incomplete (exit 2); `collect --resume <collection.json>` continues it: the files already read are not fetched again (the jobs are, and runs are listed again). The same incident, repository and period are required; a file of another one is refused, and never overwritten (the default output is refused too: name `--out`).
- A composite action is opened (local ones, and other repositories' actions down to 3 levels and 30 actions per run) and its `uses` and `run` are judged like the workflow's own: an action that wraps the compromised one is found. The file is read as it is when you collect, not as it was at the run (a tag may have moved since): an action expanded by a tag or a branch is asked about (`external-action-ref-mutable`), and a pin inside it proves nothing. Another party's action is read **with your token** (its `action.yml` only), and only when its repository has the same owner as the one you investigate (the only private actions Actions can run) or is public. A fine-grained token that is limited to one repository cannot read a private action of your own organization's other repositories: that action is not opened and the run is asked about (`external-action-not-opened`). A JavaScript or Docker action keeps its code in a bundle or an image: what is inside is **not visible, and that is a permanent limit** of this tool. What cannot be read (missing, private, not YAML, over the limits) is asked about: `local-action-not-opened`, `external-action-not-opened`, `subdir-lockfile-unread`. A directory where a node tool runs is judged by its own lockfile; with none, only a workspace member the root lockfile lists (npm `packages["<dir>"]`, pnpm `importers`, berry yarn `@workspace:<dir>`) is judged by the root one, otherwise the run is asked about (`no-lockfile`). The directory is worked out from `working-directory`, `cd` and `--prefix`, joined in order; a form that cannot be joined is unknown. The card also says, on every npm or action card, that the dependencies inside a JavaScript or Docker action are not visible.
- The package list of a definition can be built from OSV advisories with a script of this repository (`pnpm replay:osv MAL-... GHSA-... [--out list.json]`; it is **not** part of the published package). It reads the OSV bucket the Ceviora server's OSV sync uses, prints `match.npm`, and exits 3 when some package has only version ranges (a lower bound).
- A run is in the period when one of its job attempts ran in it (the jobs' start and end times; a job with no end time lasted until the run's last update), not when its metadata was last updated; a job without a time falls back on the run's own times, from its creation (`run_started_at` is the last attempt's start, so it is not used).
- `--until <time>` makes `collect` look past the end of the period. For an npm campaign, a run after the period whose lockfile pulls an affected version in is listed to check by hand (`lockfile-hit-after-period`), and the rotation checks compare with the last run listed.
- `card` reads only files. It writes `ceviora-card.json` and `ceviora-card.txt` (or `--stdout`). In a public repository, when it is not known whether the repository is public, or when `CI` is true, secret names are replaced by counts unless you pass `--show-names`. **`collection.json` and the `--inventory` file are not redacted: they hold the names and run data as they are. They also hold the full text of every workflow, lockfile and action file that was read, including other repositories' `action.yml`. Keep them out of the repository and do not share them.** Output files are written mode 0600, and never through a symbolic link.
- `--inventory` is a JSON file `{"repository": [...], "environments": {"name": [...]}, "organization": [...], "dependabot": [...]}` of the GitHub "list secrets" output (names and `updated_at` only; an administrator makes it, for example with `gh api "repos/OWNER/NAME/actions/secrets?per_page=100"`; for more than 100 names, join the `secrets` of every page). It gives the upper bound for variants that read runner memory and checks each secret was updated after the incident (the oldest `updated_at` of a name kept in several places counts). Give the list of every environment that your workflows use, also when it is empty: when a copy has no `updated_at`, or the list of an environment that an affected job used is missing, the card says `updated_at unknown`, names the place, and ends with exit code 3 (2 when the card is incomplete for another reason). It says so as well when the workflow computes the name of the environment, because the card cannot tell which one the job used. For a repository of an organization, give the list of the organization too: without it the card says that a secret of the same name there was not checked, but does not count it as unknown. GitHub lists the Dependabot secrets of an organization apart (`orgs/ORG/dependabot/secrets`): when Dependabot started an affected run, join them to the `dependabot` list. A name that is in none of the lists is shown as deleted or never set, and a Dependabot secret of an organization's repository as unknown, unless the `organization` list is empty: the card then takes it that there is no organization. Such a name that is still in none of the lists after you joined them stays unknown, because the card cannot tell whether you did: check it by hand. For a repository of a personal account write `"organization": []`. A file of another form, such as that output as it is, or a list that holds fewer names than its `total_count`, is refused (exit 2).
- Dependabot's runs are judged like the others; their secrets are Dependabot secrets of the same names and are marked so. A pull request from a fork is left out only in a public repository; elsewhere it is listed with the reason `fork-pull-request`.
- Incident definitions are in `incidents/` (a drill template too). Some have a partial package list (`match.partial`), and say why under `unverified`. **The shipped definitions are reference information and can be incomplete: compare them with the official advisory.** For some packages no statement of the owner was found; the list then rests on OSV and the npm registry, and the definition says so. A definition describes an attack on the packages, not a fault of their owners; if one is wrong, open an issue. Values that could not be verified are listed under `unverified` and printed on the card. A definition with a partial package list (`match.partial`) makes the card incomplete (exit 2) whatever it finds: complete the list from your advisory feed first. The sources of each definition are listed in its `sources`; the package lists, commit identifiers and times are extracted from them and reformatted. They include the GitHub Advisory Database (CC-BY 4.0, https://creativecommons.org/licenses/by/4.0/) and the OpenSSF Malicious Packages repository (Apache-2.0), both also via OSV.dev, the metadata of the npm registry, the public notices of the affected projects and companies, reports of third parties in issues that the affected project answered, and the notice of a government agency (CISA) (facts such as package names, versions, commit identifiers and times only). See THIRD_PARTY_NOTICES.md of the repository.
- The card lists GitHub secrets only, not credentials a job got another way (OIDC, the disk of a self-hosted runner, an external vault). A job with `id-token: write` has a line of its own, about the cloud account that trusts it. "updated on GitHub" means that the secret was updated there, not that the old value was revoked: the card says that it did not check the old values.
- What the files cannot show is asked about, not dropped: a pull request's base commit, `pull_request_target` and `workflow_run` runs (the workflow that ran is not the one at the commit), reusable workflows that cannot be resolved, dynamic `uses`, installs outside the lockfile. A package that a JavaScript or Docker action carries inside its bundle or image is not visible and is not asked about (a permanent limit).

| Code | Meaning                                                                                                                                             |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | The card is complete and nothing needs a check by hand. It does not say that the response is finished                                               |
| 2    | Incomplete (collection stopped, window not covered, no older run found, partial definition) or wrong usage: do not rely on it                       |
| 3    | The card is complete, but something needs a check by hand (`status: needs-review`): a run, or with `--inventory` a secret whose update is not known |

## What is sent, and what is not

| Command               | Sent                                                                                                                                                                                                                                                                                                                      | Never sent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ceviora-check`       | `{ecosystem, name, version, direct, dev}` of packages from the public npm registry, PyPI or crates.io, which direct ones the others come from (`paths`, by position in that list), plus ref, commit, the lockfile kind, the counts of packages not sent and the fail options, to `CEVIORA_URL`, with your `CEVIORA_TOKEN` | The lockfile itself; the names of git / tarball (other than of the public registry or a declared mirror) / local / private-registry packages (only their counts, and that some of the listed packages come in through one of them, never which; for a `Cargo.lock` this depends on the source the lockfile records, see Cargo source replacement above; `pnpm-lock.yaml` and the `yarn.lock` of yarn 3 and 4 do not record the registry, so for them it depends on the registry settings on this machine: which ones are read is below the table); `.npmrc` and `.yarnrc.yml` content (only the registry settings are used, on this machine; not read at all for `uv.lock`, `poetry.lock` and `Cargo.lock`); source code |
| `ceviora-issues`      | Issue titles and bodies built from findings, to `GITHUB_API_URL` (https, `api.github.com` or your GHES host) only, with `GITHUB_TOKEN`                                                                                                                                                                                    | The token to any other host; the Ceviora token                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ceviora-workflows`   | Nothing                                                                                                                                                                                                                                                                                                                   | Everything stays on the machine                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ceviora-credentials` | Nothing                                                                                                                                                                                                                                                                                                                   | Everything stays on the machine                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ceviora-vendors`     | Nothing                                                                                                                                                                                                                                                                                                                   | Everything stays on the machine                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ceviora-replay`      | Read-only GitHub API requests (run list, jobs, workflow and lockfile contents) to `GITHUB_API_URL` only, with your `GITHUB_TOKEN`; nothing to Ceviora                                                                                                                                                                     | Logs, secret values, hashes of values, actor logins; the token to any other host; the collection and card files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

This version has no telemetry and no built-in Ceviora server address. `ceviora-check` sends only to the `CEVIORA_URL` you set, with your `CEVIORA_TOKEN` (it stops when either is not set), and `ceviora-issues` and `ceviora-replay` talk only to the GitHub API at `GITHUB_API_URL` (`https://api.github.com` when it is not set), with your `GITHUB_TOKEN`; GitHub sees the user agent `ceviora-issues` or `ceviora-replay`. No command sends anything to the Ceviora project or its maintainers. The only other program any command starts is your local `git`, which `ceviora-credentials` runs with fixed arguments and no shell to list the files and read the history; git's lazy fetch is turned off (`GIT_NO_LAZY_FETCH=1`), so it makes no network call.

`ceviora-check --dry-run` prints the request body so you can see it before anything leaves the machine.

Which npm packages count as private:

- `package-lock.json` and the `yarn.lock` of yarn 1 record where each package came from (`resolved`): only tarballs of the public registry, or of a `--registry-mirror`, are sent. An entry of `package-lock.json` without `resolved` (npm writes none with `omit-lockfile-registry-resolved`, and for a package that comes inside the tarball of another) is taken to come from the default registry: when that registry is private, it is counted, not sent.
- `pnpm-lock.yaml` and the `yarn.lock` of yarn 3 and 4 record no registry, so the registry settings of the machine the check runs on decide. The packages of a scope with a private registry are not sent, and with a private default registry the check stops (exit 2) until `--registry-mirror` says that the registry mirrors public npm.
- Read for npm, pnpm and yarn 1: `.npmrc` in the working directory, next to the lockfile and in `$HOME`, the file that `NPM_CONFIG_USERCONFIG` names (`actions/setup-node` writes one for `registry-url`; a path with a `${VARIABLE}` left in it is an error), and the variables `npm_config_registry` and `npm_config_@scope:registry`. For yarn 3 and 4: `.yarnrc.yml`, as described above.
- Not read: `registries` in `pnpm-workspace.yaml`, pnpm's global `config.yaml`, `pnpm_config_*` variables, npm's global `npmrc` (`$PREFIX/etc/npmrc`, `NPM_CONFIG_GLOBALCONFIG`), and what was set only on the machine that wrote the lockfile. A private scope that is set only there **is sent**, by name and version: pass `--exclude-scope @scope` for it. A private default registry that is set only there is not seen either, and `--exclude-scope` does not cover packages without a scope: set `npm_config_registry` (for yarn 3 and 4 `YARN_NPM_REGISTRY_SERVER`) to that registry, and they are not sent.
- A package that comes inside the tarball of a private package is not told apart from one inside a public tarball, and is sent when the default registry is public.

`--registry-mirror <url>` declares a mirror of public npm.

## GitHub Actions example

### Without a server

Two checks that send nothing and need no secret. Replace each `<40-character commit SHA>` with a commit you have reviewed. The integrity is the one of the version in `CEVIORA_CLI_VERSION`: check that it is the value in the [release notes](https://github.com/ceviora/ceviora/releases). The example still names 0.2.3, which misses some private keys (see [Try it](#try-it)): use 0.2.4 or later, with its integrity from the release notes.

```yaml
name: ceviora
on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

env:
  CEVIORA_CLI_VERSION: '0.2.3'
  CEVIORA_CLI_INTEGRITY: 'sha512-W27rt9dPyZsnn/kJ/Ca7niAZLCMr/pUmv9aLRoOgENBeWWMrL6hnaxJlQXcy03d1gakEcI55uzpOSl4uBOn7vg=='

jobs:
  ceviora:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<40-character commit SHA> # vX.Y.Z
        with:
          persist-credentials: false
      - uses: actions/setup-node@<40-character commit SHA> # vX.Y.Z
        with:
          node-version: '24'
      - name: Install the CLI (pinned, byte-checked, no install scripts)
        run: |
          set -euo pipefail
          dir="$RUNNER_TEMP/ceviora"
          mkdir -p "$dir"
          cd "$dir"
          npm pack "@ceviora/cli@${CEVIORA_CLI_VERSION}" --json --ignore-scripts --registry=https://registry.npmjs.org/ > pack.json
          set -- ./*.tgz
          [ "$#" -eq 1 ] || { echo "expected exactly one tarball" >&2; exit 1; }
          actual="sha512-$(openssl dgst -sha512 -binary "$1" | base64 -w0)"
          if [ "$actual" != "$CEVIORA_CLI_INTEGRITY" ]; then
            echo "integrity mismatch for @ceviora/cli@${CEVIORA_CLI_VERSION}" >&2
            exit 1
          fi
          npm install --prefix "$dir" --ignore-scripts --no-save --no-audit --no-fund --registry=https://registry.npmjs.org/ "$1"
      - name: Workflow audit
        run: '"$RUNNER_TEMP/ceviora/node_modules/.bin/ceviora-workflows" --fail-on high'
      - name: Committed secrets
        if: ${{ !cancelled() }}
        run: '"$RUNNER_TEMP/ceviora/node_modules/.bin/ceviora-credentials"'
```

### With a Ceviora server

This one adds the dependency check, and GitHub Issues for what is found. It still names 0.2.3 as well, which misses some private keys: use 0.2.4 or later, with its integrity from the release notes.

Rules this example follows:

- Every action is pinned to a full commit SHA (a tag can be moved). Replace the placeholders below with the SHAs you have reviewed.
- The workflow's default is `permissions: {contents: read}`. Only the Issue job gets `issues: write`, and it does not check out the repository. The job that runs on your code and holds the Ceviora token has no write access.
- `persist-credentials: false`: the checkout does not leave a token in `.git/config`.
- `pull_request`, not `pull_request_target`: a fork's PR gets no secrets, and the Ceviora token is only used when the PR comes from the same repository.
- Issues are synchronized only on a push to the default branch and on a schedule (the `issues` job is skipped for pull requests). Findings reach it as an artifact.
- The CLI is installed outside the checkout (`$RUNNER_TEMP/ceviora`), with `--ignore-scripts`, from the public registry named explicitly, at an exact version. The tarball that was downloaded is hashed and compared before anything is installed, and the CLI is run from that directory without `npx`.

```yaml
name: ceviora
on:
  push:
    branches: [main] # your default branch
  pull_request:
  schedule:
    - cron: '17 3 * * *'

permissions:
  contents: read

env:
  CEVIORA_CLI_VERSION: '0.2.3'
  # recorded when you reviewed that version (release notes, or computed from a tarball you inspected)
  CEVIORA_CLI_INTEGRITY: 'sha512-W27rt9dPyZsnn/kJ/Ca7niAZLCMr/pUmv9aLRoOgENBeWWMrL6hnaxJlQXcy03d1gakEcI55uzpOSl4uBOn7vg=='

jobs:
  ceviora:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<40-character commit SHA> # vX.Y.Z
        with:
          persist-credentials: false
          fetch-depth: 0 # only needed for ceviora-credentials --history

      - uses: actions/setup-node@<40-character commit SHA> # vX.Y.Z
        with:
          node-version: '24'

      - name: Install the CLI (pinned, byte-checked, no install scripts)
        run: |
          set -euo pipefail
          dir="$RUNNER_TEMP/ceviora"
          mkdir -p "$dir"
          cd "$dir"
          npm pack "@ceviora/cli@${CEVIORA_CLI_VERSION}" --json --ignore-scripts --registry=https://registry.npmjs.org/ > pack.json
          set -- ./*.tgz
          [ "$#" -eq 1 ] || { echo "expected exactly one tarball" >&2; exit 1; }
          actual="sha512-$(openssl dgst -sha512 -binary "$1" | base64 -w0)"
          if [ "$actual" != "$CEVIORA_CLI_INTEGRITY" ]; then
            echo "integrity mismatch for @ceviora/cli@${CEVIORA_CLI_VERSION}" >&2
            exit 1
          fi
          npm install --prefix "$dir" --ignore-scripts --no-save --no-audit --no-fund --registry=https://registry.npmjs.org/ "$1"

      - name: Workflow audit (local, sends nothing)
        run: '"$RUNNER_TEMP/ceviora/node_modules/.bin/ceviora-workflows" --format json --out workflows-findings.json --fail-on high'

      - name: Dependency check
        # Not for a fork's PR: it has no secrets, and the token must not be handed to it.
        # It runs even when the workflow audit above failed: one finding must not skip the other check.
        if: ${{ !cancelled() && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) }}
        env:
          CEVIORA_URL: ${{ vars.CEVIORA_URL }}
          CEVIORA_TOKEN: ${{ secrets.CEVIORA_TOKEN }}
        run: '"$RUNNER_TEMP/ceviora/node_modules/.bin/ceviora-check" --findings-out dependencies-findings.json'

      - name: Hand the findings to the Issue job
        if: always() && github.event_name != 'pull_request'
        uses: actions/upload-artifact@<40-character commit SHA> # vX.Y.Z
        with:
          name: ceviora-findings
          path: |
            workflows-findings.json
            dependencies-findings.json
          if-no-files-found: ignore
          retention-days: 1

  issues:
    # Only the default branch (push / schedule). Pull requests never create Issues.
    needs: ceviora
    if: ${{ !cancelled() && github.event_name != 'pull_request' }}
    runs-on: ubuntu-latest
    permissions:
      contents: read
      issues: write # the only job that can write; it does not check out the repository
    steps:
      - uses: actions/setup-node@<40-character commit SHA> # vX.Y.Z
        with:
          node-version: '24'

      - name: Install the CLI (pinned, byte-checked, no install scripts)
        run: |
          set -euo pipefail
          dir="$RUNNER_TEMP/ceviora"
          mkdir -p "$dir"
          cd "$dir"
          npm pack "@ceviora/cli@${CEVIORA_CLI_VERSION}" --json --ignore-scripts --registry=https://registry.npmjs.org/ > pack.json
          set -- ./*.tgz
          [ "$#" -eq 1 ] || { echo "expected exactly one tarball" >&2; exit 1; }
          actual="sha512-$(openssl dgst -sha512 -binary "$1" | base64 -w0)"
          if [ "$actual" != "$CEVIORA_CLI_INTEGRITY" ]; then
            echo "integrity mismatch for @ceviora/cli@${CEVIORA_CLI_VERSION}" >&2
            exit 1
          fi
          npm install --prefix "$dir" --ignore-scripts --no-save --no-audit --no-fund --registry=https://registry.npmjs.org/ "$1"

      - uses: actions/download-artifact@<40-character commit SHA> # vX.Y.Z
        continue-on-error: true # no artifact when the first job produced no findings file
        with:
          name: ceviora-findings
          path: findings

      - name: Sync Issues
        env:
          GITHUB_TOKEN: ${{ github.token }}
        run: |
          cli="$RUNNER_TEMP/ceviora/node_modules/.bin/ceviora-issues"
          [ -f findings/workflows-findings.json ] && "$cli" sync --input findings/workflows-findings.json --source workflows || true
          [ -f findings/dependencies-findings.json ] && "$cli" sync --input findings/dependencies-findings.json --source dependencies || true
```

Notes:

- **Public repositories: no Issues are created.** An Issue in a public repository is public, and findings of this kind (a compromised dependency, a risky workflow) should not be announced before they are fixed. `ceviora-issues` checks this from the GitHub API and logs only counts. Pass `--allow-public` only if you really want public Issues.
- `--bot-login <login>` is needed when Issues are created by someone other than `github-actions[bot]` (a GitHub App or another token). Without it, `ceviora-issues` does not recognise its own Issues and does not update or close them.
- The `ceviora-check` step is the one that gates a merge (exit codes above). The Issue sync never changes a job's result.
- This package has no `scripts` and no dependencies, so `--ignore-scripts` costs nothing; it also covers a later version that might add one by mistake.
- **Public repositories: the Actions log is public too.** Anything a command prints is readable by everyone, and so is an uploaded artifact. Pass `--public` to `ceviora-credentials` (counts and rule ids only; it refuses `--show-details` and SARIF) and to `ceviora-workflows` (self-hosted runners are rated high instead of medium; the findings it prints are about files that are already public). Do not run `ceviora-credentials --show-details` in CI of a public repository.

## Pinning

An install instruction should name a version **and** its integrity, so that a later republish or a registry-side change is noticed. Compare the integrity of the tarball you downloaded (`npm pack`, then `openssl dgst -sha512 -binary <tgz> | openssl base64 -A`, as in the Install section) with the recorded value. The registry's own `npm view ... dist.integrity` is only metadata about the tarball, and does not prove that the bytes you received match it.

Releases are published from GitHub Actions with npm provenance, except the very first one: npm lets Trusted Publishing be set up only for a package that exists. That version is deprecated; use a later one. To check the provenance, `npm view @ceviora/cli@<version> dist.attestations` must be non-empty (a package without attestations is not an error for npm itself), and `npm audit signatures` in a project that has installed the package should report verified attestations, or see the package page of the registry. The release procedure is `docs/runbooks/cli-publish.md` in the repository.

## License

MIT. `dist/LICENSE.yaml` is the license (ISC) of the bundled `yaml` package, which is the only third-party code in this package.

The names of other companies and projects may be trademarks of their owners. Ceviora is not affiliated with them.
