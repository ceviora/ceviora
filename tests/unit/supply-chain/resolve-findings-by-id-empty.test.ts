// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/lib/generated/prisma/client';
import { resolveFindingsById } from '@/app/lib/supply-chain/findings';

describe('resolveFindingsById', () => {
  it('resolves nothing and runs no statement for an empty list of ids', async () => {
    const executeRaw = vi.fn();
    const tx = {
      $executeRaw: executeRaw,
    } as unknown as Prisma.TransactionClient;
    expect(await resolveFindingsById(tx, 'p', [], new Date())).toBe(0);
    expect(executeRaw).not.toHaveBeenCalled();
  });
});
