// CVSS v4.0 base score (CVSS-B). A port of the FIRST reference implementation's `cvss_score` and `macroVector`
// (https://github.com/FIRSTdotorg/cvss-v4-calculator, commit c5b0d409ae9f57c44264c6ce5f27d89298e1d32a, cvss_score.js),
// Copyright FIRST, Red Hat, and contributors, SPDX-License-Identifier: BSD-2-Clause (THIRD_PARTY_NOTICES.md).
// The arithmetic keeps the reference's order of operations, so that the floating-point results are the same, except
// for the final rounding (`ROUNDING_EPSILON`).
//
// Only the base metrics count: the threat, environmental and supplemental metrics of the vector are checked for
// grammar but scored as "not defined" (E:X is E:A, CR / IR / AR:X are H, the modified metrics take the base value).
// With those fixed, the reference's branches on them are constant and are folded here (EQ4 never has MSI / MSA:S, EQ5
// is always 0, EQ6 reads only VC / VI / VA); tests/unit/supply-chain/cvss-reference.test.ts checks every base vector.
//
// `scoreV4` and `macroVector` keep the reference's shape on purpose, above the usual complexity target: splitting
// them would lose the line-by-line correspondence that a later update of the reference is compared against.

import { roundHalfUpToTenth } from './round';
import { MACRO_VECTOR_SCORE, MAX_COMPOSED, MAX_SEVERITY } from './v4-tables';

/** The metrics of a v4.0 vector in the specification's order, with their allowed values. The first 11 are the base. */
const METRICS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['AV', ['N', 'A', 'L', 'P']],
  ['AC', ['L', 'H']],
  ['AT', ['N', 'P']],
  ['PR', ['N', 'L', 'H']],
  ['UI', ['N', 'P', 'A']],
  ['VC', ['H', 'L', 'N']],
  ['VI', ['H', 'L', 'N']],
  ['VA', ['H', 'L', 'N']],
  ['SC', ['H', 'L', 'N']],
  ['SI', ['H', 'L', 'N']],
  ['SA', ['H', 'L', 'N']],
  ['E', ['X', 'A', 'P', 'U']],
  ['CR', ['X', 'H', 'M', 'L']],
  ['IR', ['X', 'H', 'M', 'L']],
  ['AR', ['X', 'H', 'M', 'L']],
  ['MAV', ['X', 'N', 'A', 'L', 'P']],
  ['MAC', ['X', 'L', 'H']],
  ['MAT', ['X', 'N', 'P']],
  ['MPR', ['X', 'N', 'L', 'H']],
  ['MUI', ['X', 'N', 'P', 'A']],
  ['MVC', ['X', 'H', 'L', 'N']],
  ['MVI', ['X', 'H', 'L', 'N']],
  ['MVA', ['X', 'H', 'L', 'N']],
  ['MSC', ['X', 'H', 'L', 'N']],
  ['MSI', ['X', 'S', 'H', 'L', 'N']],
  ['MSA', ['X', 'S', 'H', 'L', 'N']],
  ['S', ['X', 'N', 'P']],
  ['AU', ['X', 'N', 'Y']],
  ['R', ['X', 'A', 'U', 'I']],
  ['V', ['X', 'D', 'C']],
  ['RE', ['X', 'L', 'M', 'H']],
  ['U', ['X', 'Clear', 'Green', 'Amber', 'Red']],
];
const BASE_COUNT = 11;
/**
 * Added before rounding to one decimal. The copied commit c5b0d409 of
 * FIRSTdotorg/cvss-v4-calculator rounds the binary value as is, so 8.55 (8.549999999999999) falls to 8.5. Its upstream,
 * RedHatProductSecurity/cvss-v4-calculator (cvss40.js, `roundToDecimalPlaces`, since 2024-10-23; read 2026-12-12), adds
 * this same epsilon, as does the independent implementation in the tests. Of the 104,976 base vectors 522 score 0.1
 * higher than the copied commit (4.9 to 5.0, 5.6 to 5.7, 8.5 to 8.6) and none changes its rank: cvss-reference.test.ts.
 */
