# QA Report — 2026-12-27 — the last week's changes

**Scope:** the 28 source files changed since 2026-12-20. Two clusters:

| | when | what |
|---|---|---|
| Answer-key lockdown + aggregates | 12-20 | `lib/db/answer-key.ts`, practice/exam DALs, migration `20261220000001` |
| Exam window token + resume rework | 12-27 | `lib/exam/window-token.ts`, exam play/intro/resume/conflict, migration `20261227000001` |

**Method:** static review **plus** a real browser pass by the `qa-flow-tester`
agent (Playwright, Chromium, 1024x768 and 375x750), against both servers
running locally. Every agent claim reproduced below was re-verified
independently before it was written down.

**Nothing has been fixed.**

---

## The headline you asked about: the lockdown is ON

`app_settings.login_locked` is **true**. This is settled, not inferred:

- `GET /signup` and `GET /verify-email` → `307 /maintenance?d=100`, with header
  `x-lockdown: locked=1;session=0;admin=0`.
- The `d` digits are `<locked><session><admin>` = `1,0,0`.
- `readLoginGate` **fails open** (`lib/auth/login-lock.ts:41-47`): any RPC error
  returns `locked: false`. So `locked=1` cannot be a false positive from a
  database hiccup — the only way to produce it is a successful read returning
  true. A false *negative* would be possible; a false positive is not.

Unlock with the `UPDATE` in `20261018000001_app_settings_login_lock.sql`.

**Consequence for this pass:** every file changed this week sits behind the auth
gate, so **none of the exam rework was executed in a browser**. See "Not
covered".

---

## 🟡 Medium

### 1. The consent checkbox links to nothing

`app/(auth)/signup/_components/signup-form.tsx:797` and
`app/(auth)/onboarding/complete-profile/_components/complete-profile-form.tsx:445,453`.

The checkbox reads *"קראתי ואני מסכים/ה ל **תקנון** ול **מדיניות הפרטיות**"* —
"I have read and agree to the Terms and the Privacy Policy" — and **both links
are `href="#"`**. They open nothing. `/terms` and `/privacy` both exist and
return 200, so the destinations are simply unwired.

A user is asked to assert they have read two documents that the page gives them
no way to open. That sits awkwardly beside the NDA work from October, where four
migrations were written to record *which version* of an agreement was accepted —
the care went into recording the consent, and the document it refers to is a
dead link.

Same defect, lower stakes, in the shared `(auth)` layout footer
(`app/(auth)/layout.tsx:114,118,122` — תקנון, פרטיות, צרו קשר), which puts it on
every auth page.

### 2. The single-window guard does not catch a second tab in the same browser

Today's rework moved the exam window token out of `localStorage` and into an
httpOnly cookie. That part is a genuine improvement, and it is implemented
cleanly: the authoritative token is no longer sent to the client at all
(`play/[idx]/page.tsx:135` is explicit about it), and the comparison happens
server-side at `:90`.

But a cookie is shared by **every tab of that browser**, and nothing rotates it
on page load — `setExamWindowCookie` is called in exactly two places, exam
creation (`exam/_actions.ts:135`) and explicit claim (`:664`). The play page
only compares.

So opening a second tab on the same sitting: the cookie matches the stored
token, no conflict is raised, no rotation happens, and **both tabs run at once**.
The guard now fires only for a different browser, profile or device.

`window-token.ts:16` states the opposite — *"they cannot run two windows at once
off one token."* That is true of a second *browser*; it is not true of a second
tab, which is both the commonest case and the one a single-window rule is most
often there to catch.

This is not a regression — `localStorage` was shared across tabs too — but the
comment asserts a property the code does not have.

---

## 🔵 Low

### 3. The accessibility button overlaps the login CTA

Measured, not eyeballed. At 375px the floating `פתח תפריט נגישות` button
occupies x 16–48 / y 8–40; the header's `כניסה לאזור אישי` CTA occupies
x 16–128 / y 11–49. The overlap is 32x29 px — **28% of the CTA's width, at its
leading edge** — and `document.elementFromPoint()` in that region returns the
accessibility button. A tap on the left third of the only entry point to the app
opens the accessibility menu instead. Same defect at 1024px (24x32 px).

### 4. The gate discards the destination

`GET /exam` → `307 /login`, with no `?next=`. Same for `/dashboard`,
`/exam/start`, `/account`, `/admin`. After signing in the user lands on
`/dashboard`, so any deep link into the exam — from an email, a bookmark, a
shared link — is silently lost. Confirmed by curl.

