// CVSS v2.0 base score, by the formula of the FIRST specification (section 3.2.1). OSV writes a v2 vector without a
// prefix (`AV:N/AC:L/Au:N/C:P/I:P/A:P`), and some sources add `(...)` around it or a `CVSS:2.0/` prefix: neither is
// accepted, to keep one grammar. Temporal and environmental metrics are not accepted either.

import { roundHalfUpToTenth } from './round';

const BASE: ReadonlyArray<readonly [string, Readonly<Record<string, number>>]> =
  [
    ['AV', { L: 0.395, A: 0.646, N: 1.0 }],
    ['AC', { H: 0.35, M: 0.61, L: 0.71 }],
    ['Au', { M: 0.45, S: 0.56, N: 0.704 }],
    ['C', { N: 0.0, P: 0.275, C: 0.66 }],
    ['I', { N: 0.0, P: 0.275, C: 0.66 }],
    ['A', { N: 0.0, P: 0.275, C: 0.66 }],
  ];

/** The weights of a v2.0 base vector, or null when it is not exactly the 6 base metrics in order with allowed values. */
export function parseV2(
  vector: string
): Readonly<Record<string, number>> | null {
  const parts = vector.split('/');
  if (parts.length !== BASE.length) return null;
  const weights: Record<string, number> = {};
  for (let i = 0; i < BASE.length; i++) {
    const [name, values] = BASE[i];
    if (!parts[i].startsWith(`${name}:`)) return null;
    const value = parts[i].slice(name.length + 1);
    if (!Object.hasOwn(values, value)) return null;
    weights[name] = values[value];
  }
  return weights;
}

/** The CVSS v2.0 base score of a vector (0.0 to 10.0, one decimal), or null when the vector is not valid. */
export function scoreV2(vector: string): number | null {
  const w = parseV2(vector);
  if (!w) return null;
  const impact = 10.41 * (1 - (1 - w.C) * (1 - w.I) * (1 - w.A));
  const exploitability = 20 * w.AV * w.AC * w.Au;
  const f = impact === 0 ? 0 : 1.176;
  const base = (0.6 * impact + 0.4 * exploitability - 1.5) * f;
  // Half up; the epsilon keeps values like 4.35 from falling to 4.3 by binary error (all 729 base vectors agree with
  // the independent implementation in cvss-reference.test.ts)
  return Math.max(0, roundHalfUpToTenth(base, 1e-9));
}
