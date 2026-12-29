/**
 * `POST /api/auth/logout` from the browser: the server ends the session and clears the cookies. True when the server
 * answered ok; a network failure or a refusal is false (the caller decides whether to go on, the cookies may remain).
 */
export async function postLogout(): Promise<boolean> {
  try {
    const response = await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    return response.ok;
  } catch {
    return false;
  }
}
