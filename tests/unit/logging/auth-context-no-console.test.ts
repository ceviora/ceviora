// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  join(process.cwd(), 'contexts', 'AuthContext.tsx'),
  'utf8'
);

describe('contexts/AuthContext.tsx logging', () => {
  it('does not call console.*', () => {
    expect(source).not.toMatch(/\bconsole\./);
  });

  it('has no eslint-disable for no-console', () => {
    expect(source).not.toMatch(/eslint-disable[^\n]*no-console/);
  });

  it('uses the standard logger', () => {
    expect(source).toContain('@/app/lib/monitoring/logger');
  });
});
