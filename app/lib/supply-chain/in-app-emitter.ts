/**
 * The in-app (Socket.IO) channel for code that may run outside the web process.
 *
 * Emitting through `global.io` works only in the web process, because only server.ts sets it. The queue worker is a separate process
 * without it. A worker still reaches the browsers through the Redis adapter that server.ts already uses: this module
 * builds a Socket.IO `Server` that is not attached to any HTTP server, with the same `@socket.io/redis-adapter`, and a
 * broadcast from it is published on Redis and delivered by the web processes to the `user:<id>` rooms.
 *
 * Importing it connects to nothing; the clients are created on the first emit.
 */
import { Server as SocketIOServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Redis } from 'ioredis';
import { createRedisClient } from '@/lib/config/redis.config';

/** How long an emit waits for the Redis connection before it counts as a failure (the job is retried). */
export const EMITTER_READY_TIMEOUT_MS = 5000;

interface Headless {
  io: SocketIOServer;
  pub: Redis;
  sub: Redis;
}
let headless: Headless | null = null;

function ensureHeadless(): Headless {
  if (headless) return headless;
  const pub = createRedisClient({ label: 'supply-chain-notify-socketio-pub' });
  const sub = createRedisClient({ label: 'supply-chain-notify-socketio-sub' });
  void pub.connect().catch(() => undefined);
  void sub.connect().catch(() => undefined);
  const io = new SocketIOServer();
  io.adapter(createAdapter(pub, sub));
  headless = { io, pub, sub };
  return headless;
}

async function ready(client: Redis): Promise<void> {
  if (client.status === 'ready') return;
  await new Promise<void>((resolve, reject) => {
    const onReady = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      client.off('ready', onReady);
      reject(new Error('Redis is not ready for the Socket.IO emitter'));
    }, EMITTER_READY_TIMEOUT_MS);
    client.once('ready', onReady);
  });
}

/**
 * Emits to the `user:<id>` room. In the web process (`global.io`) it is the same call as `emitToUser`; anywhere else it
 * goes through Redis, and throws when Redis cannot be reached in time. A broadcast that Redis accepted is not
 * acknowledged by the browsers: delivery to a user who is not connected is not a failure.
 */
export async function emitToUserAnyProcess(
  userId: string,
  event: string,
  data: unknown
): Promise<void> {
  const local = (globalThis as { io?: SocketIOServer }).io;
  if (local) {
    local.to(`user:${userId}`).emit(event, data);
    return;
  }
  const { io, pub, sub } = ensureHeadless();
  await Promise.all([ready(pub), ready(sub)]);
  io.to(`user:${userId}`).emit(event, data);
}

export async function closeInAppEmitter(): Promise<void> {
  if (!headless) return;
  const { io, pub, sub } = headless;
  headless = null;
  await io.close().catch(() => undefined);
  pub.disconnect();
  sub.disconnect();
}
