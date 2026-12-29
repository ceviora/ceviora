import { redirect } from 'next/navigation';

/**
 * There is no page before sign-in (User 2026-11-22). The root sends everyone to the dashboard; the proxy
 * (proxy.ts) sends a visitor without a session on to /login, so the root never shows anything itself.
 */
export default function Home(): never {
  redirect('/dashboard');
}
