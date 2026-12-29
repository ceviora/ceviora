// @vitest-environment node
/**
 * One definition of what the worker and the screens share (ADR-0028): the flag, the evidence shape, "complete", the
 * severities and the installation states. A test per pair keeps the copies that cannot import each other equal.
 */
import { describe, expect, it } from 'vitest';
import { SEVERITIES } from '../../../cli/lib/workflow-rules.mjs';
import { workflowScanEnabled } from '@/app/lib/github/config';
import { workflowScanFlagEnabled } from '@/app/lib/github-app/eligibility';
import { githubAppWorkflowScanEnabled } from '@/app/workers/github-app-sync-worker';
import {
  EVIDENCE_ACTION_RE,
  EvidenceItemSchema,
  EvidenceSchema,
  InstallationStateSchema,
  MAX_EVIDENCE,
  WorkflowScanStatusSchema,
  WorkflowSeveritySchema,
  isCompleteWorkflowScan,
  readWorkflowScanStatus,
} from '@/app/lib/github-app/sync-status';
import { isCompleteScan } from '@/app/lib/github-app/workflow-store';
import {
  isEvidence,
  MAX_EVIDENCE as WORKER_MAX,
} from '@/app/lib/github-app/workflow-hints';
import { ACTION_REPO_RE } from '@/app/lib/github-app/workflow-shapes.mjs';
import { installationState } from '@/app/lib/github/connections';

describe('the flag', () => {
  it('is one function for the worker and the web', () => {
    expect(githubAppWorkflowScanEnabled).toBe(workflowScanFlagEnabled);
    expect(workflowScanEnabled).toBe(workflowScanFlagEnabled);
    for (const [value, on] of [
      ['true', true],
      ['false', false],
      ['TRUE', false],
      ['1', false],
      ['', false],
      [undefined, false],
    ] as const) {
      const env =
        value === undefined ? {} : { GITHUB_APP_WORKFLOW_SCAN_ENABLED: value };
      expect(githubAppWorkflowScanEnabled(env)).toBe(on);
      expect(workflowScanEnabled(env)).toBe(on);
    }
  });
});

describe('the evidence shape', () => {
  const good = [
    { kind: 'dependency', value: 'stripe' },
    { kind: 'dependency', value: '@stripe/stripe-js', weak: true },
    { kind: 'action', value: 'stripe/stripe-cli' },
    { kind: 'file', value: 'vercel.json' },
  ];
  const bad = [
    { kind: 'dependency', value: 'Not An Npm Name' },
    { kind: 'action', value: 'UPPER/case' },
    { kind: 'action', value: 'owner/repo/path' },
    { kind: 'secret', value: 'x' },
    { kind: 'dependency', value: 'stripe', weak: false },
    { kind: 'dependency', value: 'stripe', extra: 1 },
    { kind: 'dependency', value: '' },
    { kind: 'dependency' },
    null,
    'stripe',
  ];

  it('the worker and the screens accept the same items (the worker also needs a file the hint table names)', () => {
    for (const item of good) {
      expect(EvidenceItemSchema.safeParse(item).success).toBe(true);
    }
    expect(isEvidence({ kind: 'dependency', value: 'stripe' })).toBe(true);
    expect(isEvidence({ kind: 'action', value: 'stripe/stripe-cli' })).toBe(
      true
    );
    for (const item of bad) {
      expect(EvidenceItemSchema.safeParse(item).success).toBe(false);
      expect(isEvidence(item)).toBe(false);
    }
    // a well-formed file name the hint table does not know: the screens' reader accepts the shape, the worker stores none
    expect(
      EvidenceItemSchema.safeParse({ kind: 'file', value: 'whatever.json' })
        .success
    ).toBe(true);
    expect(isEvidence({ kind: 'file', value: 'whatever.json' })).toBe(false);
  });

  it('a dependency name is at most 214 characters (a scoped name of 215 is not one)', () => {
    const scoped = (length: number) => {
      const name = 'b'.repeat(length - 1 - 100 - 1);
      return `@${'a'.repeat(100)}/${name}`;
    };
    expect(scoped(214)).toHaveLength(214);
    expect(scoped(215)).toHaveLength(215);
    expect(
      EvidenceItemSchema.safeParse({ kind: 'dependency', value: scoped(214) })
        .success
    ).toBe(true);
    expect(isEvidence({ kind: 'dependency', value: scoped(214) })).toBe(true);
    expect(
      EvidenceItemSchema.safeParse({ kind: 'dependency', value: scoped(215) })
        .success
    ).toBe(false);
    expect(isEvidence({ kind: 'dependency', value: scoped(215) })).toBe(false);
  });

  it('at most MAX_EVIDENCE items per vendor, the same number on both sides', () => {
    expect(WORKER_MAX).toBe(MAX_EVIDENCE);
    const items = Array.from({ length: MAX_EVIDENCE + 1 }, (_, i) => ({
      kind: 'dependency',
      value: `p${i}`,
    }));
    expect(EvidenceSchema.safeParse(items.slice(0, MAX_EVIDENCE)).success).toBe(
      true
    );
    expect(EvidenceSchema.safeParse(items).success).toBe(false);
  });

  it('the action expression is the one of workflow-shapes.mjs', () => {
    expect(EVIDENCE_ACTION_RE.source).toBe(ACTION_REPO_RE.source);
    expect(EVIDENCE_ACTION_RE.flags).toBe(ACTION_REPO_RE.flags);
  });
});

describe('the states and the vocabulary of the screens', () => {
  it('"complete" is one rule for the worker and the screens: ok and no-workflows only', () => {
    for (const status of WorkflowScanStatusSchema.options)
      expect(isCompleteScan(status)).toBe(isCompleteWorkflowScan(status));
    expect(
      WorkflowScanStatusSchema.options.filter(isCompleteWorkflowScan)
    ).toEqual(['ok', 'no-workflows']);
    expect(isCompleteWorkflowScan('OK')).toBe(false);
    expect(isCompleteWorkflowScan('')).toBe(false);
  });

  it('reads a value that is not a state as error', () => {
    for (const bad of ['', 'OK', 'done', null, undefined, 1, {}])
      expect(readWorkflowScanStatus(bad)).toBe('error');
  });

  it('the severities are those of the CLI rules', () => {
    expect(WorkflowSeveritySchema.options).toEqual(SEVERITIES);
  });

  it('the installation states are the ones installationState gives', () => {
    expect(InstallationStateSchema.options).toEqual([
      'active',
      'suspended',
      'removed',
    ]);
    for (const row of [
      { removedAt: null, suspendedAt: null },
      { removedAt: null, suspendedAt: new Date() },
      { removedAt: new Date(), suspendedAt: null },
      { removedAt: new Date(), suspendedAt: new Date() },
    ])
      expect(
        InstallationStateSchema.safeParse(installationState(row)).success
      ).toBe(true);
    expect(InstallationStateSchema.safeParse('gone').success).toBe(false);
  });
});
