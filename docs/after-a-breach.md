English | [日本語](./after-a-breach.ja.md)

# After a breach: which secrets to rotate

When a dependency or a GitHub Action turns out to be compromised, an advisory tells you whether you were affected. It does not tell you which of your secrets were within reach. `ceviora-replay` works that out from your own GitHub Actions history:

- which runs used the compromised version or action while it was live
- which secret **names** those jobs used (it never reads a value)
- the steps to revoke, in order, and whether each secret was updated since
- which runs it cannot judge, listed for you to check instead of left out

The commands are in `./ceviora-cli/node_modules/.bin/` if you ran the first line of the [README](../README.md#try-it). `--inputs` shows the data of the demo without the answer, so you can work it out by hand first:

```sh
ceviora-replay demo --inputs
ceviora-replay demo
```

The card shows what was within reach. It does not prove that a secret leaked, and it revokes nothing.

Then try your own repository as a drill: what would you have to rotate if an action you use had been compromised last week? Copy [`drill-template.json`](../cli/incidents/drill-template.json) to `my-drill.json`, and set its period and its action to ones your repository really ran. Set `GITHUB_TOKEN` to a fine-grained token for that repository with read access to Actions, Contents and Metadata, and nothing else.

```sh
ceviora-replay collect --incident my-drill.json --repo owner/name --out ../collection.json
ceviora-replay card --collection ../collection.json --incident my-drill.json --out ../ceviora-card
```

In a real incident you run the same two commands with a definition of that incident. **Do it soon:** GitHub keeps workflow runs for a limited time, 90 days by default (at most 90 days for a public repository and 400 for a private one), and a card that finds no run older than the incident says it is incomplete. Keep these files out of the repository and do not share them: they hold your secret names, and the collection your workflows too.

Part of a card, for a made-up private repository and the compromise of the npm package tensorlake 0.5.144 (October 2026). It was given `--inventory`, a file of secret names and update times in [this form](../cli/README.md#ceviora-replay), which an administrator makes. For a public repository, or in CI, the card shows counts instead of names unless you pass `--show-names`.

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

What to know before you rely on it:

- It covers GitHub Actions only, and for packages the npm lockfiles only (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`).
- 49 incident definitions are included ([`cli/incidents`](../cli/incidents)): 48 for compromises of 2026, and one for tj-actions/changed-files of March 2025. They are not every incident of that time. For 24 of them the list of versions may not be complete: a card made with one is always incomplete (exit 2), and "0 affected" does not mean that you were not. Each definition is reference information, with its sources and what could not be verified. The table of all definitions is in [Incident definitions](./incident-definitions.md). For some packages no statement of the owner was found; the list then rests on OSV and the npm registry, and the definition says so. A definition describes an attack on the packages, not a fault of their owners. If one is wrong, [open an issue](https://github.com/ceviora/ceviora/issues). For another incident you write the definition from the template.
- It lists GitHub secrets only, not credentials a job got another way (OIDC, the disk of a self-hosted runner, an external vault).
- "Updated on GitHub" means that the secret was updated there, not that the old value was revoked. Confirm that at the service that issued it.
- It cannot see what a JavaScript or Docker action has inside it.
- It uses your token on your machine, sends nothing to a Ceviora server, and revokes nothing.

The details are in [`cli/README.md`](../cli/README.md#ceviora-replay).

## What else it does

The rest of Ceviora is there to tell you that something was compromised, and to leave less within reach when it happens:

1. **Compromised dependency check in CI.** Fails the CI job when a lockfile resolves a package version that is known to be compromised (OSV sync, re-matching when new advisories arrive, notifications). The CLI is `ceviora-check`. It reads `pnpm-lock.yaml`, `package-lock.json` and `yarn.lock` (npm), `uv.lock` and `poetry.lock` (PyPI) and `Cargo.lock` (crates.io); the GitHub App reads one of them per repository, in its root, for at most 50 repositories per installation. The advisory sync covers npm by default; set `OSV_SYNC_ECOSYSTEMS` (a comma-separated list, for example `npm,pypi`; the key for Rust is `crates.io`) to add the others.
2. **SaaS vendor breach notices.** Ingests security news feeds (RSS and Atom), turns vendor incidents into notices for the vendors your team uses, and notifies the team. Off until you turn it on: see [the server guide](./docker.md#turn-on-the-vendor-notices).
3. **CI configuration audit.** The CLI `ceviora-workflows` audits `.github/workflows` for risky settings. It runs on your machine and talks to nothing.
4. **Secret detection.** The CLI `ceviora-credentials` scans a repository (and optionally its history) for committed secrets. It runs on your machine and talks to nothing.

The npm package is `@ceviora/cli` and nothing else. Do not run a name without the scope, such as `npx ceviora-check`: anybody can publish a package under such a name, and it would run with your tokens. Install the CLI as the Install section of [`cli/README.md`](../cli/README.md) shows, outside the repository you check.

Notifications appear in the app (it is told through Socket.IO). Of these, only three are also sent by email: a compromised dependency, a breach that a vendor announced in its own feed (the Docker Compose setup does not read those feeds), and a suspicious submission (one from a pull request appears in the app only). The email goes to the owners and admins of the team with a verified address. **A vendor breach found in the news and a known vulnerability send no email.** Email can be switched off on the settings screen, except for a suspicious submission. Team invitations and the test message of the settings screen are emails too. Slack and webhook destinations can be saved and tested, and incidents are sent to them when the operator turns on `EXTERNAL_NOTIFY_ENABLED` (off by default). The dashboard has an inbox for findings that need action, project and token management, vendor subscriptions and notification settings.
