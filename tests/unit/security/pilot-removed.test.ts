// @vitest-environment node
/**
 * The pilot feature (its admin API and screen, e-mails, metrics, retention and documents) was removed on 2026-12-03.
 * Nothing may bring it back by accident: the removed paths stay gone, no code reads the tables and enums that only the
 * pilot used (the tables themselves are dropped in a later change),
 * and the public API description, the environment template and the compose file no longer mention it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

const REMOVED_PATHS = [
  'app/api/admin/pilot',
  'app/dashboard/admin/pilot',
  'app/lib/pilot',
  'app/lib/email/sender.ts',
  'app/lib/monitoring/health.ts',
  'app/lib/audit/logger.ts',
  'app/lib/security/rate-limiter.ts',
  'app/lib/features/featureFlags.ts',
  'docs/pilot',
];

const DELEGATES = [
  'pilotEnrollment',
  'pilotMetric',
  'pilotCheckIn',
  'feedbackRequest',
  'feedback',
  'issue',
  'systemNotification',
];

const TABLES = [
  'pilot_enrollments',
  'pilot_metrics',
  'pilot_check_ins',
  'feedback_requests',
  'feedback',
  'issues',
  'system_notifications',
];

const ENUMS = [
  'PilotEnrollmentStatus',
  'PilotCheckInType',
  'PilotCheckInStatus',
  'FeedbackRequestStatus',
  'IssueSeverity',
  'IssueStatus',
];

const SKIPPED_DIRS = new Set(['node_modules', '.next', 'generated']);

function sourceFiles(entry: string): string[] {
  const full = join(root, entry);
  if (!existsSync(full)) return [];
  if (statSync(full).isFile()) return [entry];
  return readdirSync(full, { withFileTypes: true }).flatMap(item => {
    if (SKIPPED_DIRS.has(item.name)) return [];
    const child = join(entry, item.name);
    if (item.isDirectory()) return sourceFiles(child);
    return /\.(ts|tsx|mjs|cjs|js)$/.test(item.name) ? [child] : [];
  });
}

const CODE = [
  'app',
  'lib',
  'contexts',
  'hooks',
  'types',
  'server.ts',
  'worker.ts',
  'scripts',
].flatMap(sourceFiles);

const offenders = (pattern: RegExp) =>
  CODE.filter(file => pattern.test(read(file))).map(file =>
    relative('.', file)
  );

describe('the pilot feature is gone', () => {
  it.each(REMOVED_PATHS)('%s does not exist', path => {
    expect(existsSync(join(root, path))).toBe(false);
  });

  it('the scan sees the code it is meant to scan', () => {
    expect(CODE).toContain('server.ts');
    expect(CODE).toContain('app/api/_lib/jobs/crawler-jobs.ts');
  });

  it.each(DELEGATES)('no code reads the %s model', delegate => {
    const pattern = new RegExp(`\\.\\s*${delegate}\\s*\\.\\s*[a-zA-Z]+\\s*\\(`);
    expect(offenders(pattern)).toEqual([]);
  });

  // `feedback` and `issues` are common words: they count as a table only after a SQL keyword. The other names are
  // specific enough to count at a word boundary anywhere in a file.
  it.each(TABLES)('no code names the %s table', table => {
    const afterKeyword = `\\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\\s+(?:"?public"?\\.)?"?${table}\\b`;
    const specific = ['feedback', 'issues'].includes(table)
      ? ''
      : `|\\b${table}\\b`;
    expect(offenders(new RegExp(afterKeyword + specific, 'i'))).toEqual([]);
  });

  it.each(ENUMS)('no code uses the %s enum', name => {
    expect(offenders(new RegExp(`\\b${name}\\b`))).toEqual([]);
  });

  it('the OpenAPI description has no pilot path', () => {
    const paths = Object.keys(
      (
        JSON.parse(read('app/api/docs/openapi.generated.json')) as {
          paths: Record<string, unknown>;
        }
      ).paths
    );
    expect(paths.filter(path => path.includes('/pilot'))).toEqual([]);
  });

  it.each(['PILOT_FEEDBACK_EMAIL', 'PILOT_SUPPORT_EMAIL', 'PILOT_DOCS_URL'])(
    '.env.example does not define %s',
    name => {
      expect(read('.env.example')).not.toContain(name);
    }
  );

  it('no compose file sets ENABLE_PILOT_FEATURES', () => {
    for (const file of [
      'docker-compose.yml',
      'docker-compose.dev.yml',
      'docker-compose.pilot.yml',
    ]) {
      expect(read(file)).not.toContain('ENABLE_PILOT_FEATURES');
    }
  });
});
