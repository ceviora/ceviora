/**
 * The attribution the OSV advisory data needs wherever its summaries are shown or sent (ADR-0032 Legal; CC BY 4.0
 * section 3(a): the source, the licence with its URI, and that the material was modified). The GitHub Advisory
 * Database, the PyPI Advisory Database (PyPA), the PSF Advisory Database, OSS-Fuzz (the OSV- records of the PyPI bucket)
 * and the Erlang Ecosystem Foundation are CC BY 4.0; OpenSSF Malicious Packages (the MAL- records) is Apache-2.0. Any
 * other source OSV.dev adds is covered by the reference to its list of data sources. `ADVISORY_DATA_ATTRIBUTION` is
 * the line for screens that show the data without a summary (the severity labels of the overview). Summaries are cut to a fixed length and cleaned of control characters, so they say
 * they may be shortened. No server import: the screens read it too.
 */
export const ADVISORY_DATA_ATTRIBUTION =
  'Advisory data: OSV.dev (https://osv.dev). GitHub Advisory Database, PyPI Advisory Database (PyPA), PSF Advisory Database, OSS-Fuzz, Erlang Ecosystem Foundation: CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/); OpenSSF Malicious Packages: Apache-2.0 (https://www.apache.org/licenses/LICENSE-2.0); other sources: see https://google.github.io/osv.dev/data/ for each source and its licence.';

/** The line where summaries are shown: the data line, and that the summaries may be shortened. */
export const ADVISORY_ATTRIBUTION = `${ADVISORY_DATA_ATTRIBUTION} Summaries may be shortened.`;
