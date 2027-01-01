// `ceviora-replay demo`: the incident card for a made-up repository, from data in this file. It needs no token, sends
// nothing, and reads only the shipped definition of the tensorlake compromise (October 2026). The card is
// built by the same code as a real one. The repository, its runs and its secrets do not exist.

import { COLLECTION_SCHEMA } from './replay-collect.mjs';
import { buildCard, renderText } from './replay-card.mjs';

export const DEMO_INCIDENT = 'tensorlake-2026-10';
const REPOSITORY = 'example/shop';
const NOW = Date.parse('2026-10-10T00:00:00Z');

/** 1001 and 1002 ran while the version was in the registry (01:12 to 02:54 UTC). 1003 is of a commit without it. */
const RUNS = [
  {
    id: 1001,
    file: 'build',
    job: 'build',
    at: '2026-10-08T01:30:00.000Z',
    sha: 'a'.repeat(40),
    tensorlake: '0.5.144',
    secrets: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'],
  },
  {
    id: 1002,
    file: 'release',
    job: 'publish',
    at: '2026-10-08T02:20:00.000Z',
    sha: 'a'.repeat(40),
    tensorlake: '0.5.144',
    secrets: ['NPM_TOKEN'],
  },
  {
    id: 1003,
    file: 'docs',
    job: 'docs',
    at: '2026-10-08T02:00:00.000Z',
    sha: 'b'.repeat(40),
    tensorlake: '0.5.143',
    secrets: ['DOCS_TOKEN'],
  },
];

const INVENTORY = {
  repository: [
    { name: 'AWS_ACCESS_KEY_ID', updated_at: '2026-10-09T08:00:00Z' },
    { name: 'AWS_SECRET_ACCESS_KEY', updated_at: '2026-10-09T08:00:00Z' },
    { name: 'NPM_TOKEN', updated_at: '2026-05-02T08:00:00Z' },
    { name: 'DOCS_TOKEN', updated_at: '2026-05-02T08:00:00Z' },
  ],
};

const pathOf = run => `.github/workflows/${run.file}.yml`;

const workflowOf = run =>
  [
    `name: ${run.job}`,
    'on: push',
    'permissions:',
    '  contents: read',
    'jobs:',
    `  ${run.job}:`,
    '    runs-on: ubuntu-latest',
    '    steps:',
    `      - uses: actions/checkout@${'c'.repeat(40)}`,
    '      - run: npm ci',
    '      - run: ./x.sh',
    '        env:',
    ...run.secrets.map(name => `          ${name}: \${{ secrets.${name} }}`),
    '',
  ].join('\n');

const lockfileOf = run =>
  JSON.stringify({
    name: 'shop',
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { tensorlake: '^0.5.0' } },
      'node_modules/tensorlake': {
        version: run.tensorlake,
        resolved: `https://registry.npmjs.org/tensorlake/-/tensorlake-${run.tensorlake}.tgz`,
      },
    },
  });

function collectionFor(incident) {
  return {
    schema: COLLECTION_SCHEMA,
    repository: REPOSITORY,
    visibility: 'private',
    repoCreatedAt: '2020-01-01T00:00:00.000Z',
    incidentId: incident.id,
    period: incident.period,
    window: { start: '2026-09-08T00:00:00Z', end: incident.period.end },
    collectedAt: '2026-10-09T09:00:00.000Z',
    durationMs: 0,
    complete: true,
    errors: [],
    apiCalls: 0,
    retention: { olderRunFound: true },
    runs: RUNS.map(run => ({
      id: run.id,
      attempt: 1,
      workflowPath: pathOf(run),
      event: 'push',
      headSha: run.sha,
      createdAt: run.at,
      baseSha: null,
      dependabot: false,
      fork: false,
    })),
    jobs: Object.fromEntries(
      RUNS.map(run => [
        run.id,
        [
          {
            id: run.id,
            name: run.job,
            conclusion: 'success',
            attempt: 1,
            startedAt: run.at,
            completedAt: run.at,
          },
        ],
      ])
    ),
    contents: Object.fromEntries(
      RUNS.flatMap(run => [
        [run.file, workflowOf(run)],
        [`lock-${run.sha}`, lockfileOf(run)],
      ])
    ),
    files: Object.fromEntries(
      RUNS.flatMap(run => [
        [`${run.sha}:${pathOf(run)}`, run.file],
        [`${run.sha}:package-lock.json`, `lock-${run.sha}`],
      ])
    ),
  };
}

