"use strict";

const { adminClient } = require("../config/supabase");

// The answer key, read with the service role — the only way it is read now.
//
// Twin of lib/db/answer-key.ts on the Next.js side. Both exist because both
// servers grade, and `source_choices.is_correct` / `angle_choices.is_correct`
// are revoked from `authenticated`: a read with the caller's own client can no
// longer see them.
//
// WHY THEY WERE REVOKED. Those columns used to be readable by any subscribed
// candidate — not through this API, which never returns them, but straight
// from PostgREST with the publishable key that ships in every page. A probe as
// a real candidate came back with 4,640 angle rows and 1,164 source rows: the
// whole key, one request away, without sitting a single question.
//
// WHY THE SERVICE ROLE IS RIGHT HERE. The choices are shared content, not user
// data — there is no per-user row to scope. What must be scoped is WHICH
// question the caller may ask about, and that is settled before this is
// called: the controller resolved the question with the caller's own RLS
// client, so an id arriving here is one the candidate was entitled to see.
// This adds the answer to a question they already hold; it never widens which
// questions they can reach.
//
// Only the correct choice's ID is returned, never the choice rows, so there is
// no shape here that could be spread into a response by accident — which is
// how the flag reached the client payload in the first place.

const TABLE = {
  source: { name: "source_choices", fk: "source_question_id" },
  angle: { name: "angle_choices", fk: "angle_question_id" },
};

/**
 * The id of the correct choice for one question, or null.
 *
 * Null is a data fault rather than a normal outcome: a partial unique index
 * means every question should have exactly one correct choice. Callers treat
 * it as a server error instead of marking the attempt correct.
 *
 * @param {"source"|"angle"} kind
 * @param {string} questionId
 */
async function getCorrectChoiceId(kind, questionId) {
  const spec = TABLE[kind];
  if (!spec) return null;

  const { data, error } = await adminClient()
    .from(spec.name)
    .select("id")
    .eq(spec.fk, questionId)
    .eq("is_correct", true)
    .maybeSingle();

  if (error || !data) return null;
  return data.id;
}

module.exports = { getCorrectChoiceId };
