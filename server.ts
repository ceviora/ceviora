// Load .env before any other module reads process.env (see lib/load-env.ts)
import './lib/load-env';
import { createServer } from 'http';
import { parse } from 'url';
import next from 'next';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { createRedisClient } from './lib/config/redis.config';
import { serverPort } from './lib/config/server-port';
import {
  productionSettingsProblem,
  socketCorsOrigin,
} from './lib/config/app-url';
import { socketLimits } from './lib/config/socket-limits';
import { databaseConnectionLimit, prisma } from './app/lib/prisma';
import {
  ciCheckMaxConcurrency,
  ciCheckPoolProblem,
} from './app/lib/supply-chain/ci-check-capacity';
import {
  jwtKeyConfigProblem,
  startupLifetimeChecks,
  jwtMigrationWarnings,
} from './app/api/_lib/auth/jwt-keys';
import {
  anonymousSocketAllowed,
  socketHandshakeIpKey,
  canActAsUser,
  personalRoom,
  resolveAnonymousSocketIdentity,
} from './app/lib/auth/socket-identity';
import {
  authenticateSocketToken,
  handshakeToken,
  socketTokenRefusal,
} from './app/lib/auth/socket-handshake';
import { applySocketEventRateLimit } from './app/lib/auth/socket-rate-limit';
import { notificationPreferencesSchema } from './app/lib/socket-handlers/notification-preferences';
import { savePreference } from './app/lib/notifications/preference-write';
import { redactPreference } from './app/lib/notifications/preference-redact';
import {
  normalizeClientIpHeaders,
  resolveClientIp,
  trustedProxyHops,
  trustedProxyHopsProblem,
} from './lib/client-ip';
import { markClientIpHeadersTrusted } from './lib/client-ip-header';
import { availableParallelism } from 'node:os';
import {
  passwordChangeConcurrency,
  passwordChangeConcurrencyProblem,
} from './app/lib/auth/password-change-budget';
import { registerPasswordHasher } from './app/lib/auth/password-hasher';
import {
  passwordHashThreads,
  startCheckedPasswordPool,
  type PasswordThreadPool,
} from './app/lib/auth/password-thread-pool';
import {
  passwordCheckConcurrency,
  passwordCheckConcurrencyProblem,
} from './app/lib/auth/password-check-budget';
import { installRequiredLifetimeMs } from './app/lib/github/config';
import { isLoopbackHost } from './app/api/_lib/auth/dev-bypass';
import {
  assertTlsVerificationEnabled,
  isDevelopmentLike,
} from './lib/security/tls-policy';
// Global type definitions are automatically loaded by TypeScript via tsconfig.json
// Initialize global logger for emergency compatibility FIRST
import './app/lib/monitoring/globalLogger';
import { logger } from './app/lib/monitoring/logger';
import {
  forwardedHeaderIgnored,
  startMetricsCollection,
  wsConnections,
} from './app/lib/monitoring/metrics';
import { initializeTracing } from './app/lib/monitoring/tracing';
import { createExpressMetricsMiddleware } from './app/lib/monitoring/middleware';
import { crawlerScheduler } from './app/api/_lib/scheduler/crawler-scheduler';
import { startCrawlerComponents } from './app/api/_lib/scheduler/crawler-startup';
import { crawlerWorker } from './app/api/_lib/workers/crawler-worker';
import { SERVER_STOP_LIMIT_MS, shutDownOnSignal } from './app/lib/shutdown';

// Only an explicit development / test environment (or an unset NODE_ENV, as `pnpm dev` runs) uses Next.js dev
// mode and relaxed checks. Anything else — production, pilot, staging — runs the production build and fails closed.
const nodeEnv = process.env['NODE_ENV'] ?? '';
const dev = isDevelopmentLike(nodeEnv);
const hostname = 'localhost';
// Listen on all interfaces unless BIND_HOST is set. The development auth bypass (DEV_AUTH_BYPASS=true) works only
// while the server listens on loopback (app/api/_lib/auth/dev-bypass.ts).
const bindHost = process.env['BIND_HOST'] || undefined;
process.env['CEVIORA_BIND_LOOPBACK'] = isLoopbackHost(bindHost)
  ? 'true'
  : 'false';
