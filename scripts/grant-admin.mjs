// scripts/grant-admin.mjs — make someone an admin, creating the account if needed.
//
//   node scripts/grant-admin.mjs shelly.arviv@gmail.com            # dry run
//   node scripts/grant-admin.mjs shelly.arviv@gmail.com --apply    # do it
//
// ── Why a script and not an UPDATE ─────────────────────────────────────────
// Promoting an EXISTING user is one UPDATE. The hard case is someone who has
// never signed up: `profiles.id` is a foreign key to `auth.users.id`, so
// there is no row to flip and nothing to UPDATE. And they cannot register
// their way in while the lockdown is on, which is exactly when you need to
// add an admin.
//
// So this does the whole chain: create the auth user, insert the profile with
// the flags set, and leave the password for them to choose.
//
// ── NO PASSWORD IS SET HERE ────────────────────────────────────────────────
// `createUser` is called with `email_confirm: true` and no password, so the
// account exists and is verified but cannot be signed into yet. The new admin
// sets their own via "שכחתי סיסמה" on /forgot-password — which stays open
// during a lockdown, deliberately, for this reason. Nothing has to invent a
// password, print one, or send one over a channel.
//
// ── Idempotent ─────────────────────────────────────────────────────────────
// Re-running is safe: an existing auth user is reused, and the profile is
// upserted. Running it on someone who is already an admin changes nothing.
//
// DRY RUN BY DEFAULT. Without --apply it reports exactly what it would do and
// writes nothing. This grants access to every candidate's exam data, which is
// not a thing to do by accident on a half-typed command.

import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";

dotenv.config({ path: ".env.local" });
dotenv.config();

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const DIRECT_URL = process.env.DIRECT_URL;
const POOLED_URL = process.env.DATABASE_URL || process.env.SUPABASE_DB_URL;

const argv = process.argv.slice(2);
const email = argv.find((a) => !a.startsWith("--"));
const APPLY = argv.includes("--apply");
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};

if (!email) {
  console.error("usage: node scripts/grant-admin.mjs <email> [--apply] [--name \"שם מלא\"]");
  process.exit(2);
}
if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SECRET_KEY in .env.local.");
  process.exit(1);
}

/**
 * Placeholders for the NOT NULL profile columns nobody has asked this person
 * for yet. Same values scripts/create-qa-testers.mjs uses, and all of them
 * editable by the owner at /account — a guess at someone's birth date is a
 * guess, so it is an obvious one rather than a plausible one.
 */
const PLACEHOLDER = {
  gender: "prefer_not_to_say",
  birth_date: "1990-01-01",
  signup_source: "email",
};

const admin = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

// Direct pg for the auth.users lookup: PostgREST does not expose the auth
// schema, and auth.admin.listUsers is unreliable on this project. Mirrors
// the connection strategy in scripts/apply-sql.mjs.
async function connectPg() {
  const tried = [];
  for (const url of [DIRECT_URL, POOLED_URL].filter(Boolean)) {
    const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
    try {
      await client.connect();
      return client;
    } catch (err) {
      tried.push(`${url.split("@")[1]?.split("/")[0] ?? url}: ${err.code ?? err.message}`);
    }
  }
  throw new Error(`Could not connect to Postgres. Tried: ${tried.join(" | ")}`);
}

const pgClient = await connectPg();

const found = await pgClient.query(
  "SELECT id FROM auth.users WHERE LOWER(email) = LOWER($1) LIMIT 1",
  [email]
);
let userId = found.rows[0]?.id ?? null;

const existingProfile = userId
  ? (await pgClient.query("SELECT is_admin, full_name FROM public.profiles WHERE id = $1", [userId]))
      .rows[0] ?? null
  : null;

const fullName = flag("name", existingProfile?.full_name ?? email.split("@")[0]);

console.log(`email            ${email}`);
console.log(`auth user        ${userId ? `exists (${userId})` : "DOES NOT EXIST — will be created"}`);
console.log(
  `profile          ${
    existingProfile ? `exists, is_admin=${existingProfile.is_admin}` : "none — will be created"
  }`
);
console.log(`full_name        ${fullName}${flag("name", null) ? "" : "  (placeholder — editable at /account)"}`);
console.log(`will set         is_admin=true, nda_accepted_at=now, nda_acceptance_method=admin_backfill`);
console.log(`                 (nda_approved is generated from nda_accepted_at)`);
console.log(`subscription     not touched`);
console.log("");

if (!APPLY) {
  console.log("DRY RUN — nothing was written. Re-run with --apply to do it.");
  await pgClient.end();
  process.exit(0);
}

if (!userId) {
  // No password on purpose — see the header. email_confirm skips the
  // confirmation mail; the account is verified and simply has no way in yet.
  const { data: created, error } = await admin.auth.admin.createUser({
    email,
    email_confirm: true,
    user_metadata: { full_name: fullName },
  });
  if (error || !created?.user) {
    throw new Error(`createUser: ${error?.message ?? "no user returned"}`);
  }
  userId = created.user.id;
  console.log(`created auth user   ${userId}`);
}

const now = new Date().toISOString();

// Upsert by id so a re-run is a no-op rather than a duplicate-key error.
// `terms_accepted_at` and the NDA fields are stamped as an ADMIN BACKFILL,
// which is what nda_acceptance_method records — this person has not clicked
// anything, and the column says so rather than implying they did.
const { error: profileErr } = await admin.from("profiles").upsert(
  {
    id: userId,
    full_name: fullName,
    gender: existingProfile ? undefined : PLACEHOLDER.gender,
    birth_date: existingProfile ? undefined : PLACEHOLDER.birth_date,
    signup_source: existingProfile ? undefined : PLACEHOLDER.signup_source,
    terms_accepted_at: existingProfile ? undefined : now,
    is_admin: true,
    // NOT nda_approved — it is a GENERATED column,
    // `(nda_accepted_at IS NOT NULL)`, and Postgres rejects any attempt to
    // write it. Stamping the timestamp is what makes it true, which is the
    // right shape: approval cannot drift away from the thing that caused it.
    nda_accepted_at: now,
    nda_version: "1.0",
    nda_acceptance_method: "admin_backfill",
  },
  { onConflict: "id" }
);

if (profileErr) throw new Error(`profile upsert: ${profileErr.message}`);

const after = await pgClient.query(
  "SELECT is_admin, nda_approved, nda_acceptance_method, full_name FROM public.profiles WHERE id = $1",
  [userId]
);

console.log(`profile written     ${JSON.stringify(after.rows[0])}`);
console.log("");
console.log("DONE. Next step for them:");
console.log("  1. open /forgot-password and enter this address");
console.log("  2. follow the email to set a password");
console.log("  3. sign in at /login — admin access applies immediately");

await pgClient.end();
