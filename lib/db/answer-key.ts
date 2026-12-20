import { createAdminClient } from "@/lib/supabase/admin";

/**
 * The answer key, read with the service role — the ONLY way it is read now.
 *
 * ── Why this file exists ───────────────────────────────────────────────────
 * `source_choices.is_correct` and `angle_choices.is_correct` used to be
 * readable by any subscribed candidate. Not through the app — both play pages
 * call `stripAnswerFromChoices` and never ship the flag to the browser — but
 * straight from PostgREST with the publishable key that is already in every
 * page. A probe as a real candidate returned 4,640 angle rows and 1,164
 * source rows: the complete key, one devtools request away.
 *
 * The migration that closed it revokes those columns from `authenticated`.
 * That breaks every server-side read that went through the caller's own
 * client — grading among them — so those reads come here instead.
 *
 * ── Why the service role is right here ─────────────────────────────────────
 * The choices are SHARED CONTENT, not user data; there is no per-user row to
 * scope. What must be scoped is WHICH question the caller may ask about, and
 * that is already settled before this is called: the caller resolved the
 * question with the user's own RLS client, so an id reaching this file is one
 * the candidate was entitled to see. This adds the answer to a question they
 * already hold — it never widens which questions they can reach.
 *
 * ── Why it never returns the flag to a caller that might forward it ────────
 * Only the correct choice's ID comes back, not the choice objects. Grading
 * needs `chosen.id === correctId` and nothing more, so there is no shape here
 * that could be spread into a response by accident — which is exactly how the
 * flag ended up in the client payload the first time.
 */

export type ChoiceKind = "source" | "angle";

const TABLE: Record<ChoiceKind, { name: string; fk: string }> = {
  source: { name: "source_choices", fk: "source_question_id" },
  angle: { name: "angle_choices", fk: "angle_question_id" },
};

/**
 * The id of the correct choice for one question, or null when the question
 * has no correct choice recorded.
 *
 * Null is a data fault, not a normal outcome — a partial unique index
 * (`idx_source_ch_one_correct`) means every question should have exactly one.
 * Callers treat it as a server error rather than marking the attempt correct.
 */
export async function getCorrectChoiceId(
  kind: ChoiceKind,
  questionId: string
): Promise<string | null> {
  const { name, fk } = TABLE[kind];
  const admin = createAdminClient();

  const { data, error } = await admin
    .from(name)
    .select("id")
    .eq(fk, questionId)
    .eq("is_correct", true)
    .maybeSingle<{ id: string }>();

  if (error || !data) return null;
  return data.id;
}

/**
 * The answer key for a question, for the REVEAL — after an attempt exists, or
 * after an exam is submitted. Carries `distractor_analysis` too, which is the
 * other half of the key: it explains why each wrong option is wrong.
 *
 * Callers must have established that the candidate is entitled to see the
 * answer before calling this. It does not check; it cannot — it has no
 * attempt and no session, by design, so that the decision stays at the call
 * site where the attempt is already in hand.
 */
export async function getRevealKey(
  kind: ChoiceKind,
  questionId: string
): Promise<Map<string, { is_correct: boolean; distractor_analysis: string | null }>> {
  const { name, fk } = TABLE[kind];
  const admin = createAdminClient();

  const { data, error } = await admin
    .from(name)
    .select("id, is_correct, distractor_analysis")
    .eq(fk, questionId)
    .returns<
      { id: string; is_correct: boolean; distractor_analysis: string | null }[]
    >();

  const map = new Map<
    string,
    { is_correct: boolean; distractor_analysis: string | null }
  >();
  if (error || !data) return map;

  for (const row of data) {
    map.set(row.id, {
      is_correct: row.is_correct,
      distractor_analysis: row.distractor_analysis,
    });
  }
  return map;
}
