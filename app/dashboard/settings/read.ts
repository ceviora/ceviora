/** 応答の形を信用せず、使う値だけを取り出す。 */
export function readMfaEnabled(body: unknown): boolean | null {
  if (body && typeof body === 'object' && 'enabled' in body) {
    const enabled = (body as { enabled: unknown }).enabled;
    if (typeof enabled === 'boolean') return enabled;
  }
  return null;
}