### 5. The landing page advertises an exam that has already happened

`app/(marketing)/_components/landing-copy.ts:94-95`:

```
מועד הבחינה: 22 בדצמבר 2026
ההרשמה למבחן פתוחה עד ל-8 בדצמבר 2026
```

Today is 2026-12-27. Both dates are in the past, so a prospective customer sees
a prep product for an exam that is over and a registration window that closed
three weeks ago. Content, not code — but it is the first thing a visitor reads.

### 6. The suite is still red — same 7 failures, ~12 weeks old

`npx vitest run` → 274 passed, **7 failed**, exit 1. All still
`tests/topic-charts-rubric.test.tsx` via missing `window.matchMedia` in jsdom;
`tests/setup.ts` still has no stub. First reported 2026-10-05, again on 10-19.
Roughly five lines to fix. Typecheck is clean.

---

## Checked and found sound

- **The answer-key lockdown (`20261220000001`) closes a real hole**, and one
  neither earlier pass had found: `source_choices.is_correct`,
  `angle_choices.is_correct` and `open_questions.answers` were readable by any
  authenticated session straight from PostgREST — the answer key itself. Now
  column-restricted, with service-role-only access through `lib/db/answer-key.ts`.
  Both remaining readers (`answer-key.ts`, `admin.ts:1525`) verified to use
  `createAdminClient()`, so nothing breaks.
- **`getRevealKey` deliberately does not check entitlement**, delegating to the
  call site — fragile by design, so all three callers were enumerated and
  checked. Two are server-side marking; the practice reveal is gated on
  `existingAttempt !== null`. Correct, and the comment explains why.
- **Today's shuffle migration is self-verifying.** It drops a unique constraint
  but restores it (line 87), runs inside one transaction, and ends with a
  post-condition that raises — and therefore rolls back — if the answer
  distribution is not within 24–26% per letter.
- **The new tests are real.** `practice-summary-aggregate.test.ts` and
  `exam-results-aggregate.test.ts` carry 11 tests and all pass. The three
  previous features each shipped a named-but-empty stub; this week's did not.
- **Login error handling.** One wrong-credential attempt against a
  `.invalid` address returns `פרטי ההתחברות שגויים` — proper Hebrew, no stack
  trace, and it does not distinguish "no such user" from "wrong password", so
  there is no account-enumeration leak. Client-side validation is correct on
  empty and malformed input.
- **Console and network are clean.** Across eight public pages at two viewports:
  84 console messages, **0 errors, 0 warnings**, no hydration warnings, and zero
  4xx/5xx responses.
- **RTL/bidi is correct**, including the case that usually breaks: on `/terms`,
  per-character rects for `1. מהי הפלטפורמה` put the digit flush with the
  heading's right edge and the period to its left — the correct RTL mirror. No
  raw translation keys anywhere.
- **`/maintenance` itself renders correctly** at both viewports, with the phone
  number properly protected from bidi mangling by a `<bdi>` wrapper.

### Noted, not bugs

- Anonymous 404s are served as `307 /login` by the catch-all in `proxy.ts`.
  Intended; recorded so it is not later mistaken for a defect.
- Express returns **HTTP 200** on a failed sign-in, using an `{ok:false}`
  envelope. Deliberate; worth knowing if anything downstream ever branches on
  status code.

---

## Not covered, and exactly why

**None of this week's exam rework was executed.** `exam/page.tsx`,
`exam-intro.tsx`, `resume-prompt.tsx`, `exam-question.tsx`,
`window-conflict.tsx` and `lib/exam/window-token.ts` all sit behind the auth
gate; the middleware redirects at `/exam` before any of them render. The clean
console result above covers public pages only and says nothing about these.

Blocked by: **no test credentials**, for the fourth pass running. Finding 2 above
is reasoned from source, not observed in a browser — it needs a session to
confirm.

Still untested as a result: the window-claim token end to end, the second-tab
conflict, pause/resume, `submit-final` and double-submit, refresh-around-submit,
and the resume prompt — i.e. precisely what changed today. Also untested: the
lockdown's authenticated legs (`d=110` for a non-admin, pass-through for an
admin).

**What would unblock it:** one seeded account, ideally `is_admin = true` —
because while the lock is on, a non-admin is bounced to `/maintenance` from
`/exam` before reaching anything.
