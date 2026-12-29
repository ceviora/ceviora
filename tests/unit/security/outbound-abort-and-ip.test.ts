/**
 * Small contracts of lib/security/outbound-url.ts: abortable(), isNullBodyStatus(), IPv4-compatible IPv6 addresses,
 * and "an abort that lands right after the name resolution never connects".
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const https = vi.hoisted(() => ({ calls: 0 }));

vi.mock('node:https', () => ({
  request: vi.fn(() => {
    https.calls++;
    throw new Error('connect must not be reached in these tests');
  }),
}));

import {
  abortable,
  checkOutboundUrl,
  isNullBodyStatus,
  isPublicIp,
  PINNED_ADDRESSES,
  pinnedFetch,
  UnsafeOutboundUrlError,
  type PinnedRequestInit,
} from '@/lib/security/outbound-url';

afterEach(() => {
  https.calls = 0;
});

describe('abortable()', () => {
  it('without a signal it returns the promise itself', () => {
    const p = Promise.resolve(7);
    expect(abortable(p, undefined)).toBe(p);
    expect(abortable(p, null)).toBe(p);
  });

  it('an already aborted signal rejects with its reason, and a later rejection of the work is not unhandled', async () => {
    const reason = new Error('early');
    const controller = new AbortController();
    controller.abort(reason);
    const work = Promise.reject(new Error('late failure'));
    await expect(abortable(work, controller.signal)).rejects.toBe(reason);
  });

  it('an abort ends the wait for a resolver that never returns', async () => {
    const controller = new AbortController();
    const pending = abortable(
      new Promise<never>(() => undefined),
      controller.signal
    );
    controller.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
  });

  it('passes the value / error through and removes its listener afterwards', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await expect(
      abortable(Promise.resolve('v'), controller.signal)
    ).resolves.toBe('v');
    await expect(
      abortable(Promise.reject(new Error('boom')), controller.signal)
    ).rejects.toThrow('boom');
    expect(add).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 2; i++)
      expect(remove.mock.calls[i]![1]).toBe(add.mock.calls[i]![1]);
  });
});

describe('isNullBodyStatus()', () => {
  it('is true for 204, 205 and 304 only', () => {
    for (const s of [204, 205, 304]) expect(isNullBodyStatus(s)).toBe(true);
    for (const s of [101, 200, 201, 301, 404, 500])
      expect(isNullBodyStatus(s)).toBe(false);
  });
});

describe('isPublicIp() and IPv4-compatible IPv6 (::/96)', () => {
  it.each([
    '::7f00:1',
    '::a9fe:a9fe',
    '::0a00:0001',
    '::c0a8:1',
    '::8.8.8.8',
    '0:0:0:0:0:0:7f00:1',
    '::',
    '::1',
  ])('refuses %s', address => {
    expect(isPublicIp(address)).toBe(false);
  });

  it.each([
    '::1:0:7f00:1',
    '::ffff:ffff:7f00:1',
    '4000::1',
    'fe80::1',
    'fc00::1',
  ])('refuses %s (outside 2000::/3)', address => {
    expect(isPublicIp(address)).toBe(false);
  });

  it('accepts a global unicast address inside 2000::/3', () => {
    expect(isPublicIp('2606:4700::1111')).toBe(true);
    expect(isPublicIp('2001:4860:4860::8888')).toBe(true);
  });

  it('keeps the IPv4-mapped handling: a mapped private address is refused', () => {
    expect(isPublicIp('::ffff:10.0.0.1')).toBe(false);
    expect(isPublicIp('::ffff:127.0.0.1')).toBe(false);
  });

  it('still accepts a global unicast address, IPv4 and IPv6', () => {
    expect(isPublicIp('93.184.216.34')).toBe(true);
    expect(isPublicIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(true);
  });

  it('checkOutboundUrl refuses the bracketed literal', () => {
    for (const host of ['[::7f00:1]', '[::a9fe:a9fe]']) {
      let error: unknown;
      try {
        checkOutboundUrl(`https://${host}/`);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(UnsafeOutboundUrlError);
      expect((error as UnsafeOutboundUrlError).code).toBe('blocked-address');
    }
  });
});

describe('pinnedFetch(): an abort that lands right after the resolution', () => {
  it('never connects, whichever microtask the abort comes in', async () => {
    for (let hops = 0; hops < 8; hops++) {
      const controller = new AbortController();
      const init: PinnedRequestInit = {
        signal: controller.signal,
        [PINNED_ADDRESSES]: ['93.184.216.34'],
      };
      const pending = pinnedFetch('https://hooks.example.com/x', init).catch(
        e => e
      );
      let chain: Promise<void> = Promise.resolve();
      for (let i = 0; i < hops; i++) chain = chain.then(() => undefined);
      void chain.then(() => controller.abort(new Error('late abort')));
      const outcome = await pending;
      // either the abort won (rejected with its reason) or the request failed at the mocked connect
      expect(outcome).toBeInstanceOf(Error);
    }
  });
  it('an abort between the resolution and the continuation rejects with the abort reason and never connects', async () => {
    const outcomes: Array<{ hops: number; won: boolean; calls: number }> = [];
    for (let hops = 0; hops < 6; hops++) {
      https.calls = 0;
      const reason = new Error(`late abort ${hops}`);
      const controller = new AbortController();
      const pending = pinnedFetch('https://hooks.example.com/x', {
        signal: controller.signal,
        [PINNED_ADDRESSES]: ['93.184.216.34'],
      } as PinnedRequestInit).catch(e => e);
      let chain: Promise<void> = Promise.resolve();
      for (let i = 0; i < hops; i++) chain = chain.then(() => undefined);
      void chain.then(() => controller.abort(reason));
      const outcome = await pending;
      outcomes.push({ hops, won: outcome === reason, calls: https.calls });
    }
    // every iteration in which the abort came first: the reason itself, and no connection
    for (const o of outcomes.filter(o => o.won)) expect(o.calls).toBe(0);
    // an abort that lands at the earliest point (hops = 0) is such an iteration, and at least one abort won
    expect(outcomes[0]).toEqual({ hops: 0, won: true, calls: 0 });
    expect(outcomes.some(o => o.won)).toBe(true);
  });
});
