"use strict";

const { adminClient } = require("../config/supabase");

// Data access for the writing task (מטלת כתיבה) — public.open_questions.
//
// Every query runs under the caller's RLS-scoped client, so the
// open_questions_students_select policy is what actually decides which rows
// come back. Nothing here re-checks authorization.
//
// ONE EXCEPTION: getModelAnswerFor reads with the service role, because the
// `answers` column is revoked from `authenticated`. See the note on that
// function — the authorization still lives in its caller, which is where it
// always was.
//
// Shape of a row: question jsonb, answers jsonb, subject text, type text.
// The answers column is selected by exactly ONE function here —
// getModelAnswerFor, which exists for the "צפה בפתרון המלא" review screen and
// is reached only through a controller that has already checked the caller
// filed an answer to this question and that its marking is finished. It holds
// the model answer, so the student picking a question must never be able to
// fetch it from the network tab: no other query below may name it, and the
// student projections (STUDENT_COLUMNS) deliberately do not.
//
// type='new' ONLY. The 'source' rows are the real exam papers, and they exist
// here as INPUT to the offline generator — a student who was handed one would
// be sitting a past paper rather than a fresh task, and would be one search away
// from its published model answer. Every query below filters on it, and the
// open_questions_students_select policy repeats the filter so a future endpoint
// that forgets it still cannot reach a source row.

const STUDENT_TYPE = "new";

/** The columns a student is allowed to see. Note the absent `answers`. */
const STUDENT_COLUMNS = "open_question_id, subject, type, created_at, question";

/**
 * Ids of the questions the grader can mark — those with an approved rubric.
 *
 * Through an RPC, not a join: open_question_rubrics is admin-only under RLS, so
 * joining to it through the student's client would hide every rubric and with
 * them every question. gradable_open_question_ids() (20260915000001) runs as
 * its owner and returns ids alone. See that migration for why this exists: a
 * question with only a draft rubric was offered to students, answered, and
 * could not be marked.
 */
async function listGradableQuestionIds(supabase) {
  const { data, error } = await supabase.rpc("gradable_open_question_ids");
  if (error) throw error;
  // A SETOF uuid comes back as bare strings; tolerate the object form too, so
  // a PostgREST upgrade that wraps scalars does not silently empty the picker.
  return (data ?? []).map((row) =>
    typeof row === "string" ? row : row.gradable_open_question_ids
  );
}

/**
 * The distinct subjects that actually have at least one question, each with
 * its question count, newest first by most recent question.
 *
 * Postgres has no DISTINCT ON through PostgREST, so the grouping is done here:
 * the row count is small (tens, not thousands) and it saves an RPC for what is
 * one cheap pass over an indexed column.
 *
 * Only GRADABLE questions count. A subject whose only questions are waiting on
 * rubric approval does not appear at all, rather than appearing and leading to
 * a paper whose answer will fail.
 */
async function listSubjects(supabase) {
  const gradable = await listGradableQuestionIds(supabase);
  const { data, error } = await supabase
    .from("open_questions")
    .select("subject, created_at")
    .eq("type", STUDENT_TYPE)
    .in("open_question_id", gradable)
    .not("subject", "is", null)
    .order("created_at", { ascending: false });

  if (error) throw error;

  const bySubject = new Map();
  for (const row of data ?? []) {
    const subject = (row.subject ?? "").trim();
    if (!subject) continue;
    const seen = bySubject.get(subject);
    if (seen) seen.count += 1;
    else bySubject.set(subject, { subject, count: 1, latest: row.created_at });
  }

  return [...bySubject.values()];
}

/**
 * Every question filed under one subject, newest first.
 *
 * Matched on the exact stored string, and nothing is normalised at read time:
 * the list the student picks from is built by grouping these same strings, so a
 * subject is whatever the column says.
 *
 * That makes a damaged spelling a data problem, not a query problem. The
 * subjects come off the PDFs and Hebrew extraction moves commas and mangles the
 * hyphen before the year, which had put four spellings of
 * "תקנות סדר הדין האזרחי, תשע״ט-2018" in the picker as four separate subjects
 * with the questions divided between them. They were merged in migration
 * 20260914000001; a new spelling that appears later belongs fixed the same way.
 */
async function listQuestionsBySubject(supabase, subject) {
  const gradable = await listGradableQuestionIds(supabase);
  const { data, error } = await supabase
    .from("open_questions")
    .select(STUDENT_COLUMNS)
    .eq("type", STUDENT_TYPE)
    .in("open_question_id", gradable)
    .eq("subject", subject)
    .order("created_at", { ascending: false });

  if (error) throw error;
  return data ?? [];
}

/**
 * One question by id, or null when it does not exist, is a 'source' row, or
 * RLS hides it. All three collapse to the same null on purpose — a student
 * pasting an id learns nothing about which rows are there.
 *
 * NOT filtered to gradable questions, unlike the two listings above. The results
 * page reads the question through here to show a student their own submission,
 * and a student who answered a question before its rubric was pulled must still
 * be able to read what they wrote. Filing a NEW answer is refused separately, in
 * submitAnswer, via isGradable.
 */
