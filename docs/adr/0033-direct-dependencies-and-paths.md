English | [日本語](./0033-direct-dependencies-and-paths.ja.md)

# ADR-0033: Direct dependencies, where a package comes from, and yarn.lock

- Status: Accepted (2026-12-26)
- Related: ADR-0023 (the check and what is stored), ADR-0026 section 11 (the lockfiles the GitHub App reads), ADR-0032 (Python and Rust lockfiles)
- Changes in other ADRs: direct and transitive changed ADR-0023 section 5 and ADR-0032 section 6; `yarn.lock` changed ADR-0026 sections 4 and 11; the origins changed what ADR-0023 section 2 says is sent

## Background

A lockfile lists every package that is installed, so the packages that come in through another one are matched too. Three things were missing:

- For `Cargo.lock` and `poetry.lock` every package was recorded as not direct, so a package the project asks for itself was called transitive.
- Nothing said through which dependency a package came in. A person who is told about a package they never asked for could not see what to update.
- `yarn.lock` was not checked at all.

## Decision

### 1. Direct, transitive, or unknown

- A set of dependencies knows which packages are direct when at least one of its rows is `direct`. In a set that has none, the answer for every package is "unknown", never "transitive".
- This needs no new column and no new field in the check request, and it is right for the Cargo and Poetry sets stored before this decision or sent by an older CLI: they have no direct row.
- `Cargo.lock`: the direct dependencies are those of the packages with no `source` (the workspace members and path dependencies). When one of them cannot be resolved to one package, no package is marked, and the set is "unknown".
- `package-lock.json`: the dependencies of the workspace members are direct too, not only those of the root.
- `poetry.lock` and the classic `yarn.lock` do not say which packages the project asks for: "unknown".
- For what the new readers store, the error is on one side only: a project whose direct dependencies are all private or from git is "unknown" although its packages are transitive.

### 2. Where a package comes from

- For a package that is not direct, the names of the direct dependencies it can be reached from are kept: the first 3 in the order of the names, and a mark when there are more. A direct dependency that is not sent (private, git, local) counts as "more" when the package comes in through it as well, so the 3 names are never presented as all of them when they are not. The packages in between are not kept.
- The check request gets an optional `paths`, which refers to the packages by their position in `components`. A package that is not sent (private, git, local) has no position, so its name cannot be sent. It is still followed when the origins are worked out.
- `paths` is for display and never decides a check. A `paths` that does not hold together is dropped as a whole and counted in a metric; the check goes on. When the request would be larger than the body limit (2 MiB), the CLI leaves `paths` out and says so. A valid `paths` is dropped in the same way when the names it would store come to more than 3 MiB (`MAX_ORIGIN_TEXT`): a large lockfile with long names, not a fault of the sender. When a dependency of the lockfile cannot be followed, or none of the direct ones is sent, there is no `paths` and nothing is said. When an error stops the working out of the origins, the packages are checked without `paths`; the CLI says so on stderr, and the GitHub App logs the repository.
- Stored in `set_components`: `origins` (at most 3 names) and `originState` (0 not recorded, 1 `origins` is all of them, 2 there are more). A package that is recorded with no origin comes in only through dependencies that are not checked. A direct package has no origins: its row keeps 0 and an empty list, and a reader looks at `direct` first.
- The digest of a set includes the origins only when they are recorded, so the digest of what an older CLI sends does not change.
- Working out the origins visits a package at most 4 times, so it is linear in the size of the lockfile and ends when dependencies form a circle.

### 3. yarn.lock

- One lockfile kind, `yarn-lock`, for the classic format (v1) and the current one (berry).
- The check has a reader of its own. The one `ceviora-replay` uses skips lines it does not understand and does not look at where a package comes from, which is right for reading old commits and wrong for a check: it could miss a package, or send the name of a private one.
- A line, an entry, or a format version that is not understood is an error, never a smaller list.
- Classic: a package is sent when its `resolved` is a tarball of the public registry or of a declared mirror. Berry records the address of a tarball only when it is not the usual one of its registry (then the same rule applies), and otherwise not which registry it is. So the CLI reads the registry settings from every place yarn takes them from: the `.yarnrc.yml` (or the name in `YARN_RC_FILENAME`) of the home directory and of every directory from the root of the file system down to the lockfile's and to the working directory, as they are written and behind symbolic links, and the environment (the case of a name does not matter to yarn). Which of these orders yarn used is not known, so a registry that is not public in any of them counts. It keeps only the default registry and that of each scope, never a token. It stops when the default registry is not public, does not send the packages of a scope whose registry is not public (they are counted), and stops when one of these settings cannot be read or names an environment variable that is not set, or one that yarn may take from a file that is not read (`.env.yarn`).
- A PR that changes what is sent or read changes what users are told in the same PR: `cli/README.md`, the texts of the connection screen, and the ADR that lists it.
- The GitHub App reads `yarn.lock` in the root only, after every other lockfile in the order of preference, so no repository that is checked today changes to another lockfile. It does not read `.yarnrc.yml`. The CLI without `--lockfile` has it last for the same reason; it goes by the files that are there, while the App also passes over a lockfile whose ecosystem is not synced, so with a `Cargo.lock` beside it the two can take different files.

## Consequences

- A set that was stored before keeps its answer until a new reader (an updated CLI, or the GitHub App) submits the lockfile again. For a `package-lock.json` with workspaces that answer can be wrong until then: the older reader marked only the dependencies of the root, so what a member asks for itself is called transitive. The GitHub App does not read a lockfile again while it has not changed.
- Each row of `set_components` is larger. The time to store 20,000 new packages is measured with each part (ADR-0023 section 7).
- A version of the yarn format that is newer than the reader fails the check until the CLI is updated.
- For berry, as for `pnpm-lock.yaml`, the GitHub App cannot tell an internal package from a public one of the same name.

## Alternatives considered

- **A third value in the `direct` column**: old rows and older CLIs cannot fill it, and within one lockfile the answer is known for all packages or for none.
- **Deciding "unknown" from the kind of the lockfile**: the same kind has old sets that do not know and new ones that do.
- **Storing every edge of the graph**: over the limits of size and time, and the names of private packages in between would be sent.
- **Showing the origins in the CLI only**: a finding that appears later, from a new advisory, and the projects connected through the GitHub App would have none.
- **Sending names instead of positions**: one mistake would send the name of a private package.

## Rollback

The columns and the index are only added. Reverting the code that uses them leaves them unused; the change of the schema itself is not reverted. The `migrate` of an earlier version, on a database with rows, ends with a data loss warning for the two columns and changes nothing. The earlier app runs with them in place, so leave them: dropping them loses the recorded origins, which are not written again until a lockfile changes. They are dropped, if ever, two releases later.

Reverting the reader of `yarn.lock` makes the kind unknown again. The App writes `unsupported-lockfile` at its next sync, and the CLI exits 2. The findings of the last `yarn.lock` stay open, and that ref takes no other lockfile until it is changed as in ADR-0032 section 4 (another project or ref). How many are affected: the rows of `dependency_snapshots` with the lockfile kind `yarn-lock`, and those of `github_repositories` whose checked lockfile is `yarn.lock`.