const ROUNDING_EPSILON = 1e-6;

type Selected = Readonly<Record<string, string>>;

/**
 * The base metrics of a v4.0 vector, or null when it does not follow the grammar: the `CVSS:4.0/` prefix, every base
 * metric once, the other metrics at most once, all in the specification's order and with allowed values.
 */
export function parseV4(vector: string): Selected | null {
  const parts = vector.split('/');
  if (parts[0] !== 'CVSS:4.0') return null;
  const base: Record<string, string> = {};
  let next = 0;
  for (const part of parts.slice(1)) {
    const colon = part.indexOf(':');
    if (colon <= 0) return null;
    const name = part.slice(0, colon);
    const value = part.slice(colon + 1);
    let i = next;
    while (i < METRICS.length && METRICS[i][0] !== name) {
      if (i < BASE_COUNT) return null; // a base metric was skipped
      i++;
    }
    if (i === METRICS.length || !METRICS[i][1].includes(value)) return null;
    if (i < BASE_COUNT) base[name] = value;
    next = i + 1;
  }
  return next >= BASE_COUNT ? base : null;
}

// Base scoring: CR / IR / AR are not defined, which the reference reads as H
function m(selected: Selected, metric: string): string {
  return metric === 'CR' || metric === 'IR' || metric === 'AR'
    ? 'H'
    : selected[metric];
}

function macroVector(s: Selected): string {
  const av = m(s, 'AV');
  const pr = m(s, 'PR');
  const ui = m(s, 'UI');
  let eq1: number;
  if (av === 'N' && pr === 'N' && ui === 'N') eq1 = 0;
  else if ((av === 'N' || pr === 'N' || ui === 'N') && av !== 'P') eq1 = 1;
  else eq1 = 2;

  const eq2 = m(s, 'AC') === 'L' && m(s, 'AT') === 'N' ? 0 : 1;

  const vc = m(s, 'VC');
  const vi = m(s, 'VI');
  const va = m(s, 'VA');
  let eq3: number;
  if (vc === 'H' && vi === 'H') eq3 = 0;
  else if (vc === 'H' || vi === 'H' || va === 'H') eq3 = 1;
  else eq3 = 2;

  // EQ4 level 0 needs MSI or MSA:S, which a base vector does not have
  const eq4 =
    m(s, 'SC') === 'H' || m(s, 'SI') === 'H' || m(s, 'SA') === 'H' ? 1 : 2;

  // E is not defined (A), so EQ5 is 0
  const eq5 = 0;

  // CR / IR / AR are H, so EQ6 is 0 exactly when one of VC / VI / VA is H
  const eq6 = vc === 'H' || vi === 'H' || va === 'H' ? 0 : 1;

  return `${eq1}${eq2}${eq3}${eq4}${eq5}${eq6}`;
}

const LEVELS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  AV: { N: 0.0, A: 0.1, L: 0.2, P: 0.3 },
  PR: { N: 0.0, L: 0.1, H: 0.2 },
  UI: { N: 0.0, P: 0.1, A: 0.2 },
  AC: { L: 0.0, H: 0.1 },
  AT: { N: 0.0, P: 0.1 },
  VC: { H: 0.0, L: 0.1, N: 0.2 },
  VI: { H: 0.0, L: 0.1, N: 0.2 },
  VA: { H: 0.0, L: 0.1, N: 0.2 },
  SC: { H: 0.1, L: 0.2, N: 0.3 },
  SI: { S: 0.0, H: 0.1, L: 0.2, N: 0.3 },
  SA: { S: 0.0, H: 0.1, L: 0.2, N: 0.3 },
  CR: { H: 0.0, M: 0.1, L: 0.2 },
  IR: { H: 0.0, M: 0.1, L: 0.2 },
  AR: { H: 0.0, M: 0.1, L: 0.2 },
};
const DISTANCE_METRICS = [
  'AV',
  'PR',
  'UI',
  'AC',
  'AT',
  'VC',
  'VI',
  'VA',
  'SC',
  'SI',
  'SA',
  'CR',
  'IR',
  'AR',
];

