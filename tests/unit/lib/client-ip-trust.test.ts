// @vitest-environment node
/**
 * The client-address headers are believed only while server.ts has marked the process as normalizing them. A path that
 * skips server.ts (for example `pnpm dev:next`) lets a client write them, so without the mark getClientIp() and the
 * loggers ignore the client address (neither logger ever reads `x-user-id`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CLIENT_IP_HEADER,
  clearClientIpHeadersTrusted,
  clientIpHeadersTrusted,
  markClientIpHeadersTrusted,
} from '@/lib/client-ip-header';
import {
  UNTRUSTED_HEADERS,
  getClientIp,
  normalizeClientIpHeaders,
} from '@/lib/client-ip';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';
import { logger as apiLogger } from '@/app/api/_lib/logger';
import { logger as rootLogger } from '@/app/lib/monitoring/logger';

const wasTrusted = clientIpHeadersTrusted();
afterEach(() => {
  if (wasTrusted) markClientIpHeadersTrusted();
  else clearClientIpHeadersTrusted();
});

const request = () =>
  new NextRequest('http://localhost:33000/api/x', {
    method: 'POST',
    headers: {
      [CLIENT_IP_HEADER]: '198.51.100.7',
      'x-user-id': 'victim',
    },
  });

describe('without the mark (a path that skips server.ts)', () => {
  beforeEach(() => clearClientIpHeadersTrusted());

  it('is not trusted', () => {
    expect(clientIpHeadersTrusted()).toBe(false);
  });

  it('getClientIp answers unknown even when the header is present', () => {
    expect(getClientIp(request())).toBe('unknown');
  });

  it('the isomorphic logger ignores the client address and x-user-id', () => {
    const ctx = new IsomorphicLogger().getRequestContext(request());
    expect(ctx.ip).toBe('unknown');
    expect(ctx.userId).toBeUndefined();
  });

  it('the API logger ignores the client address and x-user-id', () => {
    const ctx = apiLogger.getRequestContext(request());
    expect(ctx.ip).toBe('unknown');
    expect(ctx.userId).toBeUndefined();
  });

  it('an environment variable alone does not make the headers trusted', () => {
    process.env['CEVIORA_CLIENT_IP_HEADERS_NORMALIZED'] = 'true';
    try {
      expect(clientIpHeadersTrusted()).toBe(false);
      expect(getClientIp(request())).toBe('unknown');
    } finally {
      delete process.env['CEVIORA_CLIENT_IP_HEADERS_NORMALIZED'];
    }
  });

  it('warns once per process that the address is unknown', () => {
    const g = globalThis as unknown as Record<symbol, unknown>;
    delete g[Symbol.for('ceviora.clientIpUntrustedWarned')];
    const warn = vi.spyOn(rootLogger, 'warn').mockImplementation(() => {});
    try {
      getClientIp(request());
      getClientIp(request());
      getClientIp({ headers: new Headers() });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('server.ts');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('with the mark (server.ts normalizes the headers)', () => {
  beforeEach(() => markClientIpHeadersTrusted());

  it('is trusted', () => {
    expect(clientIpHeadersTrusted()).toBe(true);
  });

  it('getClientIp reads the header; a malformed or absent one is unknown', () => {
    expect(getClientIp(request())).toBe('198.51.100.7');
    expect(
      getClientIp({ headers: new Headers({ [CLIENT_IP_HEADER]: 'nope' }) })
    ).toBe('unknown');
    expect(getClientIp({ headers: new Headers() })).toBe('unknown');
  });

  it('the isomorphic logger uses the client address, and never x-user-id', () => {
    const ctx = new IsomorphicLogger().getRequestContext(request());
    expect(ctx.ip).toBe('198.51.100.7');
    expect(ctx.userId).toBeUndefined();
  });

  it('the API logger uses the client address, and never x-user-id', () => {
    const ctx = apiLogger.getRequestContext(request());
    expect(ctx.ip).toBe('198.51.100.7');
    expect(ctx.userId).toBeUndefined();
  });

  it('does not warn', () => {
    const warn = vi.spyOn(rootLogger, 'warn').mockImplementation(() => {});
    try {
      delete (globalThis as unknown as Record<symbol, unknown>)[
        Symbol.for('ceviora.clientIpUntrustedWarned')
      ];
      getClientIp(request());
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('server.ts', () => {
  const src = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');

  it('marks the process before it creates the HTTP server that handles requests', () => {
    const mark = src.indexOf('\nmarkClientIpHeadersTrusted();');
    const handler = src.indexOf('createServer(');
    expect(mark).toBeGreaterThan(0);
    expect(handler).toBeGreaterThan(mark);
  });

  it('normalizes the headers in the request handler it marks for', () => {
    expect(src).toContain('normalizeClientIpHeaders(req, proxyHops)');
  });
});

describe('normalizeClientIpHeaders removes every untrusted header', () => {
  it('lists x-remote-addr and x-user-id among them', () => {
    expect(UNTRUSTED_HEADERS).toEqual(
      expect.arrayContaining(['x-remote-addr', 'x-user-id'])
    );
  });

  it.each([...UNTRUSTED_HEADERS])('%s', name => {
    const headers: Record<string, string | string[] | undefined> = {
      [name]: 'client-written',
    };
    normalizeClientIpHeaders(
      { headers, socket: { remoteAddress: '203.0.113.9' } },
      0
    );
    expect(headers[name]).toBeUndefined();
  });
});

describe('the mark is read as an own property of globalThis', () => {
  it('a symbol put on Object.prototype does not make the headers trusted', () => {
    clearClientIpHeadersTrusted();
    const key = Symbol.for('ceviora.clientIpHeadersNormalized');
    Object.defineProperty(Object.prototype, key, {
      value: true,
      configurable: true,
    });
    try {
      expect(clientIpHeadersTrusted()).toBe(false);
    } finally {
      delete (Object.prototype as unknown as Record<symbol, unknown>)[key];
    }
  });
});
