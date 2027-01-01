# Third-party notices

This file lists third-party material that is included in this repository as text (not as a dependency). Dependencies and
their licenses are listed by the package manager (`pnpm licenses list`).

## GitHub Advisory Database

Some tests quote a part of a security advisory as a fixture. The advisories are from the GitHub Advisory Database
(`https://github.com/github/advisory-database`), which is licensed under Creative Commons Attribution 4.0 International
(CC-BY-4.0, `https://creativecommons.org/licenses/by/4.0/`). The quoted text is trimmed and, in places, changed to make
the fixture; the quotes are not endorsed by GitHub or the authors of the advisories.

| Advisory                                                                  | Quoted in                                            | What is quoted                        |
| ------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------- |
| GHSA-xhjh-pmcv-23jw (`https://github.com/advisories/GHSA-xhjh-pmcv-23jw`) | `tests/integration/supply-chain/osv-sync.db.test.ts` | the summary and a part of the details |
| GHSA-pxg6-pf52-xh8x (`https://github.com/advisories/GHSA-pxg6-pf52-xh8x`) | `tests/unit/supply-chain/match.test.ts`              | the summary                           |
| GHSA-w5hq-g745-h8pq (`https://github.com/advisories/GHSA-w5hq-g745-h8pq`) | `e2e/tests/project-findings.spec.ts`                 | the title, shortened                  |

## OpenSSF Malicious Packages

The malicious-package record MAL-2026-6582 (`https://osv.dev/vulnerability/MAL-2026-6582`) comes from the OpenSSF Malicious
Packages repository, which is licensed under the Apache License 2.0 (`https://www.apache.org/licenses/LICENSE-2.0`). Its
title ("Malicious code in openai-agents-helpers (npm)") and the identifier are quoted as a fixture in
`tests/unit/supply-chain/osv-source.test.ts` and `tests/unit/supply-chain/match.test.ts`.

## Advisory records for crates.io

`tests/fixtures/supply-chain/osv-crates-io-records.ts` holds shortened copies of records from OSV.dev (identifiers, package
names and version ranges; summaries and details are left out). `RUSTSEC-*` records come from the RustSec advisory database
(`https://github.com/rustsec/advisory-db`, CC0-1.0 unless a record says otherwise), `GHSA-*` records from the GitHub
Advisory Database (CC-BY-4.0), and `MAL-*` records from the OpenSSF Malicious Packages repository (Apache-2.0).

## Advisory data at runtime (OSV.dev)

The running service mirrors advisory records from OSV.dev (`https://osv.dev`) and shows their summaries in the inbox and
the project screens, and sends them in e-mail, Slack and webhook notifications, with this attribution. It also returns
them in the CI check's response (`/api/ci/check`); a client that shows a summary shows the attribution line with it, as
the CLI does in the GitHub Issues it opens. The records come from these sources:

| Source                        | License                                                                                                                                                                                                                       |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub Advisory Database      | CC BY 4.0 (`https://creativecommons.org/licenses/by/4.0/`)                                                                                                                                                                    |
| PyPI Advisory Database (PyPA) | CC BY 4.0 (`https://creativecommons.org/licenses/by/4.0/`)                                                                                                                                                                    |
| PSF Advisory Database         | CC BY 4.0 (`https://creativecommons.org/licenses/by/4.0/`)                                                                                                                                                                    |
| OSS-Fuzz                      | CC BY 4.0 (`https://creativecommons.org/licenses/by/4.0/`)                                                                                                                                                                    |
| Erlang Ecosystem Foundation   | CC BY 4.0 (`https://creativecommons.org/licenses/by/4.0/`)                                                                                                                                                                    |
| RustSec advisory-db           | CC0-1.0 (`https://creativecommons.org/publicdomain/zero/1.0/`); advisories it imports from the GitHub Advisory Database: CC BY 4.0 (`https://creativecommons.org/licenses/by/4.0/`, the record's `database_specific.license`) |
| OpenSSF Malicious Packages    | Apache-2.0 (`https://www.apache.org/licenses/LICENSE-2.0`)                                                                                                                                                                    |

Any other source of OSV.dev is listed with its license at `https://google.github.io/osv.dev/data/`; the attribution line
refers to that list.

Summaries are cut to a fixed length and cleaned of control characters, so they may be shortened. Where a summary is shown
or sent by the service, the attribution line in `app/lib/supply-chain/advisory-attribution.ts` goes with it. The summaries are not
endorsed by the sources or the authors of the advisories (ADR-0032).

The service also takes the severity of an advisory from these records (the GitHub label, or the rank of the base score
of its CVSS vector) and the CVSS vectors themselves, and computes the base score of each vector (ADR-0023 section 5).
The inbox and the findings of a project show the severity, its source, and each vector with its version and the
computed score; the overview shows the severity of its most urgent items. The attribution line goes with them wherever a
known severity, a vector or a score is shown. A computed score is Ceviora's, not the source's, and can differ by 0.1
from other calculators; the screens say so once, next to FIRST's attribution: "CVSS is owned by FIRST and used by
permission." No product or feature is named after CVSS and no CVSS logo is used.

## CLI incident definitions (`cli/incidents/`)

The incident definitions list package names, versions, commit identifiers and times (facts) taken from the sources named in each file's `sources`:
the GitHub Advisory Database (CC-BY-4.0, `https://github.com/github/advisory-database`) and the OpenSSF Malicious Packages
repository (Apache-2.0, `https://github.com/ossf/malicious-packages`), both also through OSV.dev, the metadata of the npm
registry, the public notices of the affected projects and companies, reports of
third parties in issues that a maintainer or contributor answered (of the affected project, or of another project hit by the same attack), and the notice of a government agency (CISA). They are extracted and reformatted; no advisory text is copied. The sources do not endorse this project.

## CVSS v4.0 calculator (FIRST)

The CVSS v4.0 scoring in `app/lib/supply-chain/cvss/v4.ts` and its tables in `app/lib/supply-chain/cvss/v4-tables.ts` are
ported from the FIRST CVSS v4.0 calculator (`https://github.com/FIRSTdotorg/cvss-v4-calculator`, commit
c5b0d409ae9f57c44264c6ce5f27d89298e1d32a: `cvss_score.js`, `cvss_lookup.js`, `max_composed.js` and `max_severity.js`). The
final rounding is changed (see the comment in `v4.ts`). The port is not endorsed by FIRST or the authors. It is licensed
under the BSD 2-Clause License:

```text
Copyright (c) 2023 FIRST.ORG, Inc., Red Hat, and contributors

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## Contributor Covenant

The Code of Conduct of the public repository (`CODE_OF_CONDUCT.md`) is adapted from the Contributor Covenant, version 2.1
(`https://www.contributor-covenant.org/version/2/1/code_of_conduct.html`), which is licensed under Creative Commons
Attribution 4.0 International (CC-BY-4.0, `https://creativecommons.org/licenses/by/4.0/`). The Enforcement section is changed
to name this project's reporting route; the changes are not endorsed by the authors of the Contributor Covenant.

## Built-in vendor catalog

`app/lib/vendors/builtin-catalog.ts` names third-party services only to identify whose credentials to revoke. The names are
trademarks of their respective owners. Ceviora is not affiliated with, sponsored by or endorsed by them. The steps are
written for this project and may be out of date; each vendor's documentation prevails.

The command line tools name file formats and programs (for example WireGuard, PuTTY, OpenSSH, Kubernetes) only to say what they
read or detect. The names are trademarks of their respective owners, and the same applies to them.
