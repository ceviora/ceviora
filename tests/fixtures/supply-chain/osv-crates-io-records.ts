/**
 * Minimal copies of real OSV records for crates.io (fields the sync reads; summaries and details dropped), sampled
 * from the OSV bucket on 2026-12-21.
 *
 * Attribution: RUSTSEC-* records are from the RustSec advisory-db, CC0-1.0 by default (`database_specific.license`);
 * a RustSec record imported from the GitHub Advisory Database carries CC-BY-4.0 there instead. GHSA-* records are from
 * the GitHub Advisory Database (CC BY 4.0, https://creativecommons.org/licenses/by/4.0/); MAL-* records are from the
 * OpenSSF Malicious Packages project (Apache-2.0).
 */
const semver = (events: object[]) => [{ type: 'SEMVER', events }];
const crate = (name: string) => ({ ecosystem: 'crates.io', name });

export const RUSTSEC_ALL_VERSIONS = {
  id: 'RUSTSEC-2018-0017',
  modified: '2026-12-01T00:00:00Z',
  database_specific: { license: 'CC0-1.0' },
  affected: [
    {
      package: crate('tempdir'),
      // RustSec writes the lowest possible version as 0.0.0-0 (no fixed version: the crate is unmaintained)
      ranges: semver([{ introduced: '0.0.0-0' }]),
    },
  ],
};

export const GHSA_FIXED = {
  id: 'GHSA-r45x-ghr2-qjxc',
  modified: '2026-12-01T00:00:00Z',
  affected: [
    {
      package: crate('zeroize_derive'),
      ranges: semver([{ introduced: '0' }, { fixed: '1.1.1' }]),
    },
  ],
};

export const GHSA_LAST_AFFECTED = {
  id: 'GHSA-qpgv-g792-wh6x',
  modified: '2026-12-01T00:00:00Z',
  affected: [
    {
      package: crate('parse_duration'),
      ranges: semver([{ introduced: '0' }, { last_affected: '2.1.1' }]),
    },
  ],
};

/** A GHSA record whose package is a GitHub repository path, not a crate name. */
export const GHSA_NOT_A_CRATE = {
  id: 'GHSA-qf87-q4gg-cg43',
  modified: '2026-12-01T00:00:00Z',
  affected: [
    {
      package: crate('bottlerocket/update-operator'),
      ranges: semver([{ introduced: '0' }, { fixed: '1.1.0' }]),
    },
  ],
};

/** A malicious-package record that lists versions and has no range. */
export const MAL_VERSION_LIST_ONLY = {
  id: 'MAL-2026-6959',
  modified: '2026-12-01T00:00:00Z',
  affected: [{ package: crate('proton-pfff'), versions: ['99.99.5'] }],
};

export const MAL_ALL_VERSIONS = {
  id: 'MAL-2026-17713',
  modified: '2026-12-01T00:00:00Z',
  affected: [
    {
      package: crate('sharpnes'),
      ranges: semver([{ introduced: '0' }]),
    },
  ],
};

/** GHSA writes some crates.io ranges as ECOSYSTEM, with bounds that are not full semver (`0.65`). */
export const GHSA_ECOSYSTEM_RANGE = {
  id: 'GHSA-vp5q-ff62-jwqv',
  modified: '2026-12-01T00:00:00Z',
  aliases: ['CVE-2026-116794', 'RUSTSEC-2026-0495'],
  affected: [
    {
      package: crate('russh'),
      ranges: [
        {
          type: 'ECOSYSTEM',
          events: [{ introduced: '0' }, { fixed: '0.65' }],
        },
      ],
    },
  ],
};

/** RustSec: the crate is unmaintained; no version is vulnerable. */
export const RUSTSEC_UNMAINTAINED = {
  id: 'RUSTSEC-2024-0436',
  modified: '2026-12-01T00:00:00Z',
  database_specific: { license: 'CC0-1.0' },
  affected: [
    {
      package: crate('paste'),
      ranges: semver([{ introduced: '0.0.0-0' }]),
      database_specific: { informational: 'unmaintained' },
    },
  ],
};

/** RustSec: an unsound API, which is a vulnerability for the versions that carry it. */
export const RUSTSEC_UNSOUND = {
  id: 'RUSTSEC-2021-0145',
  modified: '2026-12-01T00:00:00Z',
  aliases: ['GHSA-g98v-hv3f-hcfr'],
  database_specific: { license: 'CC0-1.0' },
  affected: [
    {
      package: crate('atty'),
      ranges: semver([{ introduced: '0.0.0-0' }]),
      database_specific: { informational: 'unsound' },
    },
  ],
};

/** RustSec `notice` that is a real bug with a patched version (ids, names and ranges of the real record). */
export const RUSTSEC_NOTICE_PATCHED = {
  id: 'RUSTSEC-2026-0591',
  modified: '2026-12-01T00:00:00Z',
  database_specific: { license: 'CC0-1.0' },
  affected: [
    {
      package: crate('secmem-proc'),
      ranges: semver([{ introduced: '0.0.0-0' }, { fixed: '0.3.9' }]),
      database_specific: { informational: 'notice' },
    },
  ],
};

/** RustSec `unmaintained` whose `fixed` names a release (ring 0.17.0): still no vulnerability, so no row. */
export const RUSTSEC_UNMAINTAINED_FIXED = {
  id: 'RUSTSEC-2025-0010',
  modified: '2026-12-01T00:00:00Z',
  database_specific: { license: 'CC0-1.0' },
  affected: [
    {
      package: crate('ring'),
      ranges: semver([{ introduced: '0.0.0-0' }, { fixed: '0.17.0' }]),
      database_specific: { informational: 'unmaintained' },
    },
  ],
};
