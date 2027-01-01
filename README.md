English | [日本語](./README.ja.md)

# Ceviora

**A dependency was compromised. Which secrets should you rotate?**

Ceviora goes through your GitHub Actions history and lists the runs that may be affected by a compromised package or action, and the secrets their jobs used. It is open source (MIT), runs on your computer, and needs no Ceviora account.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![CI](https://github.com/ceviora/ceviora/actions/workflows/ci.yml/badge.svg)](https://github.com/ceviora/ceviora/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@ceviora/cli.svg)](https://www.npmjs.com/package/@ceviora/cli)

## What you get

The demo looks at a made-up repository after a real compromise, that of the npm package tensorlake 0.5.144 (October 2026). 3 runs checked, 2 may be affected:

```text
Before you revoke a token, follow the order of the steps in the card below: this malware deletes the home
directory when a GitHub token that it stole stops working.

Answer:
  To be rotated (an affected job used it, not updated since): NPM_TOKEN
  Consider too, to be safe (no affected job refers to it; upper bound, not updated since): DOCS_TOKEN
  Already updated after the incident: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
```

These secrets were within reach. That does not prove that one leaked, and Ceviora revokes and replaces nothing by itself.

<details>
<summary>The card behind it: runs, jobs, and the steps in order (excerpt)</summary>

```text
Runs: 3 collected, 2 affected, 0 to check by hand
  [affected] run 1001 .github/workflows/build.yml (push) aaaaaaaaaa 2026-10-08T01:30:00.000Z
      job build: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
  [affected] run 1002 .github/workflows/release.yml (push) aaaaaaaaaa 2026-10-08T02:20:00.000Z
      job publish: NPM_TOKEN

Secrets in scope, referenced (certain): AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, NPM_TOKEN
Secrets in scope, could have been read (upper bound): DOCS_TOKEN

Revoke, in this order (nothing is revoked automatically):
  1. Stop new CI runs and installs from the affected repositories until the affected versions are gone from the lockfile and the CI cache.
  2. Do not revoke a GitHub token yet. Take the machine off the network, then stop and remove gh-token-monitor (Linux: the systemd user service gh-token-monitor.service, ~/.config/gh-token-monitor and ~/.local/bin/gh-token-monitor.sh; macOS: ~/Library/LaunchAgents/com.user.gh-token-monitor.plist; Windows: the scheduled task gh-token-monitor and %LOCALAPPDATA%\gh-token-monitor): it deletes the home directory when a GitHub token it stole stops working. Revoke the tokens from another machine after that. https://github.com/tensorlakeai/tensorlake/security/advisories/GHSA-8g63-53c9-65j2
  3. Take tensorlake 0.5.143 or 0.5.145, the versions the advisory names, and rebuild the lockfile and the CI cache.

Check that it is done:
  - secret AWS_ACCESS_KEY_ID (certain): updated on GitHub 2026-10-09T08:00:00.000Z
  - secret AWS_SECRET_ACCESS_KEY (certain): updated on GitHub 2026-10-09T08:00:00.000Z
  - secret NPM_TOKEN (certain): NOT updated since 2026-05-02T08:00:00.000Z
  - secret DOCS_TOKEN (possible): NOT updated since 2026-05-02T08:00:00.000Z
```

After step 2, begin to revoke and rotate from another machine: do not wait for the lockfile, or for the machine to be rebuilt (a later step of the full card).

</details>

## Try it

The demo needs no token and uses no network; only the install downloads the package, from npm. In a new, empty directory, with the latest release of [Node.js](https://nodejs.org/) 22, 24 or 26:

```sh
npm install --prefix ./ceviora-cli --ignore-scripts \
  --registry=https://registry.npmjs.org/ @ceviora/cli@0.2.4 \
  && ./ceviora-cli/node_modules/.bin/ceviora-replay demo
```

See the same case as a chart at [ceviora.regalia-jp.io](https://ceviora.regalia-jp.io).

## Check your own repository

After a breach, set `GITHUB_TOKEN` to a [read-only token](./docs/after-a-breach.md) for the repository, and name one of the [included incidents](./cli/incidents) or a definition of your own. In the same directory:

```sh
./ceviora-cli/node_modules/.bin/ceviora-replay collect --incident tensorlake-2026-10 --repo owner/name --out collection.json
./ceviora-cli/node_modules/.bin/ceviora-replay card --incident tensorlake-2026-10 --collection collection.json
```

Do it soon: GitHub keeps the run history for 90 days by default. To see which secrets were updated since, and which others could have been read, add a list of your secrets with `--inventory`. For a public repository, or in CI, the card shows counts instead of names: add `--show-names` to see the names. The card has the form of the one folded above; the `Answer:` lines are printed by the demo only. [After a breach](./docs/after-a-breach.md) has each step.

Before one, find risky workflow settings and committed secrets. Both commands send nothing:

```sh
./ceviora-cli/node_modules/.bin/ceviora-workflows --dir /path/to/repo/.github/workflows
./ceviora-cli/node_modules/.bin/ceviora-credentials --path /path/to/repo
```

## What it reads, and what it cannot tell

- `ceviora-replay` sends read-only requests to the GitHub API, and nothing to us. It reads the names of secrets, never a value. There is no telemetry. [What each command sends](./cli/README.md#what-is-sent-and-what-is-not)
- Its files stay on your disk. They hold secret names and your workflows: keep them out of the repository.
- "Updated on GitHub" does not mean that the old value stopped working. Revoke it at the service that issued it.
- No affected run does not mean no impact: it covers GitHub Actions, the lockfiles of npm, pnpm and yarn, and the versions or actions that the definition names.
- For CI and daily use, [check the package against its recorded integrity](./cli/README.md#install).
- `ceviora-check` knows a compromised package once the public [OSV](https://osv.dev/) database lists it, and does not match a compromised action. [All known limitations](./docs/limitations.md)

## All the tools

Dependency alerts tell you that a package is compromised. `ceviora-replay` answers what comes next: what could it reach in your CI?

| You want to                                                 | Use                   | Server needed |
| ----------------------------------------------------------- | --------------------- | ------------- |
| Know which secrets to replace after a breach                | `ceviora-replay`      | No            |
| Find risky settings in your workflows                       | `ceviora-workflows`   | No            |
| Find secrets committed to a repository                      | `ceviora-credentials` | No            |
| Stop CI when a dependency is known as compromised           | `ceviora-check`       | Yes           |
| Hear about breaches at your SaaS vendors (off until set up) | Dashboard             | Yes           |

## Run the server

The dashboard and `ceviora-check` need a server of your own. To see it with sample data, with Git and Docker (tested on Linux; not tried on macOS and WSL yet):

```sh
git clone https://github.com/ceviora/ceviora && cd ceviora && ./ceviora demo
```

![The overview of the demo: what is compromised in each project, and what to do next](./docs/images/overview.en.png)

Open it in Chrome, Edge or Firefox: Safari may not keep the login on `http://localhost`. Stop the demo with `./ceviora demo --stop`, and delete it with `./ceviora demo --reset`. To set up a real one, in the cloned directory:

```sh
./ceviora setup
```

| To                       | Command                                      |
| ------------------------ | -------------------------------------------- |
| Start it the first time  | `./ceviora setup`                            |
| Stop it (the data stays) | `docker compose -f docker-compose.yml down`  |
| Start it again           | `docker compose -f docker-compose.yml up -d` |

Run `./ceviora setup` only once. The first download of vulnerability data takes about 3 hours or more; until then the check answers `stale`. CI needs an https address of the server that its runners can reach. After a reboot, a server that was running comes back by itself once Docker is running. The dashboard has no two-factor login yet: do not put it on the open internet without another layer in front. Next: [the server guide](./docs/docker.md), [connect GitHub](./docs/github-app.md) to fill the dashboard, and [add the check to CI](./cli/README.md#github-actions-example).

## More

- [CLI guide](./cli/README.md), [server guide](./docs/docker.md), [privacy notes for operators](./docs/operator-privacy.md), [develop Ceviora](./docs/development.md), [design decisions](./docs/adr/)
- [Contributing](./CONTRIBUTING.md), [reporting a vulnerability](./SECURITY.md), [changes](./CHANGELOG.md)
- Contact: ask in [Discussions](https://github.com/ceviora/ceviora/discussions), report a bug in an [issue](https://github.com/ceviora/ceviora/issues/new/choose), or write to ceviora@regalia-jp.io.
- Star [the repository](https://github.com/ceviora/ceviora) to find it again, or watch its releases: new incident definitions come with new versions.
- License: [MIT](./LICENSE). [Third-party notices](./THIRD_PARTY_NOTICES.md). The name and the logos are [trademarks](./TRADEMARK.md).
