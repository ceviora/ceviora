/**
 * Handlers that the guard-flow check (route-guard-flow.ts) reports for work or a return before the guard, or for a
 * failure branch that does more than return the failure, and that are known to be fine. Key `<route path>#<METHOD>`.
 *
 * Two rules for this file:
 *   - An entry is removed only by fixing the route (then the stale-entry test asks for it). Deleting an entry to make
 *     a test pass is a change of the test: it needs the User's approval in the PR that fixes the route.
 *   - An entry is added only with a reason a reviewer can check (the return before the guard must refuse and never
 *     answer with application data; the await must not read or write anything for an unknown caller), and the
 *     security audit of that PR confirms it.
 *
 * `before` pins the statements that come before the guard (count and a digest of their text): when they change, the
 * check fails and the entry has to be read again.
 *
 * A `processed-failure` entry also needs `then`: the digest of the gate's `if` statement. It is only added when every
 * path of the then-branch is a refusal: the guard's response itself, that response with a header or a cookie added,
 * or a redirect to the login page. Never application data and never a 2xx. The digest pins the text of the `if`
 * statement only, not what the helpers it calls do (`seeOther`, `clearStateCookie`): those are fixed by a test of the
 * behaviour (tests/unit/github/install-callback-auth-failure.test.ts).
 *
 * The map is frozen and the test fixes its keys in one string literal on a single line (route-guard-flow.test.ts).
 * An entry therefore cannot be added without changing an existing line of that test, which a diff check sees; a key
 * added at the end of the map, or an entry added with `Object.defineProperty` or `Object.setPrototypeOf`, is refused
 * by the frozen map, by the key list, and by the check, which reads only own enumerable entries.
 */
import type { FlowKind } from './route-guard-flow';

export interface FlowException {
  kinds: FlowKind[];
  before: { count: number; digest: string };
  /** processed-failure only: the digest of the gate's `if` statement (its test and its whole then-branch) */
  then?: { digest: string };
  reason: string;
}

export const FLOW_ALLOWLIST: Readonly<Record<string, FlowException>> =
  Object.freeze({
    'app/api/github/install/callback/route.ts#GET': {
      kinds: ['processed-failure'],
      before: { count: 0, digest: 'e3b0c44298fc' },
      then: { digest: 'ba0fa94c666b' },
      reason:
        'A browser navigation from GitHub: a 401 becomes a 303 to the login page (a fixed path, nothing of the query), any other refusal is the guard response itself with the single-use state cookie cleared. No path of the branch answers with application data or a 2xx.',
    },
  });
