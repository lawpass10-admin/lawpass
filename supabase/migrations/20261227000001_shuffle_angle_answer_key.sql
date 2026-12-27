-- Rebalance the angle-question answer key.
--
-- THE PROBLEM, measured 2026-12-27 over all 1,160 angle questions:
--
--   letter    correct    share
--   א            316     27.2%
--   ב            761     65.6%     <-- answering ב every time scored 65.6%
--   ג             76      6.6%
--   ד              7      0.6%     <-- correct 7 times in 1,160
--
-- chi-square 1201.4 against a critical value of 7.815. Not a skew, a habit:
-- the generator that wrote these questions put the right answer second and
-- almost never last. A candidate who noticed could pass the angle sections
-- without reading a question, and one who did read was competing with them.
--
-- The other three banks were close to even on the same day (mahoti 22/26/25/26,
-- diuni 19/27/27/27, source 23/23/25/29), so this migration touches only
-- angle_choices. scripts/check-answer-distribution.mjs is the recurring check.
--
-- WHAT THIS DOES NOT CHANGE: which choice is correct. `is_correct` stays on the
-- row it was on. Only `letter` and `display_order` move, so no question's
-- meaning changes and no score changes.

BEGIN;

-- ── 1. The unique constraint has to stand down for the permutation ─────────
-- UNIQUE (angle_question_id, letter) is not deferrable, so it is enforced row
-- by row: swapping א and ב within a question trips it halfway through, before
-- the statement has reached a state that satisfies it again. Dropped and
-- restored inside this transaction rather than made permanently DEFERRABLE,
-- because a deferrable unique constraint cannot back an ON CONFLICT clause and
-- the admin editor may want one later.

ALTER TABLE public.angle_choices
  DROP CONSTRAINT angle_choices_angle_question_id_letter_key;

-- ── 2. Assign new positions ───────────────────────────────────────────────
-- The correct answer's new position is dealt round-robin over a randomly
-- ordered list of questions, so the key lands at exactly 25% per position
-- rather than approximately 25% — the fix is then a fact, not a probability.
-- Round-robin over a RANDOM ordering is what keeps it unexploitable: the
-- counts are even globally, and which bucket any given question fell into is
-- not knowable from the question.
--
-- The three distractors are then shuffled at random into whichever positions
-- the correct answer did not take.

WITH question_slot AS (
  SELECT
    angle_question_id,
    ((row_number() OVER (ORDER BY random()) - 1) % 4) + 1 AS correct_pos
  FROM (SELECT DISTINCT angle_question_id FROM public.angle_choices) q
),
ranked AS (
  SELECT
    c.id,
    s.correct_pos,
    c.is_correct,
    -- rank among this question's three WRONG choices, at random
    row_number() OVER (
      PARTITION BY c.angle_question_id, c.is_correct ORDER BY random()
    ) AS wrong_rank
  FROM public.angle_choices c
  JOIN question_slot s USING (angle_question_id)
),
assigned AS (
  SELECT
    id,
    CASE
      WHEN is_correct THEN correct_pos
      ELSE (
        ARRAY(
          SELECT p FROM generate_series(1, 4) p WHERE p <> correct_pos
        )
      )[wrong_rank]
    END AS new_pos
  FROM ranked
)
UPDATE public.angle_choices c
SET
  display_order = a.new_pos,
  letter = (ARRAY['א', 'ב', 'ג', 'ד'])[a.new_pos]
FROM assigned a
WHERE c.id = a.id;

ALTER TABLE public.angle_choices
  ADD CONSTRAINT angle_choices_angle_question_id_letter_key
  UNIQUE (angle_question_id, letter);

-- ── 3. Follow the letters through to past answers ─────────────────────────
-- 701 attempt rows recorded a letter for an angle question. `selected_choice_id`
-- is stable — it names the row the candidate actually clicked — so the letter
-- is re-derived from it. Without this, a review screen would show a past
-- attempt pointing at whichever choice now holds the old letter: the score
-- would be right and the displayed answer wrong, which is worse than either.
--
-- `is_correct` on the attempt is NOT recomputed. It was decided when the
-- answer was given and stays decided; no past result changes.

UPDATE public.attempts a
SET selected_letter = c.letter
FROM public.angle_choices c
WHERE a.selected_choice_id = c.id
  AND a.angle_question_id IS NOT NULL
  AND a.selected_letter IS DISTINCT FROM c.letter;

-- ── 4. Refuse to commit a result that is still lopsided ───────────────────
-- A guard rather than a comment: if the rebalance did not do what it claims,
-- this transaction must not land. Checks that every position holds between
-- 24% and 26% of the key.

DO $$
DECLARE
  v_total   int;
  v_max     int;
  v_min     int;
BEGIN
  SELECT count(*) INTO v_total FROM public.angle_choices WHERE is_correct;

  SELECT max(n), min(n) INTO v_max, v_min
  FROM (
    SELECT count(*) AS n
    FROM public.angle_choices
    WHERE is_correct
    GROUP BY letter
  ) t;

  IF v_max::numeric / v_total > 0.26 OR v_min::numeric / v_total < 0.24 THEN
    RAISE EXCEPTION
      'answer key still uneven after shuffle: max %, min % of % total',
      v_max, v_min, v_total;
  END IF;
END $$;

COMMIT;
