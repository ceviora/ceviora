import { describe, expect, it } from 'vitest';
import { applicationSources } from '../_shared/source-files';

/**
 * The mark that makes getClientIp() trust the client-address header says "server.ts normalizes the headers". Only
 * server.ts may set it; any other caller would vouch for a path that never ran normalizeClientIpHeaders().
 */
describe('who can mark client-address headers as trusted', () => {
  const sources = applicationSources();

  it('only server.ts calls markClientIpHeadersTrusted(', () => {
    expect(sources.length).toBeGreaterThan(100);
    const callers = sources
      .filter(([, text]) =>
        text
          .replace('function markClientIpHeadersTrusted(', '')
          .includes('markClientIpHeadersTrusted(')
      )
      .map(([rel]) => rel);
    expect(callers).toEqual(['server.ts']);
  });

  it('only lib/client-ip-header.ts and server.ts contain the symbol name', () => {
    const users = sources
      .filter(([, text]) => text.includes('markClientIpHeadersTrusted'))
      .map(([rel]) => rel)
      .sort();
    expect(users).toEqual(['lib/client-ip-header.ts', 'server.ts']);
  });

  it('only lib/client-ip-header.ts names the key of the mark', () => {
    const users = sources
      .filter(([, text]) => text.includes('clientIpHeadersNormalized'))
      .map(([rel]) => rel);
    expect(users).toEqual(['lib/client-ip-header.ts']);
  });
});
