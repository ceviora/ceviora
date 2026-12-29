/**
 * The job that follows a registration: queued with a stable id; a queue that is down, slow or throws a non-Error is
 * logged and answered with false, never thrown (the registration has already committed).
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  add: vi.fn(),
  getQueueManager: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: h.getQueueManager,
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() },
}));

beforeEach(() => {
  vi.clearAllMocks();
  h.getQueueManager.mockReturnValue({ getQueue: () => ({ add: h.add }) });
});
afterEach(() => vi.useRealTimers());

describe('enqueueFeedFetch', () => {
  it('adds one job for the feed with a stable id and returns true', async () => {
    h.add.mockResolvedValue({});
    const { enqueueFeedFetch } = await import('@/app/lib/news/enqueue');
    await expect(enqueueFeedFetch('f-1')).resolves.toBe(true);
    const [, data, options] = h.add.mock.calls[0]!;
    expect(data).toMatchObject({ feedId: 'f-1' });
    expect(options.jobId).toBe('news-feed-first-f-1');
    // BullMQ refuses ':' in a custom id
    expect(options.jobId).not.toContain(':');
  });

  it('gives up after 3 seconds when the queue never answers, and returns false', async () => {
    vi.useFakeTimers();
    h.add.mockImplementation(() => new Promise(() => {}));
    const { enqueueFeedFetch, ENQUEUE_TIMEOUT_MS } =
      await import('@/app/lib/news/enqueue');
    expect(ENQUEUE_TIMEOUT_MS).toBe(3000);
    const result = enqueueFeedFetch('f-1');
    await vi.advanceTimersByTimeAsync(ENQUEUE_TIMEOUT_MS + 1);
    await expect(result).resolves.toBe(false);
    expect(h.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not enqueue'),
      { error: 'enqueue timeout' }
    );
  });

  it('returns false when the queue manager throws', async () => {
    h.getQueueManager.mockImplementation(() => {
      throw new Error('redis down');
    });
    const { enqueueFeedFetch } = await import('@/app/lib/news/enqueue');
    await expect(enqueueFeedFetch('f-1')).resolves.toBe(false);
  });

  it('returns false when something that is not an Error is thrown', async () => {
    h.add.mockRejectedValue('plain string');
    const { enqueueFeedFetch } = await import('@/app/lib/news/enqueue');
    await expect(enqueueFeedFetch('f-1')).resolves.toBe(false);
    expect(h.warn).toHaveBeenCalledWith(expect.any(String), {
      error: 'plain string',
    });
  });
});
