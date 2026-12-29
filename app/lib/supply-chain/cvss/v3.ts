// CVSS v3.0 and v3.1 base scores, by the formulas of the FIRST specifications (section 7.1 of each, and Appendix A of
// v3.1 for its Roundup). Only the base metrics count: temporal and environmental metrics are checked for grammar.

type Version = '3.0' | '3.1';

const BASE: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['AV', ['N', 'A', 'L', 'P']],
  ['AC', ['L', 'H']],
  ['PR', ['N', 'L', 'H']],
  ['UI', ['N', 'R']],
  ['S', ['U', 'C']],
  ['C', ['H', 'L', 'N']],
  ['I', ['H', 'L', 'N']],
  ['A', ['H', 'L', 'N']],
];

const OTHER: Readonly<Record<string, readonly string[]>> = {
  E: ['X', 'H', 'F', 'P', 'U'],
  RL: ['X', 'U', 'W', 'T', 'O'],
  RC: ['X', 'C', 'R', 'U'],
  CR: ['X', 'H', 'M', 'L'],
  IR: ['X', 'H', 'M', 'L'],
  AR: ['X', 'H', 'M', 'L'],
  MAV: ['X', 'N', 'A', 'L', 'P'],
  MAC: ['X', 'L', 'H'],
  MPR: ['X', 'N', 'L', 'H'],
  MUI: ['X', 'N', 'R'],
  MS: ['X', 'U', 'C'],
  MC: ['X', 'H', 'L', 'N'],
  MI: ['X', 'H', 'L', 'N'],
  MA: ['X', 'H', 'L', 'N'],
};

/**
 * The base metrics of a v3.x vector, or null when it does not follow the grammar: the `CVSS:3.0/` or `CVSS:3.1/`
 * prefix (matching `version`), the 8 base metrics in order, then optional temporal and environmental metrics at most once each.
 */
export function parseV3(
  vector: string,
  version: Version
): Readonly<Record<string, string>> | null {
  const parts = vector.split('/');
  if (parts[0] !== `CVSS:${version}` || parts.length < 1 + BASE.length)
    return null;
  const base: Record<string, string> = {};
  for (let i = 0; i < BASE.length; i++) {
    const [name, values] = BASE[i];
    const part = parts[1 + i];
    if (!part.startsWith(`${name}:`)) return null;
    const value = part.slice(name.length + 1);
    if (!values.includes(value)) return null;
    base[name] = value;
  }
  const seen = new Set<string>();
  for (const part of parts.slice(1 + BASE.length)) {
    const colon = part.indexOf(':');
    if (colon <= 0) return null;
    const name = part.slice(0, colon);
    if (
      !Object.hasOwn(OTHER, name) ||
      seen.has(name) ||
      !OTHER[name].includes(part.slice(colon + 1))
    )
      return null;
    seen.add(name);
  }
  return base;
}

// v3.1 Appendix A: avoids floating-point error by working in integers
function roundup31(x: number): number {
  const intInput = Math.round(x * 100000);
  return intInput % 10000 === 0
    ? intInput / 100000
    : (Math.floor(intInput / 10000) + 1) / 10;
}

// v3.0 section 7.4: the smallest number, to one decimal, that is equal to or higher than the input
function roundup30(x: number): number {
  return Math.ceil(x * 10) / 10;
}

const AV = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 } as Record<string, number>;
const AC = { L: 0.77, H: 0.44 } as Record<string, number>;
const UI = { N: 0.85, R: 0.62 } as Record<string, number>;
const CIA = { H: 0.56, L: 0.22, N: 0 } as Record<string, number>;

/** The CVSS v3.0 or v3.1 base score of a vector (0.0 to 10.0, one decimal), or null when the vector is not valid. */
export function scoreV3(vector: string, version: Version): number | null {
  const b = parseV3(vector, version);
  if (!b) return null;
  const changed = b.S === 'C';
  const pr =
    b.PR === 'N'
      ? 0.85
      : b.PR === 'L'
        ? changed
          ? 0.68
          : 0.62
        : changed
          ? 0.5
          : 0.27;
  const iss = 1 - (1 - CIA[b.C]) * (1 - CIA[b.I]) * (1 - CIA[b.A]);
  const impact = changed
    ? 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15)
    : 6.42 * iss;
  const exploitability = 8.22 * AV[b.AV] * AC[b.AC] * pr * UI[b.UI];
  if (impact <= 0) return 0;
  const roundup = version === '3.1' ? roundup31 : roundup30;
  return changed
    ? roundup(Math.min(1.08 * (impact + exploitability), 10))
    : roundup(Math.min(impact + exploitability, 10));
}
