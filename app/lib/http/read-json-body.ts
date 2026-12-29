/**
 * A JSON request body read with a byte limit and a deadline (`readLimitedBody`): the parsed value, or the response to
 * return as is (408 when it did not arrive in time, 413 when it is larger than `maxBytes`, 400 when it is not JSON).
 * Only the parse is guarded, so a SyntaxError thrown later by the route's own work is not mistaken for the caller's
 * input. A route whose limit is the only thing it needs passes it here instead of writing the three answers again.
 */
import { NextResponse } from 'next/server';
import { readLimitedBody, TIMED_OUT } from '@/app/lib/http/read-limited-body';

export async function readJsonBody(
  req: Request,
  maxBytes: number
): Promise<{ value: unknown } | NextResponse> {
  const raw = await readLimitedBody(req, maxBytes);
  if (raw === TIMED_OUT)
    return NextResponse.json({ error: 'Request timeout' }, { status: 408 });
  if (raw === null)
    return NextResponse.json(
      { error: 'Request body too large' },
      { status: 413 }
    );
  try {
    return { value: JSON.parse(raw) };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
}
