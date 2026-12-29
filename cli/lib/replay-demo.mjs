// `ceviora-replay demo`: the incident card for a made-up repository, from data in this file. It needs no token, sends
// nothing, and reads only the shipped definition of the tj-actions/changed-files compromise (March 2025). The card is
// built by the same code as a real one. The repository, its runs and its secrets do not exist.

import { COLLECTION_SCHEMA } from './replay-collect.mjs';
import { buildCard, renderText } from './replay-card.mjs';

export const DEMO_INCIDENT = 'tj-actions-changed-files-2025-03';
const REPOSITORY = 'example/shop';
const HEAD_SHA = 'a'.repeat(40);
const NOW = Date.parse('2025-03-18T00:00:00Z');

const RUNS = [
  {
    id: 1001,
    file: 'build',
    job: 'build',
    at: '2025-03-14T10:00:00.000Z',
    uses: 'tj-actions/changed-files@v45',
    secrets: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'],
  },
  {
    id: 1002,
    file: 'release',
    job: 'publish',
    at: '2025-03-15T09:30:00.000Z',
    uses: 'tj-actions/changed-files@v45',
    secrets: ['NPM_TOKEN'],
  },
  {
    id: 1003,
    file: 'docs',
    job: 'docs',
    at: '2025-03-14T12:00:00.000Z',
    uses: `actions/checkout@${'b'.repeat(40)}`,
    secrets: ['DOCS_TOKEN'],
  },
];

const INVENTORY = {
  repository: [
    { name: 'AWS_ACCESS_KEY_ID', updated_at: '2025-03-17T08:00:00Z' },
    { name: 'AWS_SECRET_ACCESS_KEY', updated_at: '2025-03-17T08:00:00Z' },
    { name: 'NPM_TOKEN', updated_at: '2024-11-02T08:00:00Z' },
    { name: 'DOCS_TOKEN', updated_at: '2024-11-02T08:00:00Z' },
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
    `      - uses: ${run.uses}`,
    '      - run: ./x.sh',
    '        env:',
    ...run.secrets.map(name => `          ${name}: \${{ secrets.${name} }}`),
    '',
  ].join('\n');

function collectionFor(incident) {
  return {
    schema: COLLECTION_SCHEMA,
    repository: REPOSITORY,
    visibility: 'private',
    repoCreatedAt: '2020-01-01T00:00:00.000Z',
    incidentId: incident.id,
    period: incident.period,
    window: { start: '2025-02-10T00:00:00Z', end: incident.period.end },
    collectedAt: '2025-03-17T00:00:00.000Z',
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
      headSha: HEAD_SHA,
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
    contents: Object.fromEntries(RUNS.map(run => [run.file, workflowOf(run)])),
    files: Object.fromEntries(
      RUNS.map(run => [`${HEAD_SHA}:${pathOf(run)}`, run.file])
    ),
  };
}

/** What the answer rests on: shown with the inputs and with the answer, so that both start from the same facts. */
const PREMISES = [
  'What is known about this incident:',
  '  - In the period every version tag of the action, v45 too, is reported to have pointed to the malicious code',
  '    (the public advisory says multiple tags; that it was every tag is an assumption, to be on the safe side).',
  '  - The malicious code read the memory of the runner. GitHub normally gives a job only the secrets its workflow',
  '    refers to, but this tool cannot prove what was in memory, so it lists the other secrets of the repository',
  '    apart, as an upper bound.',
  '  - A secret counts as updated only when it was updated after the end of the period.',
];

/** What a person would have to read to answer the question by hand: the runs, their workflows and the secret dates. */
export function demoInputs(incident) {
  return [
    `DEMO, made-up data: ${REPOSITORY} does not exist. Nothing was sent, and no token was used.`,
    '',
    `Incident: ${incident.title}`,
    `Period: ${incident.period.start} to ${incident.period.end}`,
    '',
    ...PREMISES,
    '',
    'By hand: which runs used the compromised action in the period, which secrets could they reach, and which of',
    'those were not updated since? Write down your answer, then compare it with `ceviora-replay demo`.',
    ...RUNS.flatMap(run => [
      '',
      `--- run ${run.id}, ${run.at}, ${pathOf(run)}`,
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
  return [
    'Answer:',
    `  Replace now (an affected job used it, not updated since): ${names(s => s.tier === 'certain' && open(s))}`,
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
    '  - It revokes and rotates nothing. "Rotated" means that the secret was updated in GitHub after the period.',
    '    It does not mean that the old value was revoked: check that at the service that issued it.',
    '',
    'See the same data without the answer: ceviora-replay demo --inputs',
    'Your own repository: ceviora-replay --help (needs a read-only token)',
    '',
  ].join('\n');
}