async function getQuestionById(supabase, id) {
  const { data, error } = await supabase
    .from("open_questions")
    .select(STUDENT_COLUMNS)
    .eq("type", STUDENT_TYPE)
    .eq("open_question_id", id)
    .maybeSingle();

  if (error) throw error;
  return data ?? null;
}

/**
 * File one submission and return the stored row.
 *
 * `user_id` comes from the authenticated session, never from the request body —
 * and the RLS WITH CHECK compares it against auth.uid() anyway, so a forged id
 * is rejected by the database rather than trusted here.
 *
 * `score` is not set. It is the grader's column; the insert policy requires it
 * to arrive NULL, so writing it here would fail the check rather than quietly
 * succeed.
 *
 * `attempt_number` is not set either, for the same reason in reverse: a
 * BEFORE INSERT trigger assigns it from the student's own history for this
 * question (see 20260817000003), so it cannot disagree with the rows already
 * filed. It is selected back because the caller reports it. Nothing here caps
 * the count — re-sitting the same task is allowed, it just gets the next number.
 */
async function insertAnswer(
  supabase,
  { userId, openQuestionId, answerBody, handWriting = null }
) {
  const { data, error } = await supabase
    .from("open_question_answers")
    .insert({
      user_id: userId,
      open_question_id: openQuestionId,
      answer_body: answerBody,
      // Its own column rather than a key inside answer_body: the pages are a
      // different kind of thing from the text — they are assets living
      // elsewhere, with their own lifecycle — and a column is what makes
      // "which submissions were handwritten" a query instead of a scan.
      hand_writing: handWriting,
    })
    .select("answer_id, open_question_id, attempt_number, created_at")
    .single();

  if (error) throw error;
  return data;
}

/**
 * One of the caller's own submissions, with its grading state and score.
 *
 * Runs under the caller's RLS client AND filters by user_id.
 *
 * The filter is load-bearing, not defence in depth. This used to rely on
 * open_question_answers_students_select_own alone, so that someone polling
 * another candidate's answer id got nothing back — true for a student, false
 * for an admin: `open_question_answers_admins_select USING is_admin()` sits
 * beside it, and RLS policies are OR-ed. The id comes straight off the URL, so
 * without this an admin could read any candidate's submission and its marking
 * through /answers/:id — and re-queue it through /answers/:id/regrade.
 *
 * `answer_body` is returned so the results screen can show what was submitted
 * beside the marking; `grading_error` is NOT — a model error message is
 * diagnostics for us, not feedback for a student.
 */
async function getAnswerForUser(supabase, answerId, userId) {
  const { data, error } = await supabase
    .from("open_question_answers")
    .select(
      // grading_error is read so getAnswer can report WHICH kind of failure a
      // failed row was. It is reduced to a category before it is sent; the raw
      // text is never returned to the browser.
      "answer_id, open_question_id, attempt_number, answer_body, hand_writing, score, grading_status, grading_error, created_at, graded_at"
    )
    .eq("answer_id", answerId)
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw error;
  return data ?? null;
}

/**
 * The model answer stored on one question, for the review screen.
 *
 * The ONLY select in this file that names `answers`. It is not a student
 * projection and must never become one: the caller (getSolution) first loads
 * the student's OWN answer row for this question and refuses unless its
 * marking has finished, so a question the student has not sat cannot be opened
 * this way. Handing over the model answer earlier would turn every task into a
 * reading exercise.
 *
 * Runs under the caller's RLS client like everything else here, so the
 * type='new' policy still applies underneath and a 'source' paper — whose
 * official answer is published — cannot be reached at all. Null when the
 * question is gone, is a source row, or was never given an answer by the
 * generator (`answers` is nullable, and a question can exist before one is
 * written).
 */
async function getModelAnswerFor(supabase, questionId) {
  // SERVICE ROLE, not the caller's client: `open_questions.answers` is
  // revoked from `authenticated`, so this read is the only way to the model
  // answer and no candidate can take the same route from their browser.
  //
  // The gate that matters is in the CALLER, unchanged: getSolution loads the
  // student's own answer row for this question first and refuses unless its
  // marking has finished. That is what makes "only after you sat it and got
  // feedback" true — this function just stops the database from being a way
  // around it. `supabase` is still accepted so the signature and the call
  // site stay as they were.
  const { data, error } = await adminClient()
    .from("open_questions")
    // `question` comes too, for its quote bank only: the solution cites its
    // sources by id (L1-Q1), and the citation and text those ids stand for live
    // on the question. They are the sources printed on the student's own paper,
    // so resolving them reveals nothing the student was not already shown.
    .select("open_question_id, answers, question")
    .eq("type", STUDENT_TYPE)
    .eq("open_question_id", questionId)
    .maybeSingle();

  if (error) throw error;
  return data ?? null;
}

/** Whether one question can be marked. See listGradableQuestionIds. */
async function isGradable(supabase, openQuestionId) {
  const gradable = await listGradableQuestionIds(supabase);
  return gradable.includes(openQuestionId);
}

module.exports = {
  isGradable,
  listSubjects,
  listQuestionsBySubject,
  getQuestionById,
  insertAnswer,
  getAnswerForUser,
  getModelAnswerFor,
};
