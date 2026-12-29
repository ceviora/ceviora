/**
 * The reader of GET /api/teams/[teamId]/workflow-findings. An item of an unexpected shape makes the whole answer an
 * error: a list that quietly dropped it would look cleaner than the truth.
 */
import { isObject } from '../_shared/http';
import { readFinding } from '../projects/workflow-model';
import type { WorkflowFindingsPage } from './api';
import type { WorkflowItem } from './model';

const obj = (v: unknown): Record<string, unknown> | null =>
  isObject(v) ? v : null;
const isStr = (v: unknown): v is string => typeof v === 'string';

export function readWorkflowFindings(
  body: unknown
): WorkflowFindingsPage | undefined {
  const b = obj(body);
  if (!b || typeof b['enabled'] !== 'boolean' || !Array.isArray(b['findings']))
    return undefined;
  const findings: WorkflowItem[] = [];
  for (const raw of b['findings']) {
    const base = readFinding(raw);
    const r = obj(raw);
    const project = obj(r?.['project']);
    if (
      !base ||
      !r ||
      !project ||
      !isStr(project['id']) ||
      !isStr(project['name']) ||
      !isStr(project['slug']) ||
      !isStr(r['repository'])
    )
      return undefined;
    findings.push({
      ...base,
      project: {
        id: project['id'],
        name: project['name'],
        slug: project['slug'],
      },
      repository: r['repository'],
      lineMayShift: r['lineMayShift'] === true,
    });
  }
  return {
    enabled: b['enabled'],
    stopped: b['stopped'] === true,
    findings,
    truncated: b['truncated'] === true,
  };
}
