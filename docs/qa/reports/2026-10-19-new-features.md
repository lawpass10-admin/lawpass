# QA Report — 2026-10-19 — new features since the 10-05 pass

**Scope:** the 58 source files changed since `2026-10-05-new-features.md`.

| | added | what it is |
|---|---|---|
| Login lockdown | 10-18 | `app_settings` + `login_gate()`, `proxy.ts`, `/maintenance` |
| Admin usage page | 10-08 | `app/(app)/admin/usage/*`, `lib/db/usage.ts` |
| Dashboard async refactor | 10-08 | `*-async.tsx`, `_lib/queries.ts` |
| Usage tracking | 10-06 | `usage_daily` + `record_usage()`, Express middleware |
| User drafts | 10-05/06 | `user_drafts`, Express routes, `/drafts` |

**Method — read this first.** This pass is **static only**. The browser QA
agent (`.claude/agents/qa-flow-tester.md`) was **not run**, for three reasons,
all of which need you:

1. **The lockdown was left ON on 2026-10-18.** Every authenticated flow
   redirects to `/maintenance` unless the session is an admin, so a browser
   pass would test the maintenance page and nothing else.
2. **No test credentials.** Third pass running. The agent needs a real login.
3. The agent and its Playwright MCP are project-scoped and only load once the
   session is rooted in this repo, which happens from the next turn.

`proxy.ts` — flagged as unreviewed in both previous reports — **is** covered
here, because the lockdown rewrote it.

**Nothing in this report has been fixed.**

---

## 🟠 High

### 1. The lockdown does not reach the Express API

`lawpass_server/` contains **no reference** to `login_gate`, `login_locked`,
`app_settings`, lockdown or maintenance. Searched the whole server tree.

The lock is enforced in exactly two places, both in the Next app:
`proxy.ts` (a fast path for positively-identified users) and the `(app)` layout
at line 100 (the authoritative gate).

That would be fine if the Next app were the product. It is not — per the QA
agent's own brief and `lib/api/*`, the frontend is **hard Express-only**: every
mutation and the whole dashboard go to `lawpass_server`. So a non-admin who was
signed in before the lock went on keeps a valid Supabase JWT, and that JWT is
validated by Express directly, with no knowledge of the switch. They can still
call practice, exam, attempts, drafts, feedback and dashboard endpoints.

Migration `20261018000001` states the switch blocks everyone non-admin
*"from signing in, signing up, and from any existing session."* The third
clause is not true. RLS still holds — this is not a data breach — but the
switch does not do what it says, and it is currently in use.

**Worth checking before anything else:** whether the pages being blocked are
the point, or whether the intent was to stop *usage*. Those need different
fixes.

### 2. `login_gate()` is an admin-status oracle for anonymous callers

```sql
CREATE OR REPLACE FUNCTION public.login_gate(p_user_id uuid DEFAULT NULL)
  RETURNS TABLE (locked boolean, is_admin boolean, allowed boolean)
  SECURITY DEFINER …
  v_uid := coalesce(p_user_id, (SELECT auth.uid()));
  SELECT coalesce(p.is_admin,false) INTO v_admin FROM public.profiles p WHERE p.id = v_uid;

GRANT EXECUTE ON FUNCTION public.login_gate(uuid) TO anon, authenticated, service_role;
```

`p_user_id` is caller-supplied, the function is `SECURITY DEFINER` so it reads
`profiles` past RLS, and `anon` may execute it. So anyone, signed out, can ask:

```
POST /rest/v1/rpc/login_gate   {"p_user_id": "<any uuid>"}
→ { "locked": true, "is_admin": true, "allowed": true }
```

**This is not an authentication bypass.** The decision that matters is made
server-side against a verified user — the middleware passes the id it got from
`getUser()`, and the layout uses the `profiles` row it already loaded. Calling
the RPC directly returns JSON and changes nobody's session.

What it is, is a disclosure oracle for `profiles.is_admin` — the exact flag
migration `20261001000009` was written to protect — plus the lock state, for
any user id the caller can name. Profile ids are not enumerable from
`profiles` itself (RLS gives `anon` nothing), so this needs an id from
somewhere else to be useful. It is still the wrong thing to hand to `anon`.

The explicit-id parameter exists for a good reason, documented in the
migration: on Render the middleware sometimes could not resolve the session, so
`auth.uid()` was null and admins got locked out. The fix is not to remove the
parameter but to stop untrusted callers from supplying it — honour `p_user_id`
only for `service_role`, or require it to equal `auth.uid()` otherwise.

---

## 🟡 Medium

### 3. `record_usage` lets anyone write unbounded rows

```sql
GRANT EXECUTE ON FUNCTION public.record_usage(text, text, text) TO anon, authenticated, service_role;
```

`p_surface` and `p_device` are clamped to their enums inside the function, and
`p_path` is clamped to 200 characters — but **not normalised**. Normalisation
("/study-material/:id") happens in the *recorder*, before the call. An attacker
simply does not normalise.

