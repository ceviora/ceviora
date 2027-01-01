English | [日本語](./README.ja.md)

# Ceviora

**A package or a GitHub Action you use was compromised. Which of your secrets do you have to replace?**

Ceviora looks through your GitHub Actions history and answers that. It is open source (MIT), runs on your computer, and needs no Ceviora account.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![CI](https://github.com/ceviora/ceviora/actions/workflows/ci.yml/badge.svg)](https://github.com/ceviora/ceviora/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@ceviora/cli.svg)](https://www.npmjs.com/package/@ceviora/cli)

## Try it

In a new, empty directory, with [Node.js](https://nodejs.org/) 22, 24 or 26 (the latest release of each):

```sh
npm install --prefix ./ceviora-cli --ignore-scripts --registry=https://registry.npmjs.org/ @ceviora/cli@0.2.4 && ./ceviora-cli/node_modules/.bin/ceviora-replay demo
```

You see the answer for a made-up repository. The demo sends nothing and needs no token.
See the same case as a chart at [ceviora.regalia-jp.io](https://ceviora.regalia-jp.io).

To see the dashboard with sample data, with Git and Docker (tested on Linux; written for macOS and WSL too, but not tried there yet):

```sh
git clone https://github.com/ceviora/ceviora && cd ceviora && ./ceviora demo
```

![The overview of the demo: what is compromised in each project, and what to do next](./docs/images/overview.en.png)

Open it in Chrome, Edge or Firefox: Safari may not keep the login on `http://localhost`. Stop the demo with `./ceviora demo --stop`, start it again with `./ceviora demo`, and delete it with `./ceviora demo --reset`.

## What it does

| You want to                                                 | Use                   | Server needed |
| ----------------------------------------------------------- | --------------------- | ------------- |
| Know which secrets to replace after a breach                | `ceviora-replay`      | No            |
| Find risky settings in your workflows                       | `ceviora-workflows`   | No            |
| Find secrets committed to a repository                      | `ceviora-credentials` | No            |
| Stop CI when a dependency is known as compromised           | `ceviora-check`       | Yes           |
| Hear about breaches at your SaaS vendors (off until set up) | Dashboard             | Yes           |

## Check your own repository

In the directory where you installed the CLI:

```sh
./ceviora-cli/node_modules/.bin/ceviora-workflows --dir /path/to/repo/.github/workflows
./ceviora-cli/node_modules/.bin/ceviora-credentials --path /path/to/repo
```

Both run on your computer and send nothing.

After a breach, `ceviora-replay` reads your GitHub Actions history from the GitHub API, with a [read-only token](./docs/after-a-breach.md) that you create, and gives you a list like this:

<details>
<summary>Example output (excerpt)</summary>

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

</details>

[After a breach](./docs/after-a-breach.md) shows how to make it for your repository. To add the checks to CI, see [the CLI guide](./cli/README.md#github-actions-example).

## Run the server

In the cloned directory, with Docker:

```sh
./ceviora setup
```

It asks a few questions, in English or Japanese, and starts everything. Then sign in, create a team and a project, issue a token, and run `ceviora-check` [in CI](./cli/README.md#github-actions-example). The first download of vulnerability data takes about 3 hours or more; until then the check answers `stale`. CI needs an https address of the server that its runners can reach. [The server guide](./docs/docker.md) has the requirements, updates and backups.

Start, stop and restart the server from the same directory:

| To                       | Command                                      |
| ------------------------ | -------------------------------------------- |
| Start it the first time  | `./ceviora setup`                            |
| Stop it (the data stays) | `docker compose -f docker-compose.yml down`  |
| Start it again           | `docker compose -f docker-compose.yml up -d` |

Run `./ceviora setup` only once. After you change `.env`, run the last command to apply it, but do not change the database passwords: the database keeps the first ones. After a reboot, a server that was running comes back by itself once Docker is running.

### Connect GitHub to fill the dashboard

Connect GitHub and pick repositories: Ceviora reads their lockfiles after each push to the default branch, and compromised dependencies appear on the dashboard. CI needs no change.

1. Create a GitHub App of your own, with read-only access.
2. Give its key and its values to the server.
3. On the dashboard, open Settings, GitHub integration, and press "Connect GitHub".

[Connect GitHub](./docs/github-app.md) has each step, also for a server that GitHub cannot reach.

### Develop Ceviora

To work on Ceviora itself:

```sh
pnpm install
```

Then follow [Develop Ceviora](./docs/development.md).

## Good to know

- Ceviora does not prove that a secret leaked, and it replaces nothing by itself. It tells you what was within reach.
- It knows a compromised package once the public [OSV](https://osv.dev/) database lists it. It does not detect a compromised GitHub Action by itself: for a new incident you write a [short definition](./docs/after-a-breach.md).
- The dashboard has no two-factor login yet. Do not put it on the open internet without another layer in front.

[All known limitations](./docs/limitations.md)

## More

- [CLI guide](./cli/README.md), [server guide](./docs/docker.md), [privacy notes for operators](./docs/operator-privacy.md), [design decisions](./docs/adr/)
- [Contributing](./CONTRIBUTING.md), [reporting a vulnerability](./SECURITY.md), [changes](./CHANGELOG.md)
- Contact: ask in [Discussions](https://github.com/ceviora/ceviora/discussions), report a bug in an [issue](https://github.com/ceviora/ceviora/issues/new/choose), or write to ceviora@regalia-jp.io.
- License: [MIT](./LICENSE). [Third-party notices](./THIRD_PARTY_NOTICES.md). The name and the logos are [trademarks](./TRADEMARK.md).
