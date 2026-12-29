English | [日本語](./0004-socket-io-dual-token-authentication.ja.md)

# ADR-0004: Socket.IO Dual-Token Authentication Architecture

**Status**: Accepted  
**Date**: 2025-08-11  
**Author**: 00_PRINCIPAL_TECH_LEAD

## Context

The Ceviora security monitoring platform requires real-time WebSocket communication for:

- Live security alert notifications
- Crawler execution monitoring
- Team collaboration features
- Dashboard real-time updates

The initial implementation encountered a critical authentication failure where Socket.IO connections were failing with "jwt malformed" errors. Investigation revealed a fundamental architectural mismatch between httpOnly cookie-based authentication (secure but inaccessible to JavaScript) and Socket.IO's requirement to send tokens during the WebSocket handshake.

## Problem Statement

1. **Security Requirement**: JWT tokens must be stored in httpOnly cookies to prevent XSS attacks
2. **Technical Constraint**: Socket.IO client-side JavaScript cannot access httpOnly cookies
3. **Failed Approach**: Using placeholder string 'authenticated' caused JWT verification failures
4. **User Impact**: Real-time features completely broken, degraded user experience

## Decision

Implement a **Dual-Token Authentication Strategy**:

1. **Primary Authentication (HTTP Requests)**
   - Continue using httpOnly cookies for standard API requests
   - Tokens: `access_token` (`JWT_EXPIRES_IN`, default 15 minutes) and `refresh_token` (30 days, absolute; `POST /api/auth/refresh` rotates it, ADR-0027)
   - Update 2026-11-15: in production the cookies are named `__Host-access_token` / `__Host-refresh_token` (Secure, Path=/, no Domain, HttpOnly, SameSite=Lax), so a sibling subdomain cannot plant a session. Each environment reads only the name it writes (production: `__Host-`, elsewhere: the plain name). Names, attributes, reading and deletion live only in `app/api/_lib/auth/session-cookie.ts`. Sessions are minted only by same-origin browser POSTs (`SESSION_MINTING_PATHS`).
   - Update 2026-11-16: the refresh token is read by `POST /api/auth/refresh` (and logout, `proxy.ts`, the login page) and is backed by a `Session` row that is rotated on every use and revoked on logout, password change and detected reuse (ADR-0027).
   - Maximum security for traditional HTTP endpoints

2. **WebSocket-Specific Token**
   - Generate separate short-lived JWT for Socket.IO connections
   - Token type: `{ type: 'websocket' }` to distinguish from regular tokens
   - Expiry: the earlier of the access token's expiry and now + 1 hour (it carries the access token's `iat`; the browser asks again when it needs more)
   - Returned in JSON response body (not cookies)
   - Stored in React component memory only

## Implementation Details

### Server-Side Changes

```typescript
// auth.ts - New WebSocket token functions
export function signWebSocketToken(payload: JwtPayload) {
  const secret = getEnv('JWT_SECRET');
  const expiresIn = '15m'; // Short-lived for security
  return jwt.sign({ ...payload, type: 'websocket' }, secret, {
    algorithm: 'HS256',
    expiresIn,
  });
}

// server.ts - Socket.IO authentication middleware
io.use(async (socket, next) => {
  const token = socket.handshake.auth.token;
  const decoded = jwt.verify(token, process.env.JWT_SECRET);

  // Verify this is a WebSocket token
  if (decoded.type !== 'websocket') {
    return next(new Error('Invalid token type'));
  }

  // Validate user exists
  const user = await prisma.user.findUnique({
    where: { id: decoded.sub },
  });

  if (!user) {
    return next(new Error('User not found'));
  }

  socket.data.userId = user.id;
  next();
});
```

### Client-Side Changes

```typescript
// AuthContext.tsx - Token management with auto-refresh
const [token, setToken] = useState<string | null>(null); // WebSocket token
const tokenRefreshTimeoutRef = useRef<NodeJS.Timeout>();

// Auto-refresh WebSocket token 2 minutes before expiry
if (data.wsToken) {
  tokenRefreshTimeoutRef.current = setTimeout(
    () => {
      refreshWsToken();
    },
    13 * 60 * 1000
  ); // 13 minutes
}

// useSocket.ts - Enhanced error handling
socket.on('connect_error', async error => {
  if (error.message.includes('Authentication')) {
    await auth.refreshWsToken();
  }
});
```

### Fallback Mechanisms

When WebSocket connection fails:

1. The notification bell reads again when the page is opened and when the window gets the focus
2. There is no periodic polling and no warning on the screen
3. Retry logic with exponential backoff
4. Maximum 5 reconnection attempts before giving up

## Consequences

### Positive

- Maintains httpOnly cookie security for primary authentication
- Enables real-time WebSocket functionality
- Short-lived WebSocket tokens minimize exposure window
- Automatic token refresh ensures seamless UX
- Clear separation of concerns (HTTP vs WebSocket auth)
- Without a WebSocket connection the notifications can still be read over HTTP

### Negative

- Slightly increased complexity in token management
- Additional 2ms latency for dual-token generation
- Memory usage for storing WebSocket token in React state
- Requires careful token refresh timing coordination

### Neutral

- Monitoring required for token refresh failures
- Need to track WebSocket connection success rates
- Must document token lifecycle for team understanding

## Security Analysis

1. **XSS Protection**: Maintained via httpOnly cookies for primary auth
2. **Token Exposure**: WebSocket tokens in memory only, never localStorage
3. **Time Window**: expiry at the earlier of the access token's expiry and now + 1 hour limits attack surface
4. **Token Differentiation**: `type: 'websocket'` prevents token misuse
5. **User Validation**: Every connection validates user existence in DB

## Monitoring & Alerting

Track the following metrics:

- WebSocket connection success rate (target: > 99%)
- Token refresh success rate (target: > 99.9%)
- Average reconnection attempts per session

## Alternatives Considered

1. **Session-based Socket.IO**: Rejected due to memory overhead
2. **Remove httpOnly flag**: Rejected due to XSS vulnerability
3. **Proxy WebSocket through API**: Rejected due to complexity
4. **Single long-lived token**: Rejected due to security risk

## Migration Path

1. Update auth endpoints to return WebSocket tokens (done)
2. Modify Socket.IO server middleware (done)
3. Update AuthContext with token management (done)
4. Add fallback mechanisms to components (done)
5. Deploy (done; there is no feature flag, see Rollback Strategy)

## Rollback Strategy

If issues arise:

1. There is no switch for it: revert the change
2. The notification bell keeps reading over HTTP (when the page is opened and when the window gets the focus)
3. No data loss as all operations have HTTP alternatives

## References

- [Socket.IO Authentication Guide](https://socket.io/docs/v4/middlewares/#authentication)
- [JWT Best Practices (OWASP)](https://cheatsheetseries.owasp.org/cheatsheets/JSON_Web_Token_Cheat_Sheet_for_Java.html)
- [httpOnly Cookie Security](https://developer.mozilla.org/en-US/docs/Web/HTTP/Cookies#security)

## Approval

- **Reviewed by**: 02_SECURITY_QUALITY_GUARDIAN
- **Security Impact**: Acceptable with mitigations
- **Performance Impact**: Minimal (+2ms)
- **Implementation Status**: Completed 2025-08-11
