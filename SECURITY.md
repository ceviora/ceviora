English | [日本語](./SECURITY.ja.md)

# Security Policy

Ceviora is a security monitoring platform, so we take reports about its own security seriously.

## Reporting a vulnerability

Please report vulnerabilities **privately**, through GitHub's private vulnerability reporting: [report a vulnerability](https://github.com/ceviora/ceviora/security/advisories/new), or open the **Security** tab of this repository and choose **Report a vulnerability** (a GitHub Security Advisory draft). Do not open a public issue, pull request or discussion for a vulnerability, and do not post details elsewhere before a fix is available.

If you do not see **Report a vulnerability**, private reporting is not enabled on the repository you are looking at. Open a **Security contact request** issue (keep the title generic; the form has no field for details), and the maintainers will arrange a private channel.

Include, as far as you can:

- the affected component (a route, a module, the CLI) and the version or commit,
- steps to reproduce, and the impact you expect,
- whether you have seen it exploited.

Do not include real credentials or personal data of other people in a report.

## What to expect

- We acknowledge a report within a few working days, and keep you informed while we assess it.
- We fix confirmed vulnerabilities as quickly as we can, and publish a GitHub Security Advisory when the fix is available. We credit reporters who want to be credited.
- This is an open source project maintained on a best-effort basis; there is no bounty program.

## Supported versions

Only the latest commit on the default branch and the latest release receive security fixes.

## Scope

In scope: the application code and its configuration in this repository (for example `app/`, `lib/`, `contexts/`, `hooks/`, `proxy.ts`, `server.ts`, `worker.ts`, `next.config.mjs`, `config/`, `prisma/` and `scripts/`), the CLI (`cli/`), the Docker and compose files, and the CI configuration in this repository.

Out of scope: findings that need a privileged position the product already gives an administrator, denial of service by sending very large volumes of traffic, and vulnerabilities in third-party services or dependencies that have no reachable path in Ceviora (report those upstream).