// Every request below passes through normalizeClientIpHeaders(); getClientIp() and the loggers believe the headers
// it sets only while this mark is present (lib/client-ip-header.ts).
markClientIpHeadersTrusted();
const port = serverPort();

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

// Redis configuration for Socket.IO adapter
// Host / port resolution lives in lib/config/redis.config.ts. The clients are lazy (lazyConnect) and are
// connected explicitly when the adapter is configured below.
const pubClient = createRedisClient({ label: 'socketio-pub' });
const subClient = createRedisClient({ label: 'socketio-sub' });

// Initialize OpenTelemetry tracing
initializeTracing();

// Start metrics collection
startMetricsCollection();

// Validate critical environment variables
// LOGIN_PASSWORD_CHECK_CONCURRENCY and PASSWORD_CHANGE_CONCURRENCY: a malformed value becomes the default, which is not a
// reason to refuse the start, but the problem is warned and the value in force is logged so an operator sees what the
// process uses
function logPasswordConcurrency() {
  const settings = [
    {
      problem: passwordCheckConcurrencyProblem(
        process.env['LOGIN_PASSWORD_CHECK_CONCURRENCY']
      ),
      inForce: `Login password checks at once: ${passwordCheckConcurrency()} (LOGIN_PASSWORD_CHECK_CONCURRENCY)`,
    },
    {
      problem: passwordChangeConcurrencyProblem(
        process.env['PASSWORD_CHANGE_CONCURRENCY']
      ),
      inForce: `Password changes at once: ${passwordChangeConcurrency()} (PASSWORD_CHANGE_CONCURRENCY)`,
    },
  ];
  for (const { problem, inForce } of settings) {
    if (problem) logger.warn(problem);
    logger.info(inForce);
  }
}

function validateEnvironment() {
  const warnings: string[] = [];

  // ADR-0026 section 5: the GitHub App's private key belongs to the worker process only. A web process that can see it
  // is a misconfiguration whatever the environment, so the server refuses to start (never only a warning).
  if (process.env['GITHUB_APP_PRIVATE_KEY_FILE']) {
    throw new Error(
      'GITHUB_APP_PRIVATE_KEY_FILE is set in the web server process; the GitHub App key is for the worker only'
    );
  }

  // NODE_TLS_REJECT_UNAUTHORIZED=0 outside development: certificate checks off for every outbound https connection
  assertTlsVerificationEnabled(process.env);

  // The keys tokens are signed with: a configured RSA key must load; without one, JWT_SECRET must pass the policy
  // (app/api/_lib/auth/jwt-keys.ts, docs/adr/0022-jwt-rs256-signing.md)
  const jwtProblem = jwtKeyConfigProblem();
  if (jwtProblem) {
    warnings.push(jwtProblem);
  }
  // Not a reason to refuse the start (the migration window is intended), but it must not stay open unnoticed
  for (const w of jwtMigrationWarnings()) logger.warn(w);
  // An access token lifetime that cannot work is refused in production like a bad secret (ADR-0027 section 4); the
  // other lifetime problems (under 60 s, no unit, over an hour, shorter than the install state) are only warnings
  const lifetime = startupLifetimeChecks(
    process.env,
    installRequiredLifetimeMs()
  );
  warnings.push(...lifetime.problems);
  for (const w of lifetime.warnings) logger.warn(w);

  // A malformed TRUSTED_PROXY_HOPS silently becomes 0 (trust no proxy). In production that would make every client
  // share the proxy's address, so refuse to start; in development it is only a warning.
  const hopsProblem = trustedProxyHopsProblem(
    process.env['TRUSTED_PROXY_HOPS']
  );
  if (hopsProblem) {
    warnings.push(hopsProblem);
  }

  // The CI check slots against the connection pool: a warning only (both values stay as set)
  const poolProblem = ciCheckPoolProblem(
    ciCheckMaxConcurrency(),
    databaseConnectionLimit()
  );
  if (poolProblem) logger.warn(poolProblem);
  logPasswordConcurrency();

  // Not a reason to refuse the start: the service runs without links and mail, but the operator must see it
  const settingsProblem = productionSettingsProblem('web');
  if (settingsProblem) logger.error(settingsProblem);

  if (warnings.length > 0) {
    logger.error(
      '⚠️ SECURITY WARNING: Environment configuration issues detected:'
    );
    warnings.forEach(w => logger.error(`  - ${w}`));

    if (!dev) {
      throw new Error('Cannot start in production with insecure configuration');
    }
  }
}

