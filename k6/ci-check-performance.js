/**
 * POST /api/ci/check (ADR-0023): the SLO of the CI dependency check and the behaviour at the concurrency limit.
 *
 * This route is outside the API's 120 ms P95. Its own SLO (proposed in ADR-0023, awaiting the User's approval):
 *   - 2,000 components:  P95 <= 500 ms
 *   - 20,000 components with a digest the project has not sent before: P95 <= 2 s
 *   - error rate <= 0.1% (a 429 is the limit working, not an error; it is counted apart)
 *
 * Never point this at the shared dev server (33000) or at a production database: every iteration stores a dependency
 * snapshot. Start a throwaway server on another port against a throwaway or perf database, and issue project tokens
 * there for a throwaway project:
 *
 *   BASE_URL=http://127.0.0.1:33999 CEVIORA_TOKENS=cvr_a...,cvr_b...,cvr_c...,cvr_d... k6 run k6/ci-check-performance.js
 *
 * Environment:
 *   BASE_URL         the server (default http://127.0.0.1:33999)
 *   CEVIORA_TOKENS   comma-separated project tokens. A token is limited to 30 checks a minute, so give at least
 *                    ceil(requests per minute / 30) of them (the default run needs 4).
 *   ITERATIONS       sequential checks per size (default 60)
 *   BURST_VUS        parallel clients of the burst scenario (default 12; the server runs 4 at a time by default)
 *   LARGE_START, BURST_START  when the large and burst scenarios start (default 1m and 6m; raise them if the checks are slow)
 */
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:33999';
const TOKENS = (__ENV.CEVIORA_TOKENS || '').split(',').map(t => t.trim()).filter(Boolean);
const ITERATIONS = Number(__ENV.ITERATIONS || 60);
const BURST_VUS = Number(__ENV.BURST_VUS || 12);
// The scenarios run one after the other: a check of 20,000 components takes seconds, and they must not compete
const LARGE_START = __ENV.LARGE_START || '1m';
const BURST_START = __ENV.BURST_START || '6m';

// Latency of the answered checks only (a refusal is fast and would flatter the percentile)
const check2k = new Trend('ci_check_2k_duration', true);
const check20k = new Trend('ci_check_20k_duration', true);
const checkBurst = new Trend('ci_check_burst_duration', true);
const burstOk = new Counter('ci_check_burst_200');
const busy = new Counter('ci_check_busy_429');
const timedOut = new Counter('ci_check_timeout_503');
const unexpected = new Counter('ci_check_unexpected');

export const options = {
  scenarios: {
    small: {
      executor: 'per-vu-iterations',
      exec: 'small',
      vus: 1,
      iterations: ITERATIONS,
      maxDuration: '10m',
    },
    large: {
      executor: 'per-vu-iterations',
      exec: 'large',
      vus: 1,
      iterations: ITERATIONS,
      maxDuration: '10m',
      startTime: LARGE_START,
    },
    // Many clients at once: most are refused with 429 + Retry-After; the answered ones keep their latency
    burst: {
      executor: 'per-vu-iterations',
      exec: 'burst',
      vus: BURST_VUS,
      iterations: 5,
      maxDuration: '5m',
      startTime: BURST_START,
    },
  },
  thresholds: {
    ci_check_2k_duration: ['p(95)<500'],
    ci_check_20k_duration: ['p(95)<2000'],
    // Under a burst, the checks that are answered are answered in time, and some are answered (the limit refuses the
    // rest, it does not stop the service)
    ci_check_burst_duration: ['p(95)<2000'],
    ci_check_burst_200: ['count>0'],
    ci_check_unexpected: ['count==0'],
    // An answer that is neither 200 nor 429 is an error; 429 is expected in the burst
    'http_req_failed{scenario:small}': ['rate<0.001'],
    'http_req_failed{scenario:large}': ['rate<0.001'],
  },
};

// Once per run: a seed that makes this run's digests differ from every earlier run's against the same database
export function setup() {
  return { seed: Date.now() % 1000000 };
}

function names(count) {
  // Deterministic, valid npm names; the first ones are popular packages, so the advisory joins see real hits
  const known = ['lodash', 'express', 'react', 'axios', 'minimist', 'semver', 'cookie', 'debug', 'qs', 'tar'];
  const out = [];
  for (let i = 0; i < count; i++) out.push(i < known.length ? known[i] : `k6-pkg-${i}`);
  return out;
}

function components(count, salt) {
  return names(count).map((name, i) => ({
    ecosystem: 'npm',
    name,
    version: `1.${i % 50}.${i === count - 1 ? salt : 0}`,
    direct: i < 100,
    dev: i % 7 === 0,
  }));
}

function send(count, scenarioName, trend, seed, acceptable) {
  if (TOKENS.length === 0) throw new Error('CEVIORA_TOKENS is not set');
  const token = TOKENS[(__VU * 7919 + __ITER) % TOKENS.length];
  // A new salt per iteration gives a new digest: the check stores a new component set, as a changed lockfile does
  const body = JSON.stringify({
    ref: `k6-${scenarioName}`,
    lockfileKind: 'pnpm-lock',
    components: components(count, seed * 1000 + __VU * 100 + __ITER),
    failOnVulnerable: false,
  });
  const response = http.post(`${BASE_URL}/api/ci/check`, body, {
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    tags: { name: `ci-check-${count}` },
    timeout: '30s',
    // 200 only is a success; the burst also expects the limit's 429
    responseCallback: http.expectedStatuses(...acceptable),
  });
  if (response.status === 200) {
    trend.add(response.timings.duration);
    if (scenarioName === 'burst') burstOk.add(1);
    check(response, { 'verdict is JSON with a status': r => typeof r.json('status') === 'string' });
  } else if (response.status === 429) {
    busy.add(1);
    check(response, { '429 carries Retry-After': r => Number(r.headers['Retry-After']) > 0 });
  } else if (response.status === 503) {
    timedOut.add(1);
    unexpected.add(1);
  } else {
    unexpected.add(1);
  }
}

export function small(data) {
  send(2000, 'small', check2k, data.seed, [200]);
}

export function large(data) {
  send(20000, 'large', check20k, data.seed, [200]);
}

// Smaller lockfiles, many clients: this measures the limit (429 with Retry-After) and the latency of what it admits
export function burst(data) {
  send(2000, 'burst', checkBurst, data.seed, [200, 429]);
}
