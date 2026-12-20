-- Stop a candidate reading the answer key straight out of the database.
--
-- THE HOLE, and it is the same shape as 20261001000009 (profiles) and
-- 20261001000010 (exam integrity): a policy that is right about the ROW and
-- silent about the COLUMNS, sitting on a table-wide GRANT.
--
--   active_users_view_source_choices / ..._angle_choices
--       USING (the parent question is active AND has_active_subscription())
--   open_questions_students_select
--       USING (type = 'new')
--
-- Both are correct about which rows a candidate may see — they must see the
-- choices, that is the question — and neither says anything about which
-- columns. So `is_correct` came with them.
--
-- WHAT A CANDIDATE COULD DO, measured rather than assumed. Probing as a real
-- subscribed candidate (SET ROLE authenticated + request.jwt.claims, exactly
-- as PostgREST does):
--
--   angle_choices.is_correct    4,640 rows
--   source_choices.is_correct   1,164 rows
--   open_questions.answers         37 rows
--
-- 5,841 rows: the complete key for every practice question, every exam
-- question and every writing task. No exploit — one request from devtools
-- with the publishable key that is already in the page source.
--
-- THE APP WAS NEVER THE LEAK. Both play pages call stripAnswerFromChoices and
-- never ship the flag to the browser; getSolution refuses the model answer
-- until the student's own submission has been marked. The gap was that the
-- database did not enforce what the application was carefully doing, so
-- skipping the application skipped the rule.
--
-- `distractor_analysis` goes with `is_correct`: it explains why each wrong
-- option is wrong, which gives the answer away just as completely.
--
-- WHY THIS IS SAFE FOR GAMEPLAY. Every read that genuinely needs the key was
-- moved to the service role first, and the service role is not subject to
-- these grants. All of them were changed before this migration was written:
--
--   grading      lib/db/answer-key.ts          (practice + exam, Next)
--                lawpass_server/db/answer-key.js (practice + exam, Express)
--   reveal       lib/db/learning360.ts         (practice summary, exam results)
--                app/(app)/practice/play/[idx]  (replay, gated on an attempt)
--   model answer lawpass_server/db/open-questions.js getModelAnswerFor
--   admin editor lib/db/admin.ts getQuestionEditorPayload
--
-- ADMINS ARE `authenticated` TOO. A column grant is role-wide and cannot tell
-- an admin from a candidate, which is why the question editor had to move to
-- the service role as well — it is behind requireAdmin(), so that is sound.
--
-- WHAT STILL WORKS: answering, grading, the reveal after an attempt, the exam
-- results page, the admin editor. WHAT STOPS: reading the key from a browser.

-- ── The two choice tables ──────────────────────────────────────────────────
-- SELECT is revoked and re-granted per column. INSERT/UPDATE/DELETE are left
-- exactly as they were: this migration is about reading, and narrowing writes
-- here would be a second change hiding inside the first.

REVOKE SELECT ON public.source_choices FROM authenticated;
GRANT  SELECT (id, source_question_id, letter, choice_text, display_order, created_at)
  ON public.source_choices TO authenticated;

REVOKE SELECT ON public.angle_choices FROM authenticated;
GRANT  SELECT (id, angle_question_id, letter, choice_text, display_order, created_at)
  ON public.angle_choices TO authenticated;

-- ── The writing task ───────────────────────────────────────────────────────
-- `answers` is the model answer. Everything else on the row is either the
-- candidate's own paper or harmless metadata.

REVOKE SELECT ON public.open_questions FROM authenticated;
GRANT  SELECT (open_question_id, question, subject, type, created_at, generation_meta, legal_area)
  ON public.open_questions TO authenticated;

-- ── anon ───────────────────────────────────────────────────────────────────
-- Nothing is granted to anon on these tables today. Revoking anyway is cheap
-- and means a later blanket `GRANT ... TO anon` cannot quietly reopen this.

REVOKE SELECT ON public.source_choices  FROM anon;
REVOKE SELECT ON public.angle_choices   FROM anon;
REVOKE SELECT ON public.open_questions  FROM anon;

COMMENT ON COLUMN public.source_choices.is_correct IS
  'The answer key. NOT granted to authenticated — read it with the service role only (lib/db/answer-key.ts).';
COMMENT ON COLUMN public.angle_choices.is_correct IS
  'The answer key. NOT granted to authenticated — read it with the service role only (lib/db/answer-key.ts).';
COMMENT ON COLUMN public.open_questions.answers IS
  'The model answer. NOT granted to authenticated — reached only via getModelAnswerFor, after the student''s own submission has been marked.';

-- ── KNOWN GAP, deliberately not closed here ────────────────────────────────
-- `open_questions.question` is jsonb and carries the exam writer's notes in
-- the SAME object as the candidate's paper — legal_topic_analysis,
-- model_answer_outline, common_pitfall. model_answer_outline is a
-- point-by-point plan of the winning answer, so it is an answer key by any
-- honest reading.
--
-- A column grant cannot split a jsonb column, so this migration cannot reach
-- it. The API already protects it with an allowlist (STUDENT_FIELDS in
-- open-questions.controller.js), which means the exposure is the same shape
-- as the one above: safe through the app, open to a direct PostgREST read.
--
-- Closing it properly means moving those three keys out of `question` into
-- their own column or table. That is a data migration plus a generator
-- change, not a grant, and it is written up rather than rushed in alongside.
