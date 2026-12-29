import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UNTRUSTED_CLIENT_IP_WARNING } from '@/lib/client-ip';

describe('scripts/smoke-server.sh', () => {
  it('greps the app log for exactly the warning getClientIp logs without the mark', () => {
    const script = readFileSync(
      resolve(__dirname, '../../../scripts/smoke-server.sh'),
      'utf8'
    );
    expect(script).toContain(
      `grep -qF "${UNTRUSTED_CLIENT_IP_WARNING}" "$LOG"`
    );
  });
});
