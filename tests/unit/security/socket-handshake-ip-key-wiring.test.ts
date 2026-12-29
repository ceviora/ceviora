// @vitest-environment node
/**
 * server.ts must count Socket.IO handshakes per socketHandshakeIpKey(clientIP) (an IPv6 address rounded to its /64),
 * not per raw address: the behaviour of the helper is tested elsewhere, this pins that the handshake uses it.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const server = readFileSync(resolve(process.cwd(), 'server.ts'), 'utf8');

describe('Socket.IO handshake rate-limit key', () => {
  it('imports socketHandshakeIpKey from the socket identity module', () => {
    expect(server).toMatch(
      /import\s*\{[^}]*\bsocketHandshakeIpKey\b[^}]*\}\s*from\s*'\.\/app\/lib\/auth\/socket-identity'/
    );
  });

  it('the handshake counts the key made by socketHandshakeIpKey, never the raw address', () => {
    const keyed =
      /const\s+(\w+)\s*=\s*socketHandshakeIpKey\(\s*clientIP\s*\)/.exec(server);
    expect(keyed).not.toBeNull();
    expect(server).toMatch(
      new RegExp(`checkRateLimit\\(\\s*${keyed![1]}\\s*\\)`)
    );
    expect(server).not.toMatch(/checkRateLimit\(\s*clientIP\b/);
  });
});
