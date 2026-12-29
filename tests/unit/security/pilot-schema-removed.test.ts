// @vitest-environment node
/**
 * Last step of the pilot removal: the tables, enums and the `users` columns
 * that only the pilot used are gone from the Prisma schema. pilot-removed.test.ts keeps checking that no code reads
 * them; this file checks the schema itself, so a later edit cannot bring a pilot table back with no code using it.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const schema = readFileSync(
  resolve(__dirname, '../../../prisma/schema.prisma'),
  'utf8'
);

/** The body of `model <name> { ... }`, or null when the model is not in the schema. */
function modelBody(name: string): string | null {
  // Any spacing Prisma accepts: `model X {`, `model  X{`, the body on the same line
  const match = new RegExp(
    `^\\s*model\\s+${name}\\s*\\{([\\s\\S]*?)^\\s*\\}`,
    'm'
  ).exec(schema);
  return match ? match[1]! : null;
}

/** The schema without `//` and `///` comments: names in prose do not count as schema elements. */
const code = schema.replace(/\/\/.*$/gm, '');

/** Names that only the pilot used: these may not appear anywhere, not even in a comment that speaks as if they existed. */
const PILOT_ONLY = [
  'PilotEnrollment',
  'PilotMetric',
  'PilotCheckIn',
  'FeedbackRequest',
  'SystemNotification',
  'PilotEnrollmentStatus',
  'PilotCheckInType',
  'PilotCheckInStatus',
  'FeedbackRequestStatus',
  'IssueSeverity',
  'IssueStatus',
];

const MODELS = [
  'PilotEnrollment',
  'PilotMetric',
  'PilotCheckIn',
  'FeedbackRequest',
  'Feedback',
  'Issue',
  'SystemNotification',
];

const ENUMS = [
  'PilotEnrollmentStatus',
  'PilotCheckInType',
  'PilotCheckInStatus',
  'FeedbackRequestStatus',
  'IssueSeverity',
  'IssueStatus',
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

describe('the pilot schema is removed (pilot PR-C)', () => {
  it.each(MODELS)('model %s is not in the schema', name => {
    expect(modelBody(name)).toBeNull();
    expect(schema).not.toMatch(new RegExp(`^\\s*model\\s+${name}\\b`, 'm'));
    // Not as a field type or a relation either. `Issue` and `Feedback` are ordinary words, so comments are left out
    expect(code).not.toMatch(new RegExp(`\\b${name}\\b`));
  });

  it.each(PILOT_ONLY)('%s is not named anywhere, comments included', name => {
    expect(schema).not.toMatch(new RegExp(`\\b${name}\\b`));
  });

  it.each(ENUMS)('enum %s is not in the schema', name => {
    expect(schema).not.toMatch(new RegExp(`^\\s*enum\\s+${name}\\b`, 'm'));
    expect(code).not.toMatch(new RegExp(`\\b${name}\\b`));
  });

  it.each(TABLES)('no model maps to the table %s', table => {
    // `@@map("t")`, `@@map( "t" )` and `@@map(name: "t")` all name the table
    expect(schema).not.toMatch(
      new RegExp(`@@map\\(\\s*(?:name\\s*:\\s*)?"${table}"\\s*\\)`)
    );
    // `prisma db pull` names a model after its table and writes no @@map
    expect(schema).not.toMatch(new RegExp(`^\\s*model\\s+${table}\\b`, 'm'));
  });

  it('users has no metadata column and no relation to a pilot model', () => {
    const user = modelBody('User');
    expect(user).not.toBeNull();
    expect(user).not.toMatch(/^\s*metadata\s/m);
    for (const field of [
      'pilotEnrollment',
      'pilotMetrics',
      'pilotCheckIns',
      'feedbackRequests',
      'feedback',
      'issues',
    ]) {
      expect(user).not.toMatch(new RegExp(`^\\s*${field}\\s`, 'm'));
    }
  });

  it('the checks above can see a model and a field that are present', () => {
    // Guards the parser: if modelBody stopped finding models, every check above would pass for the wrong reason
    expect(modelBody('User')).toMatch(/^\s*email\s+String/m);
    expect(modelBody('Session')).not.toBeNull();
  });
});
