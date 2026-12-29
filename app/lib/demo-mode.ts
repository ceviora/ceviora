/**
 * The demo of `./ceviora demo` (docker-compose.demo.yml) says so on the screens: where a production install shows a
 * warning that something is switched off, the demo shows a calm note that it is sample data. Only docker-compose.demo.yml
 * sets this variable; docker-compose.yml does not pass it, and only the exact value counts, so a production install
 * cannot lose its warning by a stray value. Read at each call, on the server (the client gets it from the layout).
 */
export const DEMO_MODE_ENV = 'CEVIORA_DEMO_MODE';
const DEMO_MODE_VALUE = 'sample-data-demo';

export function isDemoMode(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return env[DEMO_MODE_ENV] === DEMO_MODE_VALUE;
}