// Validate environment before starting
validateEnvironment();

const proxyHops = trustedProxyHops();
let warnedForwardedHeader = false;
logger.info(`Client address resolution: TRUSTED_PROXY_HOPS=${proxyHops}`);

// The bcrypt threads of the login and the password change (ADR-0027 section 3). Default: one thread fewer than the CPUs,
// from 1 to 4. A start that cannot make a working pool is refused in every environment.
let passwordPool: PasswordThreadPool | null = null;
async function startPasswordPool(): Promise<void> {
  const threads = passwordHashThreads(
    process.env['PASSWORD_HASH_THREADS'],
    availableParallelism()
  );
  passwordPool = await startCheckedPasswordPool({ size: threads });
  registerPasswordHasher(passwordPool);
  logger.info(`Password hash threads: ${threads} (PASSWORD_HASH_THREADS)`);
}

app.prepare().then(async () => {
  try {
    await startPasswordPool();
  } catch (error) {
    logger.error(
      'CRITICAL: the password hash threads failed their self test; refusing to start',
      { error: error instanceof Error ? error.message : 'unknown' }
    );
    process.exit(1);
  }
  const server = createServer(async (req, res) => {
    try {
      // SEC-11: the forwarding headers are client-controlled. Replace them with the address resolved from the TCP
      // peer and TRUSTED_PROXY_HOPS (default 0: trust no proxy) before Next.js and the route handlers see them.
      const normalized = normalizeClientIpHeaders(req, proxyHops);
      if (normalized.ignoredForwardedFor) {
        forwardedHeaderIgnored.inc();
        if (!warnedForwardedHeader) {
          warnedForwardedHeader = true;
          logger.warn(
            'A request carried x-forwarded-for while TRUSTED_PROXY_HOPS=0: the header is ignored and the TCP peer is used. ' +
              'Behind a reverse proxy, set TRUSTED_PROXY_HOPS to the number of proxies (see .env.example). Logged once; counted in ceviora_forwarded_header_ignored_total.'
          );
        }
      }
      const parsedUrl = parse(req.url!, true);
      await handle(req, res, parsedUrl);
    } catch (err) {
      logger.error('Error occurred handling', {
        // the path only: a query can carry one-time secrets (OAuth `code`, `state`)
        url: (req.url ?? '').split('?')[0],
        error: String(err),
      });
      res.statusCode = 500;
      res.end('internal server error');
    }
  });

  // Initialize Socket.IO with Redis adapter
  const io = new SocketIOServer(server, {
    cors: {
      origin: socketCorsOrigin(port),
      credentials: true,
    },
    path: '/socket.io/',
    transports: ['websocket', 'polling'],
    pingTimeout: 60000, // 60 seconds before connection is considered closed
    pingInterval: 25000, // 25 seconds between heartbeat pings
    upgradeTimeout: 30000, // 30 seconds for upgrade from polling to websocket
    maxHttpBufferSize: 1e6, // 1 MB: the remaining events (notification signals, preferences) are small
    allowEIO3: true, // Allow different Socket.IO versions for compatibility
    // SECURITY: Connection limits and rate limiting
    connectionStateRecovery: {
      maxDisconnectionDuration: 2 * 60 * 1000, // 2 minutes
      skipMiddlewares: true,
    },
  });

  // Configure Redis adapter for horizontal scaling
  // Connect now (errors are logged by the clients' error handlers; ioredis keeps retrying)
  void pubClient.connect().catch(() => undefined);
  void subClient.connect().catch(() => undefined);
  io.adapter(createAdapter(pubClient, subClient));

  // SECURITY: Connection tracking and rate limiting
  const connectionCounts = new Map<string, number>();
  const rateLimiter = new Map<string, { count: number; resetTime: number }>();

  // Security configuration
  const limits = socketLimits();
  for (const problem of limits.problems) logger.warn(problem);
  const MAX_CONNECTIONS_PER_USER = limits.maxConnectionsPerUser;
  const RATE_LIMIT_WINDOW = limits.windowMs;
  const RATE_LIMIT_MAX_REQUESTS = limits.maxRequests;

  function checkRateLimit(
    userId: string,
    max: number = RATE_LIMIT_MAX_REQUESTS
  ): boolean {
    const now = Date.now();
    const key = userId || 'anonymous';

    const current = rateLimiter.get(key);
    if (!current || now > current.resetTime) {
      rateLimiter.set(key, { count: 1, resetTime: now + RATE_LIMIT_WINDOW });
      return true;
    }

    if (current.count >= max) {
      return false;
    }

    current.count++;
    return true;
  }

  function incrementConnection(userId: string): boolean {
    const key = userId || 'anonymous';
    const current = connectionCounts.get(key) || 0;

    if (current >= MAX_CONNECTIONS_PER_USER) {
      return false;
    }

    connectionCounts.set(key, current + 1);
    return true;
  }

  function decrementConnection(userId: string): void {
    const key = userId || 'anonymous';
    const current = connectionCounts.get(key) || 0;

    if (current <= 1) {
      connectionCounts.delete(key);
    } else {
      connectionCounts.set(key, current - 1);
    }
  }

  // SECURITY: Enhanced Authentication middleware with rate limiting and connection limits
  const socketAuthMiddleware = async (
    socket: Socket,
    next: (error?: Error) => void
  ) => {
    try {
      // The TCP peer, or the client behind TRUSTED_PROXY_HOPS trusted proxies (SEC-11)
      const clientIP = resolveClientIp({
        remoteAddress: socket.handshake.address,
        xForwardedFor: socket.handshake.headers['x-forwarded-for'],
        hops: proxyHops,
      });
      const userAgent = socket.handshake.headers['user-agent'] || 'unknown';

      // Basic rate limiting per IP
      const ipKey = socketHandshakeIpKey(clientIP);
      if (!checkRateLimit(ipKey)) {
        logger.warn(
          `[Socket.IO Security] Rate limit exceeded for IP: ${clientIP}`
        );
        return next(new Error('Rate limit exceeded'));
      }

      const token = handshakeToken(socket.handshake);

      // A connection without a token is refused outside the development opt-in (and even then it is not an identity:
      // canActAsUser() refuses it for every user action)
      if (!token) {
        // Refuse it unless the development opt-in applies: the only client always sends a token
        if (!anonymousSocketAllowed(socket.handshake.address)) {
          logger.warn(
            `[Socket.IO Security] Handshake without a token refused for IP ${clientIP}`
          );
          return next(new Error('Authentication required'));
        }
        // Connection limit for anonymous users
        if (!incrementConnection('anonymous')) {
          logger.warn(
            `[Socket.IO Security] Connection limit exceeded for anonymous users`
          );
          return next(new Error('Connection limit exceeded'));
        }

        // The client-supplied auth.userId is honoured only with DEV_AUTH_BYPASS=true (never in production)
        const identity = resolveAnonymousSocketIdentity(
          socket.handshake.auth,
          socket.handshake.address
        );
        socket.data.remoteAddress = socket.handshake.address;
        socket.data.clientIP = clientIP;
        socket.data.isAuthenticated = identity.isAuthenticated;
        socket.data.userId = identity.userId;
        socket.data.user = identity.user;
        logger.debug(
          '[Socket.IO] Allowing a connection without a token (development opt-in)'
        );
        return next();
      }

      // The same resolution as an HTTP request (resolveUserFromToken): claims -> database -> not deleted / locked /
      // revoked -> database role. Access and websocket tokens; refresh tokens and foreign keys are refused.
      const handshake = await authenticateSocketToken(token);
      if (handshake.ok === false) {
        logger.warn(
          `[Socket.IO Security] Handshake refused (${handshake.reason}) for IP ${clientIP}`
        );
        return next(new Error(handshake.message));
      }
      const user = handshake.user;

      // SECURITY: Check connection limits per user
      if (!incrementConnection(user.id)) {
        logger.warn(
          `[Socket.IO Security] Connection limit exceeded for user: ${user.id}`
        );
        return next(new Error('Connection limit exceeded'));
      }

      // Rate limiting per user
      if (!checkRateLimit(user.id)) {
        decrementConnection(user.id); // Clean up connection count
        logger.warn(
          `[Socket.IO Security] Rate limit exceeded for user: ${user.id}`
        );
        return next(new Error('Rate limit exceeded'));
      }

      // Attach user info to socket
      socket.data.isAuthenticated = true;
      socket.data.tokenChecked = true;
      socket.data.userId = user.id;
      socket.data.user = user;
      socket.data.email = user.email;
      socket.data.role = user.role; // the database role, not the token claim
      socket.data.clientIP = clientIP;
      socket.data.userAgent = userAgent;

      // Get user's teams for room subscriptions
      const teamMembers = await prisma.teamMember.findMany({
        where: {
          userId: user.id,
          leftAt: null,
        },
        include: {
          team: true,
        },
      });

      socket.data.teams = teamMembers.map(tm => ({
        id: tm.teamId,
        name: tm.team.name,
        role: tm.role,
      }));

      // SECURITY: Log successful authentication
      if (process.env['NODE_ENV'] !== 'test') {
        logger.debug(
          `[Socket.IO Security] User ${user.id} authenticated from ${clientIP}`
        );
      }

      next();
    } catch (error) {
      logger.error('Socket authentication error:', {
        error: error instanceof Error ? error : new Error(String(error)),
        timestamp: new Date().toISOString(),
      });
      next(new Error('Authentication failed'));
    }
  };
  io.use(socketAuthMiddleware);

  // SECURITY: per-event rate limit. Installed before any handler is registered: it replaces socket.on, so a handler
  // registered earlier is not covered (SEC-10). The key is the user id for an authenticated connection and the client
  // address otherwise: a user id an anonymous client names (DEV_AUTH_BYPASS) is not an identity (SEC-5).
  const installEventRateLimit = (socket: Socket) =>
    applySocketEventRateLimit(
      socket,
      event => {
        const who = socket.data.isAuthenticated
          ? `user:${socket.data.userId}`
          : `ip:${socket.data.clientIP ?? socket.handshake.address}`;
        return checkRateLimit(`${who}:${event}`, RATE_LIMIT_MAX_REQUESTS);
      },
      event => {
        logger.warn(
          `[Socket.IO Security] Rate limit exceeded for ${socket.data.userId ?? socket.data.clientIP} on event ${event}`
        );
        socket.emit('error', {
          message: 'Rate limit exceeded',
          code: 'RATE_LIMIT',
        });
      }
    );

  // Connection handler
  io.on('connection', socket => {
    logger.debug(`User ${socket.data.userId} connected`);

    // Track WebSocket metrics
    wsConnections.inc({ namespace: 'default' });

    installEventRateLimit(socket);

    // Join user's personal room
    const personal = personalRoom(socket.data.userId);
    if (personal) socket.join(personal);

    // Join team rooms
    socket.data.teams?.forEach((team: any) => {
      socket.join(`team:${team.id}`);
      logger.debug(`User ${socket.data.userId} joined team room: ${team.name}`);
    });

    // A sign-out that committed after the handshake check and before the join above is missed by
    // disconnectUserSockets (the socket was not in the room yet): check the token once more, now that it is.
    if (socket.data.tokenChecked) {
      void socketTokenRefusal(handshakeToken(socket.handshake))
        .then(reason => {
          if (!reason) return;
          logger.warn(
            `[Socket.IO Security] Connection closed after join (${reason}) for user ${socket.data.userId}`
          );
          socket.disconnect(true);
        })
        .catch(() => undefined);
    }

    // Handle notification preference updates
    socket.on('notifications:update-preferences', async preferences => {
      if (!canActAsUser(socket.data)) {
        socket.emit('error', {
          message: 'Authentication required',
          code: 'UNAUTHENTICATED',
        });
        return;
      }
      const parsed = notificationPreferencesSchema.safeParse(preferences);
      if (!parsed.success) {
        socket.emit('notifications:error', {
          message: 'Invalid preferences',
        });
        return;
      }
      try {
        // The answer is built from the rows that were stored, not from the request
        const saved = [];
        for (const pref of parsed.data) {
          saved.push(await savePreference(prisma, socket.data.userId, pref));
        }

        socket.emit(
          'notifications:preferences-updated',
          saved.map(redactPreference)
        );
      } catch (error) {
        logger.error('Preference update error:', {
          error: error instanceof Error ? error : new Error(String(error)),
          timestamp: new Date().toISOString(),
        });
        socket.emit('notifications:error', {
          message: 'Failed to update preferences',
        });
      }
    });

    // Handle disconnection
    socket.on('disconnect', reason => {
      logger.debug(`User ${socket.data.userId} disconnected: ${reason}`);

      // Clean up connection tracking
      const userId = socket.data.userId || 'anonymous';
      decrementConnection(userId);

      wsConnections.dec({ namespace: 'default' });

      // SECURITY: Log disconnection for monitoring
      if (process.env['NODE_ENV'] !== 'test') {
        logger.debug(
          `[Socket.IO Security] Connection closed for ${userId} from ${socket.data.clientIP}, reason: ${reason}`
        );
      }
    });
  });

  // Export io instance for use in other modules
  globalThis.io = io;

  server.listen(port, ...(bindHost ? [bindHost] : []), () => {
    logger.debug(`> Ready on http://${hostname}:${port}`);
    logger.debug('> Socket.IO server initialized with Redis adapter');

    // Start scheduler components and worker if not in test environment
    if (process.env['NODE_ENV'] !== 'test') {
      logger.debug('> Starting schedulers and worker...');
      (async () => {
        try {
          // Start crawler components (ENABLE_SCHEDULER / ENABLE_CRAWLER_WORKER=false keep one off this process;
          // docs/docker.md)
          await startCrawlerComponents({
            scheduler: crawlerScheduler,
            worker: crawlerWorker,
            log: logger,
          });
        } catch (error) {
          logger.error('CRITICAL: Failed to start scheduler components:', {
            error: error instanceof Error ? error : new Error(String(error)),
            timestamp: new Date().toISOString(),
          });
          // Log detailed error for debugging
          if (error instanceof Error) {
            logger.error('Error details:', {
              message: error.message,
              stack: error.stack,
              name: error.name,
            });
          }
          // Continue server startup but log the failure
          logger.error('> Server will continue with reduced functionality');
        }
      })();
    }
  });
});

shutDownOnSignal({
  limitMs: SERVER_STOP_LIMIT_MS,
  stop: async () => {
    crawlerScheduler.stop();
    await crawlerWorker.stop();
    // Last: requests are answered until the exit, and a login needs it
    passwordPool?.close();
  },
  last: () => prisma.$disconnect(),
});