`usage_daily`'s primary key is `(day, surface, device, path)`, so each distinct
path string is a new row. 200 characters of arbitrary text is effectively
unlimited distinct rows, one per request, each also landing in the
`(day DESC, hits DESC)` index. There is no rate limit — unlike the contact
form, which got one in `20261001000007`.

Two consequences: the admin usage page's numbers can be set to anything by
anyone, and the table can be grown without bound by an unauthenticated caller.

The migration's own note — *"there is no path through it to anything else,
which is what makes handing it to `anon` safe"* — is right about data access
and does not consider row creation. The table comment identifies normalisation
as the thing preventing growth, and that control sits entirely outside the
trust boundary.

### 4. `app_settings` is world-readable, and the policy covers every future key

```sql
CREATE POLICY app_settings_read_all ON public.app_settings
  FOR SELECT TO anon, authenticated USING (true);
GRANT SELECT ON public.app_settings TO anon, authenticated;
```

Today the table holds one key, and `login_locked` leaking is close to harmless
— `/maintenance` announces it anyway.

The problem is the shape. The table is described as *"Operational switches
flipped with SQL rather than a deploy"*, which is an invitation to add more,
and `USING (true)` is not scoped to a key. The next switch — a feature flag, a
threshold, a provider toggle, a kill switch with a revealing name — is public
the moment it is inserted, and nobody has to decide that.

### 5. A malformed lock value fails open with no signal

```sql
SELECT coalesce((value)::text = 'true', false) INTO v_locked …
```

`value` is `jsonb`. `'true'::jsonb` gives `true` — correct. But
`'"true"'::jsonb` (a JSON *string*) renders as `"true"` with quotes, does not
equal `'true'`, and the gate reads **unlocked**.

Failing open on a database error is deliberate here and well argued in
`lib/auth/login-lock.ts:41-47` — an outage should not lock out the admins who
must fix it. This is a different case: a typo in the switch itself, where the
operator has run an UPDATE, seen "UPDATE 1", and believes the site is locked.
There is no feedback anywhere. For a switch whose whole purpose is to be
flipped by hand under pressure, a `CHECK (jsonb_typeof(value) = 'boolean')` on
the row, or reading it with `(value)::boolean`, would turn a silent no-op into
an error.

---

## 🔵 Low

6. **The suite is still red — same 7 failures, two weeks on.** `npx vitest run`
   → 274 passed, 7 failed, exit 1. All still `topic-charts-rubric.test.tsx`
   via `window.matchMedia`; `tests/setup.ts` still has no stub. This was
   finding 2 on 10-05 and is roughly five lines.

7. **Empty test files are now 8, up from 6 on 10-01.** Two more shipped beside
   the features they name: `lawpass_server/lib/draft-title.test.js` (drafts,
   10-06) and `lawpass_server/db/open-question-grade-counts.test.js` (grading,
   10-05). The pattern is repeating once per feature.

8. **Two hooks now do the same job.** `app/(app)/_components/use-is-narrow.ts`
   (10-06) is a second `matchMedia` + `useSyncExternalStore` viewport hook
   beside `hooks/use-mobile.ts`, with a different breakpoint name and its own
   copy of the logic. It widens the surface affected by finding 6 and gives
   the two implementations room to drift — the same mirror-drift that produced
   the index-direction bug in the publication migrations.

---

## Checked and found sound

- **User drafts** — per-operation RLS policies all scoped to
  `user_id = (SELECT auth.uid())`, `UPDATE` with both `USING` and `WITH CHECK`,
  an index on the RLS column, and the Express side using `req.supabase` (the
  caller's own client) with `authenticate` on the routes. Ownership is enforced
  twice and the columns carry nothing server-authoritative.
- **`usage_daily` reads** — `SELECT`-only grant, admin-only policy. Correct;
  finding 3 is about the write path.
- **`proxy.ts`** — the long-unreviewed file. Path sets are exact-match, so an
  unlisted variant fails *closed* to `/login`; `/maintenance` and the legal
  pages are excluded from the lock so the redirect cannot loop; the matcher
  exclusions are each justified in a comment. The decision to make the layout
  authoritative and the middleware a fast path is documented with the three
  real lockouts that motivated it.
- **`readLoginGate` fail-open** — deliberate, and the cache is only reused
  while `locked: false`, which is the same answer for every caller. The
  reasoning is sound; finding 5 is a different failure mode.
- **`record_usage` enum clamping** — `surface` and `device` cannot be poisoned.

---

## What I need to run the browser pass

The static half is done. For the agent half:

1. **Is the lockdown still on?** It is DB state and I do not query your
   database. If it is on, either unlock it for the run or give me an admin
   login.
2. **QA credentials** — email and password for an account to test with. For
   anything beyond admin-only flows I also need a *non-admin* subscribed
   account, since the paywall now gates at the database.
3. **Confirm both servers should be started** — Next on 3000 and Express on
   4000. A dead `:4000` looks exactly like a broken product.

With those, the agent can take the flows that three passes have now left
uncovered: J3–J6 grading, K/L writes, F5–F7, N admin, and the new drafts,
usage and lockdown flows end to end.