function extractValueMetric(metric: string, str: string): string {
  const extracted = str.slice(str.indexOf(metric) + metric.length + 1);
  const slash = extracted.indexOf('/');
  return slash > 0 ? extracted.substring(0, slash) : extracted;
}

// NaN when the MacroVector does not exist, as `lookup[...]` gives undefined in the reference
function lookup(macro: string): number {
  return Object.hasOwn(MACRO_VECTOR_SCORE, macro)
    ? MACRO_VECTOR_SCORE[macro]
    : NaN;
}

function at<T>(table: Readonly<Record<number, T>>, key: number): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** The CVSS v4.0 base score of a vector (0.0 to 10.0, one decimal), or null when the vector is not valid. */
export function scoreV4(vector: string): number | null {
  const value = unroundedScoreV4(vector);
  if (value === null) return null;
  const rounded = roundHalfUpToTenth(value, ROUNDING_EPSILON);
  return Number.isFinite(rounded) ? rounded : null;
}

/**
 * The score before the final rounding, clamped to 0 to 10, or null when the vector is not valid. Exported for the test
 * that checks the rounding never changes a rank; cvss/index.ts does not re-export it.
 */
export function unroundedScoreV4(vector: string): number | null {
  const s = parseV4(vector);
  if (!s) return null;

  if (
    ['VC', 'VI', 'VA', 'SC', 'SI', 'SA'].every(metric => m(s, metric) === 'N')
  )
    return 0.0;

  const macro = macroVector(s);
  let value = lookup(macro);
  const [eq1, eq2, eq3, eq4, eq5, eq6] = [...macro].map(Number);

  const eq1Lower = `${eq1 + 1}${eq2}${eq3}${eq4}${eq5}${eq6}`;
  const eq2Lower = `${eq1}${eq2 + 1}${eq3}${eq4}${eq5}${eq6}`;
  let scoreEq3eq6Lower: number;
  if (eq3 === 0 && eq6 === 0) {
    const left = lookup(`${eq1}${eq2}${eq3}${eq4}${eq5}${eq6 + 1}`);
    const right = lookup(`${eq1}${eq2}${eq3 + 1}${eq4}${eq5}${eq6}`);
    scoreEq3eq6Lower = left > right ? left : right;
  } else if (eq3 === 1 && eq6 === 0) {
    scoreEq3eq6Lower = lookup(`${eq1}${eq2}${eq3}${eq4}${eq5}${eq6 + 1}`);
  } else if (eq6 === 1 && (eq3 === 0 || eq3 === 1)) {
    scoreEq3eq6Lower = lookup(`${eq1}${eq2}${eq3 + 1}${eq4}${eq5}${eq6}`);
  } else {
    scoreEq3eq6Lower = lookup(`${eq1}${eq2}${eq3 + 1}${eq4}${eq5}${eq6 + 1}`);
  }
  const scoreEq1Lower = lookup(eq1Lower);
  const scoreEq2Lower = lookup(eq2Lower);
  const scoreEq4Lower = lookup(`${eq1}${eq2}${eq3}${eq4 + 1}${eq5}${eq6}`);
  const scoreEq5Lower = lookup(`${eq1}${eq2}${eq3}${eq4}${eq5 + 1}${eq6}`);

  const eq1Maxes = at<readonly string[]>(MAX_COMPOSED.eq1, eq1) ?? [];
  const eq2Maxes = at<readonly string[]>(MAX_COMPOSED.eq2, eq2) ?? [];
  const eq3Table = at<Readonly<Record<number, readonly string[]>>>(
    MAX_COMPOSED.eq3,
    eq3
  );
  const eq3eq6Maxes = (eq3Table && at<readonly string[]>(eq3Table, eq6)) ?? [];
  const eq4Maxes = at<readonly string[]>(MAX_COMPOSED.eq4, eq4) ?? [];
  const eq5Maxes = at<readonly string[]>(MAX_COMPOSED.eq5, eq5) ?? [];

  const maxVectors: string[] = [];
  for (const a of eq1Maxes)
    for (const b of eq2Maxes)
      for (const c of eq3eq6Maxes)
        for (const d of eq4Maxes)
          for (const e of eq5Maxes) maxVectors.push(a + b + c + d + e);

  // The distances of the last max vector tried are kept when none fits, as in the reference
  let distance: Record<string, number> = {};
  for (const maxVector of maxVectors) {
    distance = {};
    for (const metric of DISTANCE_METRICS) {
      distance[metric] =
        LEVELS[metric][m(s, metric)] -
        LEVELS[metric][extractValueMetric(metric, maxVector)];
    }
    if (DISTANCE_METRICS.some(metric => distance[metric] < 0)) continue;
    break;
  }

  const d = (metric: string) => distance[metric] ?? NaN;
  const currentEq1 = d('AV') + d('PR') + d('UI');
  const currentEq2 = d('AC') + d('AT');
  const currentEq3eq6 =
    d('VC') + d('VI') + d('VA') + d('CR') + d('IR') + d('AR');
  const currentEq4 = d('SC') + d('SI') + d('SA');

  const step = 0.1;
  const availableEq1 = value - scoreEq1Lower;
  const availableEq2 = value - scoreEq2Lower;
  const availableEq3eq6 = value - scoreEq3eq6Lower;
  const availableEq4 = value - scoreEq4Lower;
  const availableEq5 = value - scoreEq5Lower;

  const maxSeverityEq1 = (at<number>(MAX_SEVERITY.eq1, eq1) ?? NaN) * step;
  const maxSeverityEq2 = (at<number>(MAX_SEVERITY.eq2, eq2) ?? NaN) * step;
  const eq3eq6Severity = at<Readonly<Record<number, number>>>(
    MAX_SEVERITY.eq3eq6,
    eq3
  );
  const maxSeverityEq3eq6 =
    ((eq3eq6Severity && at<number>(eq3eq6Severity, eq6)) ?? NaN) * step;
  const maxSeverityEq4 = (at<number>(MAX_SEVERITY.eq4, eq4) ?? NaN) * step;

  let nExistingLower = 0;
  let normalizedEq1 = 0;
  let normalizedEq2 = 0;
  let normalizedEq3eq6 = 0;
  let normalizedEq4 = 0;
  let normalizedEq5 = 0;
  if (!isNaN(availableEq1)) {
    nExistingLower++;
    normalizedEq1 = availableEq1 * (currentEq1 / maxSeverityEq1);
  }
  if (!isNaN(availableEq2)) {
    nExistingLower++;
    normalizedEq2 = availableEq2 * (currentEq2 / maxSeverityEq2);
  }
  if (!isNaN(availableEq3eq6)) {
    nExistingLower++;
    normalizedEq3eq6 = availableEq3eq6 * (currentEq3eq6 / maxSeverityEq3eq6);
  }
  if (!isNaN(availableEq4)) {
    nExistingLower++;
    normalizedEq4 = availableEq4 * (currentEq4 / maxSeverityEq4);
  }
  if (!isNaN(availableEq5)) {
    nExistingLower++;
    normalizedEq5 = availableEq5 * 0;
  }

  const meanDistance =
    nExistingLower === 0
      ? 0
      : (normalizedEq1 +
          normalizedEq2 +
          normalizedEq3eq6 +
          normalizedEq4 +
          normalizedEq5) /
        nExistingLower;

  value -= meanDistance;
  if (value < 0) value = 0.0;
  if (value > 10) value = 10.0;
  return value;
}
