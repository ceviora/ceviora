// The rounding of the CVSS base scores that round half up to one decimal (v2.0 and v4.0; v3.x has its own Roundup).

/**
 * `value` rounded half up to one decimal. A score that is exactly x.x5 in decimal can be x.x4999... in binary (8.55 is
 * 8.549999999999999), so `epsilon` is added first to give the decimal result.
 */
export function roundHalfUpToTenth(value: number, epsilon: number): number {
  return Math.round((value + epsilon) * 10) / 10;
}
