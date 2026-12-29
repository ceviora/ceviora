/**
 * Development authentication bypass (a built-in user when there is no token, and the related shortcuts in
 * verifyAuth). It used to be on for every NODE_ENV=development process; the always-on dev server is reachable from
 * the LAN (ALLOWED_DEV_ORIGINS), so anyone on the network was treated as ADMIN without logging in.
 * Now it is opt-in: NODE_ENV=development AND DEV_AUTH_BYPASS=true, and only while the server listens on loopback
 * (BIND_HOST=127.0.0.1 / localhost; see server.ts) and, for a socket, the peer is on loopback. Never in production.
 */
export function isDevAuthBypassEnabled(remoteAddress?: string | null): boolean {
  if (process.env['NODE_ENV'] !== 'development' || process.env['DEV_AUTH_BYPASS'] !== 'true') return false;
  // The server must listen on loopback only (server.ts sets CEVIORA_BIND_LOOPBACK from its bind address). Without a
  // trustworthy remote address on an HTTP request (X-Forwarded-For is client-controlled), that is the only
  // signal that the caller is on this machine. Fail closed when it is not set.
  if (process.env['CEVIORA_BIND_LOOPBACK'] !== 'true') return false;
  // A Socket.IO connection also has its own remote address (handshake.address).
  if (remoteAddress !== undefined) return isLoopbackAddress(remoteAddress);
  return true;
}

/** 127.0.0.0/8, ::1 and their IPv4-mapped forms. */
export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  const a = address.trim().toLowerCase().replace(/^::ffff:/, '');
  return a === '::1' || /^127(\.\d{1,3}){3}$/.test(a);
}

/** True when a listen host keeps the server reachable from this machine only. `undefined` listens on all interfaces. */
export function isLoopbackHost(host: string | null | undefined): boolean {
  return host === 'localhost' || isLoopbackAddress(host);
}

/**
 * The built-in user of the opt-in bypass (matches the seeded admin@ceviora.local). Only callers that already checked
 * isDevAuthBypassEnabled() may use it.
 */
export const DEV_BYPASS_USER = {
  id: '46b32e5f-7db6-4a3c-aad1-e1393de1913a',
  email: 'admin@ceviora.local',
  role: 'ADMIN',
  name: 'Admin User',
} as const;