/** What the answer rests on: shown with the inputs and with the answer, so that both start from the same facts. */
const PREMISES = [
  'What is known about this incident:',
  '  - tensorlake 0.5.144 ran a script at install that took credentials. The maintainers say that it was in the',
  '    registry from 01:12 to 02:54 UTC on October 8, 2026. The period is longer, for mirrors and caches.',
  '  - The maintainers do not say that it read the memory of the runner. Malware of the same family did in other',
  '    incidents, so as a precaution this tool lists the other secrets of the repository apart, as an upper bound.',
  '  - It leaves a program behind, gh-token-monitor, that deletes the home directory when a GitHub token it stole',
  '    stops working. Do not start with the tokens: follow the order of the card.',
  '  - A secret counts as updated only when it was updated after the end of the period.',
];

/** What a person would have to read to answer the question by hand: the runs, their workflows and the secret dates. */
export function demoInputs(incident) {
  return [
    `DEMO, made-up data: ${REPOSITORY} does not exist. Nothing was sent, and no token was used.`,
    'The incident is real. The repository, its runs and its secrets are made up.',
    '',
    `Incident: ${incident.title}`,
    `Period: ${incident.period.start} to ${incident.period.end}`,
    '',
    ...PREMISES,
    '',
    'By hand: which runs installed the compromised version in the period, which secrets could they reach, and which of',
    'those were not updated since? Write down your answer, then compare it with `ceviora-replay demo`.',
    ...RUNS.flatMap(run => [
      '',
      `--- run ${run.id}, ${run.at}, ${pathOf(run)}`,
      `package-lock.json: tensorlake ${run.tensorlake}`,
      workflowOf(run).trimEnd(),
    ]),
    '',
    '--- secrets of the repository, last updated',
    ...INVENTORY.repository.map(s => `${s.name}  ${s.updated_at}`),
    '',
  ].join('\n');
}

/** The answer in a few lines, from the card itself. */
function answer(secrets) {
  const names = keep =>
    secrets
      .filter(keep)
      .map(s => s.name)
      .join(', ') || 'none';
  const open = s => s.rotatedAfterPeriod !== true;
  // The order stands first: a reader who stops at the names would begin with the tokens.
  return [
    'Before you revoke a token, follow the order of the steps in the card below: this malware deletes the home',
    'directory when a GitHub token that it stole stops working.',
    '',
    'Answer:',
    `  To be rotated (an affected job used it, not updated since): ${names(s => s.tier === 'certain' && open(s))}`,
    `  Consider too, to be safe (no affected job refers to it; upper bound, not updated since): ${names(s => s.tier !== 'certain' && open(s))}`,
    `  Already updated after the incident: ${names(s => !open(s))}`,
  ];
}

export function demoCard(incident) {
  const card = buildCard({
    collection: collectionFor(incident),
    incident,
    now: NOW,
    inventory: INVENTORY,
  });
  return [
    `DEMO, made-up data: ${REPOSITORY} does not exist. Nothing was sent, and no token was used.`,
    'The incident is real. The repository, its runs and its secrets are made up.',
    'The question: the compromise is known only now, and no monitoring was installed before it. Which secrets have to',
    'be replaced? The answer comes from the run history, the workflows and the update times of the secrets.',
    '',
    ...answer(card.verification.filter(v => v.type === 'secret')),
    '',
    ...PREMISES,
    '',
    'The card it comes from:',
    '',
    renderText(card).trimEnd(),
    '',
    'What this card does not say:',
    '  - It shows what was within reach, not that a secret leaked. It is no proof of a leak, nor of the absence of one.',
    '  - It revokes and rotates nothing. "Updated on GitHub" means that the secret was updated there after the period.',
    '    It does not mean that the old value was revoked: check that at the service that issued it.',
    '',
    'See the same data without the answer: ceviora-replay demo --inputs',
    'Your own repository: ceviora-replay --help (needs a read-only token)',
    '',
  ].join('\n');
}
