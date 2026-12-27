/**
 * The exam single-window token, held in an httpOnly cookie.
 *
 * WHY THIS MOVED. The token used to live in `localStorage`, and the session's
 * authoritative `active_window_token` was sent to the browser so the client
 * could compare the two. That handed the candidate both halves: the token was
 * readable from devtools, and copying it into a second tab passed the server's
 * check, because the RPC only asks whether the value matches — it cannot tell
 * which window sent it. The single-window rule was enforced against a value the
 * candidate controlled.
 *
 * In an httpOnly cookie the browser still sends it with every Server Action on
 * this origin, but no script on the page can read it, and the authoritative
 * value is no longer rendered into the page at all. The candidate can still
 * TAKE the session in another window — that is what the claim flow is for, and
 * it is deliberate — but they cannot run two windows at once off one token.
 *
 * WHAT DID NOT CHANGE. The SECURITY DEFINER RPCs still compare
 * `p_window_token` against `active_window_token` and still raise
 * `window_conflict`. That check was always the real enforcement; this only
 * stops the candidate from holding the key to it. Server-side, the token now
 * comes from the cookie rather than from the action's arguments, so a forged
 * argument has nothing to forge.
 *
 * SCOPE. One cookie, not one per session: a candidate sits one exam at a time,
 * and the session id is stored alongside the token so a cookie left over from
 * an earlier sitting is rejected rather than silently reused.
 */

import { cookies } from "next/headers";

import { EXAM_TOTAL_DURATION_SECONDS } from "@/lib/exam/clusters";

const COOKIE = "lawpass_exam_window";

/**
 * Long enough to outlive a full sitting plus pauses, short enough that a
 * stale cookie cannot follow the candidate into next week. A pause does not
 * extend it; a sitting that outlives the cookie lands on the conflict screen,
 * where claiming mints a fresh one.
 */
const MAX_AGE_SECONDS = EXAM_TOTAL_DURATION_SECONDS + 60 * 60 * 4;

/**
 * Mint the cookie for a session. Call from a Server Action only — a Server
 * Component render cannot set cookies, which is why the page reads and the
 * actions write.
 */
export async function setExamWindowCookie(
  sessionId: string,
  token: string
): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.set(COOKIE, `${sessionId}.${token}`, {
    httpOnly: true,
    sameSite: "lax",
    // Not `secure` in development, where the dev server is plain http and a
    // secure cookie would simply never be sent back.
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: MAX_AGE_SECONDS,
  });
}

/**
 * The token this browser holds for `sessionId`, or null.
 *
 * Null covers every "this window is not the active one" case the caller
 * treats alike: no cookie, a cookie from a different session, or a malformed
 * one. The caller turns null into the conflict screen or a `window_conflict`
 * result; it never falls back to trusting client input.
 */
export async function readExamWindowToken(
  sessionId: string
): Promise<string | null> {
  const cookieStore = await cookies();
  const raw = cookieStore.get(COOKIE)?.value;
  if (!raw) return null;

  // Split on the FIRST separator only: both halves are uuids today, but
  // splitting on every dot would quietly corrupt any future token format.
  const sep = raw.indexOf(".");
  if (sep <= 0) return null;

  const cookieSessionId = raw.slice(0, sep);
  const token = raw.slice(sep + 1);
  if (cookieSessionId !== sessionId || token.length === 0) return null;

  return token;
}

/**
 * Drop the cookie once a sitting is over, so a finished exam does not leave a
 * usable token behind. Server Action only, as with the setter.
 */
export async function clearExamWindowCookie(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.delete(COOKIE);
}
