import { intEnv } from './int-env';

/** The port the custom server (server.ts) listens on: `PORT`, a whole number from 1 to 65535, default 33000. */
export function serverPort(env: NodeJS.ProcessEnv = process.env): number {
  return intEnv({ name: 'PORT', min: 1, max: 65535, fallback: 33000 }, env);
}
