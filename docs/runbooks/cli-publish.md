English | [日本語](./cli-publish.ja.md)

# Runbook: publish `@ceviora/cli` to npm with provenance

Scope: `cli/` (bins: `ceviora-check` / `ceviora-issues` / `ceviora-workflows` / `ceviora-credentials` / `ceviora-vendors` / `ceviora-replay`).

Publishing is done from a GitHub Release of the public repo by the workflow `.github/workflows/publish.yml` (the source of truth; in the private repo, `oss/overlay/.github/workflows/publish.yml` is placed in this location by the snapshot). Do not run `npm publish` from a local machine (the first version is the only exception, section 0, item 5; provenance can only be attached through the OIDC of GitHub Actions, and a long-lived token would be left on the local machine). The approval of the environment is given by a person (the release owner) on the GitHub screen.

On macOS or with zsh: the blocks below have comments, which an interactive zsh does not take. Run `setopt interactive_comments` once in the terminal first.

## 0. Before publishing (do not publish until every item is met)

1. **Final confirmation of the publication.** Even when permission to publish has been given, confirm once more right before creating the Release.
2. **Check the name (scope).** The name is `@ceviora/cli` (decided 2026-12-23).
   - `npm view @ceviora/cli` returns 404, and we can create or already own the npm organization `ceviora` (`npm org ls ceviora`). If we cannot get it, change the name (replace `name` in `cli/package.json`, `cli/package.json` in the overlay, the README, this runbook, and `@ceviora/` in the tests).
   - The names without the scope (`ceviora`, `ceviora-cli` and those of `bin` in `cli/package.json`) are not reserved (ADR-0030, section 5, item 8). Before and after publishing, check that `npm view <name> name` answers E404 for each. A package that exists does not stop the release: look at what it does, report harmful code to npm as malware, add the name to the warning of the README, and record it. A package that is only confusingly named may stay (npm asks for a registered trademark), so the warning is then the main protection.
   - The names were checked against trademark databases on 2026-12-14. This is not a legal guarantee; check again if the name changes.
3. **Copyright holder of the licence.** `cli/LICENSE` and the `LICENSE` at the repository root are both MIT, and the copyright holder is `Ceviora contributors`. Before publishing, check that these two notices match (the years may differ).
4. **Prerequisite of provenance.** npm provenance must be issued from a public repository, on a GitHub-hosted runner. If the repository stays private, no provenance is attached and `npm publish --provenance` fails.
5. **Permissions and tag protection on the npm side, and the first version.**
   - **2FA is enforced** for the npm organization `ceviora`, and every maintainer has 2FA enabled (`npm org ls ceviora`, `npm access list collaborators @ceviora/cli`). Keep the number of maintainers to a minimum.
   - **Never rename or delete the GitHub organization `ceviora` or the npm organization `ceviora`.** The CI example on the Setup tab checks out `ceviora/ceviora` and then runs it with a project token: once the name is free, whoever registers it could receive the tokens.
   - Register the Trusted Publisher (npmjs.com > package > Settings > Trusted Publisher, with the public repo, the workflow file name `publish.yml`, and the environment `npm-publish`). After you have confirmed that it works, set the package's Publishing access to **"Require two-factor authentication and disallow tokens"**. This leaves no publishing path other than the OIDC of the workflow.
   - **The path for publishing the first version.** A Trusted Publisher cannot be registered for a package that does not exist on npm yet (decided 2026-12-23: this is accepted), so one bootstrap version, `0.0.1`, is published by hand on the day of the first push; the second version is `0.1.0`. If the workflow fails that day, fix the cause in private and make a new snapshot: a later day is fine, a tarball that `publish.yml` did not build is not. It is the only exception to "do not run `npm publish` from a local machine".
     1. On the release commit of the public repo, run `publish.yml` by hand (`workflow_dispatch`: it builds and tests, and publishes nothing). Download its tarball artifact and check that the sha512 is the `integrity` of the job summary and that the file is `ceviora-cli-0.0.1.tgz`.
     2. In an empty directory with only that tarball, `npm login` (interactive, with 2FA), then `npm publish ./<tgz> --access public --ignore-scripts --provenance=false`. The last option is needed: `publishConfig` in the package turns provenance on, and outside GitHub Actions npm then fails. Run `npm logout` afterwards. If a token has to be used instead, it can only be limited to the scope (the package does not exist yet): give it the shortest expiry and revoke it right after.
     3. Register the Trusted Publisher and set "disallow tokens".
     4. Publish the second version through OIDC within 2 days of the package's creation (needs npm CLI 11.5.1 or later, Node 22.14.0 or later and `id-token: write`); provenance is attached automatically from then on. Then `npm deprecate` the first version. The usage guide and the release notes name only versions from the second one on. The first version has an empty `dist.attestations`, and that is normal (the exception in section 3, check 2).
   - **Protect the `cli-v*` tags.** With a GitHub tag ruleset (`cli-v*`), restrict who can create, update, and delete them to the release owner, and forbid force push and deletion. For the environment `npm-publish`, set required reviewers and limit deployments to the tag `cli-v*` only.
