/** PEP 503 project-name normalization: lower-case, and every run of `-`, `_`, `.` becomes one `-`. */
export function normalizePypiName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

/**
 * A PyPI project name (PEP 508): ASCII letters and digits, with `.`, `_` and `-` inside. The CI input accepts only
 * these (contract.ts), and a stored name whose PEP 503 form is outside it can never be matched. The OSV sync judges
 * the stored form, not the OSV spelling (an OSV name with U+212A KELVIN SIGN is stored as an ASCII `k` and kept).
 */
export const PEP508_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
