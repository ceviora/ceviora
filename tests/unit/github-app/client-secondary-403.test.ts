import { describe, expect, it, vi } from 'vitest';
import { errorOfResponse, GithubClient } from '@/app/lib/github-app/client';

const NOW = 1_800_000_000_000;
const SECONDARY_BODY = JSON.stringify({
  message:
    'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
});

const clientAnswering = (response: () => Response) => {
  const fetchImpl = vi.fn(async () => response()) as unknown as typeof fetch;
  return new GithubClient({ fetchImpl, timeoutMs: 500, now: () => NOW });
};
const askRepository = (client: GithubClient) =>
  client.getRepository('t', 77n).catch(error => error);

describe('a 403 that has neither retry-after nor an empty budget', () => {
  it('is a secondary limit of at least a minute when the message says so', async () => {
    const error = await askRepository(
      clientAnswering(() => new Response(SECONDARY_BODY, { status: 403 }))
    );
    expect(error).toMatchObject({
      kind: 'rate-limited',
      limit: 'secondary',
      status: 403,
    });
    expect(error.retryAfterMs).toBeGreaterThanOrEqual(60_000);
  });

  it('stays forbidden when the message is about something else', async () => {
    const error = await askRepository(
      clientAnswering(
        () =>
          new Response(JSON.stringify({ message: 'Resource not accessible' }), {
            status: 403,
          })
      )
    );
    expect(error).toMatchObject({ kind: 'forbidden' });
  });

  it('stays forbidden without a body', async () => {
    const error = await askRepository(
      clientAnswering(() => new Response(null, { status: 403 }))
    );
    expect(error).toMatchObject({ kind: 'forbidden' });
  });

  it('stays forbidden when the body is over 4 KiB, even if the message is in it (nothing past the cap is read)', async () => {
    const long = `${' '.repeat(4200)}${SECONDARY_BODY}`;
    const error = await askRepository(
      clientAnswering(() => new Response(long, { status: 403 }))
    );
    expect(error).toMatchObject({ kind: 'forbidden' });
    const declared = await askRepository(
      clientAnswering(
        () =>
          new Response(SECONDARY_BODY, {
            status: 403,
            headers: { 'content-length': '999999' },
          })
      )
    );
    expect(declared).toMatchObject({ kind: 'forbidden' });
  });

  it('stays forbidden when the body cannot be read', async () => {
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new Error('reset'));
      },
    });
    const error = await askRepository(
      clientAnswering(() => new Response(broken, { status: 403 }))
    );
    expect(error).toMatchObject({ kind: 'forbidden' });
  });

  it('does not read the body of any other error (a 404 with the words in it is not-found)', async () => {
    const error = await askRepository(
      clientAnswering(() => new Response(SECONDARY_BODY, { status: 404 }))
    );
    expect(error).toMatchObject({ kind: 'not-found' });
  });

  it('reads no body at all for a status other than 403', async () => {
    const pull = vi.fn();
    const stream = new ReadableStream({ pull }, { highWaterMark: 0 });
    await askRepository(
      clientAnswering(() => new Response(stream, { status: 404 }))
    );
    expect(pull).not.toHaveBeenCalled();
  });

  it('does not look at the message for a status other than 403', () => {
    expect(
      errorOfResponse(
        { status: 500, headers: new Headers() },
        NOW,
        'secondary rate limit'
      )
    ).toMatchObject({ kind: 'server' });
  });
});

describe('the message of a 403 is the message field of a JSON body', () => {
  it('stays forbidden when the words are in another field', async () => {
    const body = JSON.stringify({
      message: 'Resource not accessible',
      documentation_url:
        'https://docs.github.com/rest/overview/rate-limits-for-the-rest-api#about-secondary-rate-limits secondary rate limit',
    });
    const error = await askRepository(
      clientAnswering(() => new Response(body, { status: 403 }))
    );
    expect(error).toMatchObject({ kind: 'forbidden' });
  });

  it.each([
    ['text that is not JSON', 'You have exceeded a secondary rate limit.'],
    ['a message that is not a string', '{"message":["secondary rate limit"]}'],
    ['a JSON value without a message', 'null'],
  ])('stays forbidden for %s', async (_name, body) => {
    const error = await askRepository(
      clientAnswering(() => new Response(body, { status: 403 }))
    );
    expect(error).toMatchObject({ kind: 'forbidden' });
  });
});

describe('a secondary limit never waits for x-ratelimit-reset', () => {
  const FAR = String(NOW / 1000 + 50 * 60);
  it('waits a minute for a 403 whose message names it, with a reset 50 minutes away', async () => {
    const error = await askRepository(
      clientAnswering(
        () =>
          new Response(SECONDARY_BODY, {
            status: 403,
            headers: {
              'x-ratelimit-remaining': '4990',
              'x-ratelimit-reset': FAR,
            },
          })
      )
    );
    expect(error).toMatchObject({
      limit: 'secondary',
      retryAfterMs: 60_000,
    });
  });

  it('waits a minute for a 429 with the same headers', () => {
    expect(
      errorOfResponse(
        {
          status: 429,
          headers: new Headers({
            'x-ratelimit-remaining': '4990',
            'x-ratelimit-reset': FAR,
          }),
        },
        NOW
      ).retryAfterMs
    ).toBe(60_000);
  });

  it('waits a minute for retry-after "soon" with a reset 5 seconds away', () => {
    expect(
      errorOfResponse(
        {
          status: 429,
          headers: new Headers({
            'retry-after': 'soon',
            'x-ratelimit-reset': String(NOW / 1000 + 5),
          }),
        },
        NOW
      ).retryAfterMs
    ).toBe(60_000);
  });

  it('still waits for the reset of a primary limit', () => {
    expect(
      errorOfResponse(
        {
          status: 403,
          headers: new Headers({
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(NOW / 1000 + 90),
          }),
        },
        NOW
      )
    ).toMatchObject({ limit: 'primary', retryAfterMs: 90_000 });
  });
});

describe('a secondary limit with a retry-after that cannot be waited', () => {
  it.each(['', '0', 'soon', '-5', 'NaN'])(
    'waits at least a minute for retry-after %j',
    value => {
      const error = errorOfResponse(
        { status: 429, headers: new Headers({ 'retry-after': value }) },
        NOW
      );
      expect(error).toMatchObject({ limit: 'secondary' });
      expect(error.retryAfterMs).toBe(60_000);
    }
  );

  it('keeps a usable retry-after as GitHub gave it', () => {
    expect(
      errorOfResponse(
        { status: 429, headers: new Headers({ 'retry-after': '7' }) },
        NOW
      ).retryAfterMs
    ).toBe(7000);
  });
});