6. **The list of incidents (a condition for publishing).** If the package list in `cli/incidents/` has a partial definition (`match.partial: true`), the card of `ceviora-replay` is left incomplete. Such a definition is published too (changed on 2026-12-29, ADR-0025), but it must say why its list is partial in `unverified` (`match.partial is true: ...`), which the card prints. The build job of the workflow fails if a partial definition in the packed tarball does not (`scripts/check-cli-tarball.mjs`).
7. **Local checks** (in a worktree):

   ```sh
   pnpm build:cli
   pnpm exec vitest run tests/unit/cli tests/unit/scripts/check-cli-tarball.test.ts
   out="$(mktemp -d)"
   (cd cli && npm pack --pack-destination "$out" --ignore-scripts)   # does not go to the network
   node scripts/check-cli-tarball.mjs "$out"/*.tgz
   ```

   `scripts/check-cli-tarball.mjs` checks that the files are only of the allowed shapes (`LICENSE`, `README.md`, `package.json`, `ceviora-check.mjs`, `bin/*`, `lib/*`, `dist/ceviora-workflows.mjs`, `dist/ceviora-replay.mjs`, `dist/LICENSE.yaml`, `incidents/*.json`), that there are no links, that `LICENSE` and `dist/LICENSE.yaml` exist, that all 6 bins start, and that `incidents/` has no partial definition. Stop and fix whatever shows up here (a partial definition in `incidents` is the condition in item 6).

   It also scans `dist/*.mjs` (the bundles, third-party code included): no `child_process`, no HTTP client or socket module (`http`, `https`, `http2`, `net`, `tls`, `dgram`, `dns`, `undici`), no `WebSocket` or `XMLHttpRequest`, no `process.binding`, no `createRequire` other than the two lines of the build banner, and the name `fetch` only in `ceviora-replay.mjs` (at most one use; it is counted in a TypeScript parse, so an alias, a default parameter or a property key counts too, while a reference built indirectly on purpose (`const g = globalThis; g.fetch`, `"fe" + "tch"`, the banner's `require` under another name (`const q = require; q("net")`), `require("module")._load`) is not found). The count needs typescript (the test job installs it): `--no-fetch-count` leaves it out, as the build job does. A difference from "What is sent, and what is not" in `cli/README.md` means do not publish.

8. `pnpm audit --audit-level=high` and `trivy fs --severity HIGH,CRITICAL .` have not increased from the baseline. `cli/` has no runtime dependencies (`dependencies: {}`). The `yaml` (ISC) that goes into the bundle is pinned by `pnpm-lock.yaml`, and its licence goes into `dist/LICENSE.yaml`.
9. **The articles of the landing page about the same incidents are audited.** An article and its definition state the same facts, and a published version cannot be replaced. Audit both before the push to the public repo, and correct both.

## 1. Versioning

- SemVer. While at 0.x, raise minor for a change of specification (the meaning of exit codes, the shape of `--findings-out`, the server contract `contractVersion`) and patch for a fix. A fix for something the CLI missed, or for an answer that reassured wrongly, is a patch also when more is found or an exit code becomes stricter because of it (users of a range have to get it): write it in the changelog. A change that makes a check looser is minor. 1.0.0 comes after the decision to freeze the exit codes and the server contract.
- The version is defined only by `version` in `cli/package.json` (independent of the app version in the `package.json` at the repository root). The published artifact contains the overlay's `cli/package.json`, so when you raise the version, set `oss/overlay/cli/package.json` to the same version (the export fails and asks the overlay to follow whenever the original `cli/package.json` changes).
- The tag is `cli-v<version>` (for example `cli-v0.1.0`). The workflow checks that the tag's version matches `version` in `cli/package.json`. The same version cannot be published again (npm does not allow it). Warn about a version published by mistake with `npm deprecate` and publish a fixed patch. `npm unpublish` breaks the CI of the people who depend on it, so use it only in an emergency such as a secret getting in (within 72 hours).

## 2. Publication flow

1. **Raise the version in the private repo** (as an ordinary change, `chore(cli): release <version>`). In the same change, move the entries under `[Unreleased]` of `oss/overlay/CHANGELOG.md` to a heading `[<version>]` (the version of `cli/package.json`, no date). Before that, check that `npm view @ceviora/cli version --registry=https://registry.npmjs.org/` is the last version in `scripts/cli-released.json`: if not, the change that follows a release (see 4) was forgotten, unless the newer version was withdrawn (see Rollback): leave a withdrawn version out. Also set the new version where no integrity value is written next to it (`@ceviora/cli@...` and `V=`) in `cli/README.md` (and its copy in `oss/overlay/`) and `cli/docs/guide.ja.md`: this README goes into the npm package, and names its own version. Leave the GitHub Actions examples until after publishing (see 4). Check item 0 above, then merge. For `0.1.0`, merge only after `0.0.1` is on npm: the hand-run workflow builds whatever version is in `cli/package.json`, and a `0.1.0` published by hand would have no provenance for good.
2. **Reflect the snapshot in the public repo** (ADR-0030 §1. Push after checking that the 3 digests match).
3. **Create the GitHub Release in the public repo.** The tag is `cli-v<version>`, and the target is the reflected commit. Do not make it a prerelease (a prerelease is not published).
4. **The workflow runs.** build (build the tarball once from a minimal tree and inspect it with `scripts/check-cli-tarball.mjs`) → test (check the same bytes, inspect them, and run the CLI tests) → publish. The publish job waits for the approval of the environment `npm-publish`. **The release owner gives the approval on the GitHub screen.** Before approving, look at the tarball and the integrity in the job summary.
5. Do **the check after publishing** (3 below) and **the update of the usage guide** (4 below).

The workflow file is the source of truth for the details of the workflow flow, and they are not copied here. A manual run (`workflow_dispatch`) runs only build and test and does not publish (use it as a dry run before the Release).

**A release that failed before publish.** If build or test fails, nothing has been published to npm. Do not move the tag (moving it makes the provenance commit and the tag disagree). Fix the cause in the private repo, raise the version, and publish again with snapshot → Release of a new tag. Do not delete the failed Release; leave it with a note.

## 3. Check after publishing (integrity and provenance)

```sh
V=0.1.0   # the version you published: 0.0.1 the first time, then 0.1.0
npm view @ceviora/cli@$V version dist.integrity dist.tarball dist.attestations   # integrity is sha512-...
```

1. **The integrity is the same as the tarball built in the workflow.** Compare the `integrity` shown in the job summary of the workflow (the output of the build job) with the hash of the **bytes of the tarball actually downloaded** from the registry (`dist.integrity` is metadata, so do not compare only that):

   ```sh
   mkdir "$(mktemp -d)" && cd "$_"
   npm pack "@ceviora/cli@$V" --ignore-scripts --registry=https://registry.npmjs.org/
   echo "sha512-$(openssl dgst -sha512 -binary ./*.tgz | base64 -w0)"   # must match the value in the job summary
   ```

   If they differ, deprecate the version and investigate.

2. **Provenance.** First check explicitly that **an attestation is attached**. `npm view @ceviora/cli@$V dist.attestations` must be **non-empty** (`url` and a `provenance` predicateType are present). If it is empty, no provenance is attached, so stop the publish procedure and investigate (the exception: for the very first version of the package, published by hand as in section 0, item 5, an empty `dist.attestations` is normal; skip this check and the provenance lines of this item for that version, and check from the second version on) (`npm audit signatures` does not fail merely because an attestation is missing, so you would miss it with that alone). Next, in a new empty directory:

   ```sh
   mkdir "$(mktemp -d)" && cd "$_"
   npm init -y >/dev/null
   npm install --ignore-scripts @ceviora/cli@$V
   npm audit signatures        # must print "verified attestations"
   ```

   `npm audit signatures` verifies the registry signatures and the attestations of packages that **have** an attestation. It fails if a signature or the content of an attestation is invalid, but it does not fail for a package without an attestation (only "verified registry signatures" is printed). Also check that the output has a `verified attestations` line. On the npm package page, a provenance badge and links to the source commit and the workflow must appear. The commit must be the same as the commit of the tag.

3. **Contents and startup.** Run `node scripts/check-cli-tarball.mjs <tgz>` on the tarball obtained in 1., and it must return RC 0 (only files of the allowed shapes, no links, a licence present, all 6 bins start). In addition, `package.json` must have no contents under `scripts` and `dependencies`.

## 4. Pinning the usage guide (SHA / integrity)

Do not run the CLI with npx in a guide (ADR-0030, section 5, item 8).

Pin the guide by **version and integrity**. Do not advertise `latest` or a range (`^0.1`).

- First add the published version and its integrity as the last line of `scripts/cli-released.json`: a test then fails until every document names them. Update `CEVIORA_CLI_VERSION` and `CEVIORA_CLI_INTEGRITY` in the GitHub Actions example in `cli/README.md` to the values of the published version. For the integrity, use **the value calculated after publishing from the tarball actually downloaded** (3-1 above: the tgz of `npm pack "@ceviora/cli@<V>"` run through `openssl dgst -sha512 -binary <tgz> | base64 -w0`; it must be the same as the value in the job summary of the workflow). Do not copy `npm view ... dist.integrity` (the registry metadata) as it is. Do not write it by guess before publishing.
- The user-side example compares the hash of the tgz made by `npm pack` in `$RUNNER_TEMP` with `CEVIORA_CLI_INTEGRITY`, and only when they match installs that tgz with `npm install --prefix "$RUNNER_TEMP/ceviora" --ignore-scripts` (it is not installed at the repository root, so that the `.npmrc` and the dependencies of `package.json` are not carried in).
- The action SHAs in the README (`actions/checkout` and so on) stay as placeholders that the user replaces with a SHA they have checked themselves. State in the guide that Ceviora does not guarantee the SHAs.
- The version is also in the "Try it" command of `README.md` and `README.ja.md` (and their copies in `oss/overlay/`): update it after publishing. `cli/README.md` and `cli/docs/guide.ja.md`, its Japanese version, each have two GitHub Actions examples; the other versions in them were updated in the change that raised the version (step 1 of 2). Find them all with `git grep -nE "@ceviora/cli@[0-9]|CEVIORA_CLI_(VERSION|INTEGRITY):|V=[0-9]"`.
- The landing page takes the version, the demo output and the incidents from the published package. After `scripts/cli-released.json` is on main, release the page again (`pnpm landing:release`).
- Every time the version is raised, open a PR that updates the version and integrity in the guide (do not make it a target of Dependabot / Renovate: a person verifies the integrity update).
- The notice to users (the release notes) states the version, the integrity (the value calculated in the form above), the provenance check commands (`npm view ... dist.attestations` and `npm audit signatures`), and the changes.
- When the version fixes something that earlier versions missed, tell their users, after the checks in 3 and with the approval of the release owner: put a note that names the fixed version on top of the release notes of every affected version, and renew the text of `npm deprecate` for all of them, also where an older text names a version that is affected itself. The note comes first: `npm pack`, which the guide uses, does not show a deprecation. In the change that raises the version, name the affected version in front of the GitHub Actions examples of `cli/README.md` and `cli/docs/guide.ja.md`, which still have it; when the examples are updated, take that out again.

## 5. When it fails

| Symptom                                                                                | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `403` / no scope                                                                       | Check the organization and the permissions. If you change the name, item 2 of 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| A provenance error (such as `Unsupported GitHub Actions source repository visibility`) | The repository is private. Item 4 of 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| A duplicate version (`cannot publish over the previously published versions`)          | Raise the version. The same version cannot be published                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| The contents of the tarball are wrong                                                  | Do not publish. Fix `files` in `cli/package.json`, `tests/unit/cli/package.test.ts`, and `ALLOWED` in `scripts/check-cli-tarball.mjs` together, and start over from verify                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| The publish step exits 1 with no output                                                | There are 3 causes: there is a `.npmrc` at the root of the checkout, the number of tgz files in `pack/` is not 1, or the hash of the tarball differs from the output of build. For a `.npmrc`, before deleting it, check by shape only, with the command below the table, whether it has token or key lines (the values are not displayed). If it does, first revoke that token, find out in which commit it got in, then delete the `.npmrc` and redo the release. If the number of tgz files is not 1, check the artifact of the build job and whether `pack/` is committed in the checkout (the tree of the tag). If the hash differs, do not publish and investigate the artifact |
| A wrong version or a version containing a secret was published                         | First revoke the secret in question. `npm deprecate @ceviora/cli@<v> "<reason>"`, then publish a fixed version. Use `npm unpublish` (within 72 hours) only when a secret got in                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

How to check whether the `.npmrc` has token or key lines (it prints only a count and does not display values. If it is 1 or more, that is a target for revocation. However, a line that only references an environment variable, such as `_authToken=${NODE_AUTH_TOKEN}`, contains no value, so no revocation is needed; even then, delete the `.npmrc`. If you cannot state without looking at the values that every line is only a reference, revoke):

```sh
grep -cE '_auth|_password|^[[:space:]]*(key|cert)[[:space:]]*=' .npmrc
```

## Rollback

- Trigger: the CI of users breaks, a secret or an unnecessary file got into the artifact, or the integrity does not match.
- Steps: `npm deprecate`, publish a fixed patch version, and a PR that returns the guide to the previous version: the last line of `scripts/cli-released.json`, the version and integrity in the GitHub Actions examples, and the version in `README.md` and `README.ja.md` (with the copies in `oss/overlay/`). Leave the own version in `cli/README.md` and `cli/docs/guide.ja.md`: it has to be that of `cli/package.json`, and the fixed patch version replaces it. After that PR is merged, release the landing page again: its install command names the last version in `scripts/cli-released.json`. When the build refuses the output of that version, first revert the change that made the build of the page stop reading the older output. Moving the dist-tag (`npm dist-tag add @ceviora/cli@<good> latest`) can return `latest`, but because the guide is pinned by version, users are not affected until they raise the version themselves.
- Validation: perform the checks in 3 on the version you returned to.
