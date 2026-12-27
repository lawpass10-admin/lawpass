// rebalance-angle-choice-lengths.mjs — take the length tell out of the angle
// question bank by retargeting DISTRACTOR lengths, never the correct answer.
//
// Three steps, in order. Generating never writes; only --from writes.
//
//   node scripts/rebalance-angle-choice-lengths.mjs --dry-run       # plan only, calls nothing
//   node scripts/rebalance-angle-choice-lengths.mjs --limit=30      # rewrite 30 -> run.json
//   node scripts/render-angle-length-review.mjs                     # read the page
//   node scripts/rebalance-angle-choice-lengths.mjs --from=run.json --dry-run
//   node scripts/rebalance-angle-choice-lengths.mjs --from=run.json # write exactly what you read
//
// ── THE PROBLEM ───────────────────────────────────────────────────────────
// Measured 2026-12-27 over 1,160 angle questions: the correct answer is
// strictly the longest of the four in 75.3% of them, and averages 100.3
// characters against 69.3 for its distractors. Pick the longest option every
// time and you score three in four without reading the law. The three
// human-authored banks (mahoti 21.5%, diuni 23.5%, source 22.3%) sit at the
// 25% chance line, so this is the generator's habit, not the subject's.
//
// ── WHY NOT JUST PAD THE DISTRACTORS ──────────────────────────────────────
// Simulated against the real rows, the obvious bands all miss:
//
//   pad to 0.70-1.00x of the correct answer -> correct longest 100.0%  (worse!)
//   pad to 0.85-1.15x                       -> 12.0%, but 2nd-longest 40.8%
//   pad to 0.90-1.25x                       ->  1.8%, badly inverted
//
// Capping distractors at the correct answer's length makes it win every time.
// Centering them on it overshoots: three distractors each ~50% likely to be
// shorter means all three are shorter 0.5^3 = 12.5% of the time, which is the
// same tell in reverse — "never the longest" is information, and a candidate
// who picks the SECOND longest then scores 40.8%. There is no band that
// reliably lands on 25%: you would need each distractor shorter with
// probability 0.25^(1/3) = 0.63, balanced on a knife edge.
//
// ── WHAT THIS DOES INSTEAD: DEAL THE RANK ─────────────────────────────────
// Same trick that fixed the letter skew. Do not aim at an average — assign the
// outcome. Per question, deal how many distractors must be LONGER than the
// correct answer (0, 1, 2, 3, cycling over a deterministic order), so across
// the bank the correct answer is longest in a quarter of questions, second in
// a quarter, and so on. Exact by construction: 25.0 / 25.0 / 25.0 / 25.0.
//
// ── MINIMAL TOUCH ─────────────────────────────────────────────────────────
// A "shorter" slot only has to be BELOW the correct answer, and most
// distractors already are (69 chars against 100). So those are left EXACTLY as
// written. That is why this rewrites 49.5% of distractors where padding to
// 0.85-1.15x rewrites 79.0%, and why 20.7% of questions need no change at all.
// Less text invented, fewer chances to break something, and a smaller review.
//
// ── WHAT IS NEVER TOUCHED ─────────────────────────────────────────────────
// The correct answer, and `is_correct` on any row. The answer key cannot move
// as a result of running this. The correct answer is sent to the model as
// read-only context so a rewritten distractor stays wrong, and the model is
// told it may not reproduce or approach its meaning.
//
// ── THE RISK THIS CARRIES, AND THE GUARD ──────────────────────────────────
// Dealing the rank means roughly 1.5 distractors per question must end up
// LONGER than the correct answer. Adding qualifying text to a wrong answer can
// make it defensible — i.e. accidentally arguable. Every rewrite is therefore
// anchored to the row's existing distractor_analysis (all 3,480 have one), and
// the model must restate why the option is still wrong. A rewrite whose stated
// reason has drifted from the stored one is a rewrite to read before trusting.
//
// Nothing is written to the database unless --apply is passed. The default run
// produces a review file and an HTML page to read first.

import dotenv from "dotenv";
import pg from "pg";
import { z } from "zod";
import { writeFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, "..");
dotenv.config({ path: join(appRoot, ".env.local") });
dotenv.config({ path: join(appRoot, ".env") });

const argv = process.argv.slice(2);
const flagOf = (n) => {
  const hit = argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : null;
};
const dryRun = argv.includes("--dry-run");
// --from=<run.json> writes the rewrites in a run file that has been reviewed,
// and calls no model. This is the ONLY way text reaches the database.
//
// It used to be `--apply`, which re-ran the model and wrote whatever that
// second run produced — so the text reviewed was never the text applied, and
// the review step decided nothing. That happened once for real, on 2026-12-27:
// a reviewed 13:02 batch was approved and an unreviewed 13:19 batch landed.
const fromJson = flagOf("from");
const limit = Number(flagOf("limit") ?? 30);

if (argv.includes("--apply") && !fromJson) {
  console.error("  --apply no longer writes anything on its own.");
  console.error("");
  console.error("  Generating and writing in one step means approving one batch and");
  console.error("  applying another. Generate first, read the page, then apply that file:");
  console.error("");
  console.error("    node scripts/rebalance-angle-choice-lengths.mjs --limit=30");
  console.error("    node scripts/render-angle-length-review.mjs");
  console.error("    node scripts/rebalance-angle-choice-lengths.mjs --from=<the run>.json");
  process.exit(1);
}
const MODEL = flagOf("model") ?? "claude-opus-5-5";
const EFFORT = flagOf("effort") ?? "high";
// Review files land inside the project so the editor can open them, in a
// gitignored folder, each run timestamped so nothing overwrites anything.
const outDir = flagOf("out") ?? join(appRoot, "scratch", "angle-lengths");

// Bands. A "longer" slot must exceed the correct answer; a "shorter" slot must
// stay under it. The width only controls how natural the result reads — the
// 25% guarantee comes from which side of the correct answer each slot lands on,
// not from these numbers.
const LONGER = [1.05, 1.3];
const SHORTER = [0.7, 0.92];
// A shorter slot already under this needs no work at all.
const SHORTER_OK = 0.95;
// And a longer slot already over this needs none either.
const LONGER_OK = 1.05;

const client = new pg.Client({ connectionString: process.env.DIRECT_URL });
await client.connect();

// ── apply a reviewed run, calling no model ───────────────────────────────
if (fromJson) {
  const run = JSON.parse(readFileSync(fromJson, "utf8"));
  // mustBeLonger lives on `planned`, not on the rewrite, and it is the whole
  // point of the exercise — so carry it across by letter. Deriving it from the
  // rewrite's own length instead (len > correct) would make the check below
  // tautological and it would never fire.
  const planned = run.results.flatMap((r) =>
    (r.rewrites ?? []).map((w) => ({
      ...w,
      qid: r.id,
      mustBeLonger: r.planned?.find((p) => p.letter === w.letter)?.mustBeLonger ?? null,
    })),
  );
  const clean = planned.filter((w) => !w.problems?.length);
  console.log(`  ${fromJson}`);
  console.log(`  ${planned.length} rewrites in the file, ${clean.length} passed validation when generated.`);
  console.log("");

  // Every row is re-checked against the database as it stands NOW, not as it
  // stood when the file was written. A row whose text has moved since has been
  // changed by something else, and an approval of the old text is no longer an
  // approval of anything — so it is skipped, loudly, rather than overwritten.
  const stale = [];
  const bad = [];
  const ready = [];
  for (const w of clean) {
    const q = await client.query(
      `SELECT ac.choice_text, ac.is_correct,
              (SELECT length(choice_text) FROM angle_choices
               WHERE angle_question_id = ac.angle_question_id AND is_correct) AS correct_len
       FROM angle_choices ac WHERE ac.id = $1`,
      [w.choice_id],
    );
    const row = q.rows[0];
    if (!row) { bad.push({ w, why: "row no longer exists" }); continue; }
    if (row.is_correct) { bad.push({ w, why: "row is now the CORRECT answer" }); continue; }
    if (row.choice_text === w.new_text) { stale.push({ w, why: "already applied" }); continue; }
    if (row.choice_text !== w.was) { stale.push({ w, why: "text changed since the review" }); continue; }
    // The length rule has to still hold against the correct answer AS IT IS
    // NOW. The correct answer is never rewritten by this script, but it can be
    // edited in the admin screens between a review and an apply, and that moves
    // the line every target was measured from.
    const cl = Number(row.correct_len);
    if (w.mustBeLonger === true && w.len <= cl) {
      bad.push({ w, why: `must exceed the correct answer, now ${cl}, but is ${w.len}` });
      continue;
    }
    if (w.mustBeLonger === false && w.len >= cl) {
      bad.push({ w, why: `must stay under the correct answer, now ${cl}, but is ${w.len}` });
      continue;
    }
    ready.push(w);
  }

  console.log(`  ready to write        ${ready.length}`);
  if (stale.length) console.log(`  skipped as stale      ${stale.length}`);
  if (bad.length) console.log(`  skipped as unsafe     ${bad.length}`);
  for (const s of [...stale, ...bad]) {
    console.log(`    ${s.w.qid.slice(0, 8)} ${s.w.letter} — ${s.why}`);
  }
  console.log("");

  if (ready.length === 0) {
    console.log("  Nothing to write.");
    await client.end();
    process.exit(0);
  }

  // --from --dry-run runs every check above and writes nothing, so the apply
  // path can be verified without applying. Added 2026-12-27 after verifying the
  // staleness guard wrote a row: the run had one genuinely applicable rewrite
  // left, did exactly what it is built to do, and wrote it. A check that can
  // change the thing it is checking is not a check.
  if (dryRun) {
    console.log("  DRY RUN — these would be written, and nothing was:");
    for (const w of ready) {
      console.log(`    ${w.qid.slice(0, 8)} ${w.letter}  ${w.was.length} -> ${w.len} chars`);
    }
    console.log("");
    console.log(`  ${ready.length} rewrites ready. Re-run without --dry-run to write them.`);
    await client.end();
    process.exit(0);
  }

  let written = 0;
  try {
    await client.query("BEGIN");
    for (const w of ready) {
      // is_correct = false in the WHERE clause: the answer key cannot move here
      // even if something above this line is wrong.
      const res = await client.query(
        `UPDATE angle_choices SET choice_text = $1
         WHERE id = $2 AND is_correct = false AND choice_text = $3`,
        [w.new_text, w.choice_id, w.was],
      );
      written += res.rowCount;
    }
    await client.query("COMMIT");
    console.log(`  APPLIED — ${written} distractors updated from the reviewed file.`);
    console.log("  Now re-run: node scripts/check-answer-distribution.mjs");
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(`  ROLLED BACK — ${error.message}`);
    process.exitCode = 1;
  }
  await client.end();
  process.exit(process.exitCode ?? 0);
}

// The 709 worst: correct answer strictly the longest AND more than 1.3x the
// average distractor. Ordered by id so the rank dealing below is stable across
// runs — re-running does not reshuffle what an earlier run already decided.
const { rows } = await client.query(
  `
  WITH o AS (
    SELECT angle_question_id qid, is_correct, length(choice_text) len
    FROM angle_choices
  ),
  agg AS (
    SELECT qid,
           max(len) maxlen,
           max(len) FILTER (WHERE is_correct) clen,
           count(*) FILTER (
             WHERE len = (SELECT max(len) FROM o o2 WHERE o2.qid = o.qid)
           ) nmax,
           avg(len) FILTER (WHERE NOT is_correct) wavg
    FROM o GROUP BY qid
  ),
  bad AS (
    SELECT qid FROM agg
    WHERE clen = maxlen AND nmax = 1 AND clen > wavg * 1.3
  )
  SELECT q.id,
         q.question_text,
         sq.question_text AS source_text,
         json_agg(json_build_object(
           'id', ac.id,
           'letter', ac.letter,
           'text', ac.choice_text,
           'len', length(ac.choice_text),
           'ok', ac.is_correct,
           'why', ac.distractor_analysis
         ) ORDER BY ac.display_order) AS choices
  FROM bad b
  JOIN angle_questions q ON q.id = b.qid
  JOIN angle_choices ac ON ac.angle_question_id = q.id
  LEFT JOIN source_questions sq ON sq.id = q.source_question_id
  GROUP BY q.id, q.question_text, sq.question_text
  ORDER BY q.id
  `,
);

let pool = rows.filter(
  (r) => r.choices.length === 4 && r.choices.filter((c) => c.ok).length === 1,
);

// Questions handled by an earlier run are skipped, unless --redo.
//
// A quarter of the backlog is dealt rank 0 — the correct answer SHOULD be the
// longest there, which is exactly what the backlog query looks for. So those
// questions still match the filter after being correctly handled, and a second
// run would pay to rewrite them again and re-deal them to a different rank.
// After the first 30, 8 of them came back for precisely this reason.
let skipped = 0;
if (!argv.includes("--redo")) {
  const done = new Set();
  try {
    for (const f of readdirSync(outDir).filter((x) => x.endsWith(".json"))) {
      for (const r of JSON.parse(readFileSync(join(outDir, f), "utf8")).results ?? []) {
        done.add(r.id);
      }
    }
  } catch {
    // no runs yet — nothing to skip
  }
  const before = pool.length;
  pool = pool.filter((r) => !done.has(r.id));
  skipped = before - pool.length;
}

const batch = limit > 0 ? pool.slice(0, limit) : pool;

console.log(`  ${pool.length} questions remaining; this run takes ${batch.length}.`);
if (skipped) console.log(`  ${skipped} skipped — already handled by an earlier run (--redo to include).`);
console.log(`  model ${MODEL}, effort ${EFFORT}${dryRun ? ", DRY RUN" : ""}`);
console.log("  database writes: none — a generate run never writes");
console.log("");

const U = (lo, hi) => lo + Math.random() * (hi - lo);

// Plan one question: deal the rank, then hand the "longer" slots to the
// distractors that are already longest, so the least text has to change.
function plan(row, index) {
  const correct = row.choices.find((c) => c.ok);
  const wrong = row.choices.filter((c) => !c.ok);
  const wantLonger = index % 4; // 0..3 distractors must exceed the correct answer
  const byLen = [...wrong].sort((a, b) => b.len - a.len);

  return byLen.map((d, k) => {
    const mustBeLonger = k < wantLonger;
    const inBand = mustBeLonger
      ? d.len > correct.len * LONGER_OK
      : d.len < correct.len * SHORTER_OK;
    const [lo, hi] = mustBeLonger ? LONGER : SHORTER;
    return {
      ...d,
      mustBeLonger,
      keep: inBand,
      target: inBand ? d.len : Math.round(correct.len * U(lo, hi)),
    };
  });
}

const SYSTEM_PROMPT = `אתה עורך תוכן למאגר שאלות לבחינת ההסמכה של לשכת עורכי הדין בישראל.

המשימה: לכתוב מחדש מסיחים (תשובות שגויות) כך שאורכם ישתנה, בלי לשנות את מה שהופך אותם לשגויים.

כללי ברזל:
1. המסיח חייב להישאר שגוי — מאותה סיבה משפטית בדיוק שנמסרה לך.
2. אסור להתקרב במשמעות לתשובה הנכונה. התשובה הנכונה נמסרת לך לידיעה בלבד.
3. אסור להוסיף עובדות חדשות שאינן נובעות מהשאלה.
4. המסיח חייב להישאר מפתה — תשובה שנראית שגויה מיד אינה מסיח.
5. עברית משפטית תקנית, באותו רישום לשוני של שאר האפשרויות.

כאשר נדרש להאריך מסיח: הוסף סייג, החרגה או נימוק משפטי שנשמע סביר אך עדיין שגוי.
כאשר נדרש לקצר: הסר מילים, לא את הטעות עצמה.`;

const RewriteSchema = z.object({
  rewrites: z.array(
    z.object({
      letter: z.string(),
      new_text: z.string(),
      why_still_wrong: z.string(),
    }),
  ),
});

function buildUserPrompt(row, planned) {
  const correct = row.choices.find((c) => c.ok);
  const todo = planned.filter((p) => !p.keep);
  return `השאלה שבה מדובר:

${row.source_text ? `רקע עובדתי:\n${row.source_text}\n\n` : ""}${row.question_text}

התשובה הנכונה (לידיעתך בלבד — אין לשנותה ואין להתקרב אליה):
${correct.letter}. ${correct.text}

המסיחים לכתיבה מחדש:

${todo
  .map(
    (p) => `אות ${p.letter}
הנוסח הקיים: ${p.text}
מדוע הוא שגוי: ${p.why}
אורך נוכחי: ${p.len} תווים
אורך נדרש: כ-${p.target} תווים (${p.mustBeLonger ? "להאריך" : "לקצר"})`,
  )
  .join("\n\n")}

החזר JSON עם rewrites: לכל אות — new_text באורך הנדרש (סטייה של עד 15% תקינה), ו-why_still_wrong המנסח מחדש את אותה סיבה משפטית לכך שהמסיח שגוי.`;
}

// ── dry run: show the plan, call nothing ─────────────────────────────────
if (dryRun) {
  let keep = 0,
    rewrite = 0;
  const dealt = [0, 0, 0, 0];
  batch.forEach((row, i) => {
    const p = plan(row, i);
    dealt[i % 4]++;
    p.forEach((x) => (x.keep ? keep++ : rewrite++));
  });
  console.log(`  plan for ${batch.length} questions:`);
  console.log(`    distractors left exactly as written  ${keep}`);
  console.log(`    distractors to rewrite               ${rewrite}`);
  console.log(`    rank dealt (0/1/2/3 longer)          ${dealt.join(" / ")}`);
  console.log("");
  // Show a question that actually has work. Roughly a fifth of them come out
  // already balanced, and a prompt with an empty list teaches nothing.
  const idx = batch.findIndex((row, i) => plan(row, i).some((p) => !p.keep));
  if (idx === -1) {
    console.log("  every question in this batch is already balanced — nothing to prompt.");
  } else {
    console.log(`  ── prompt for question ${idx + 1} of ${batch.length} ──────────────`);
    console.log(buildUserPrompt(batch[idx], plan(batch[idx], idx)));
  }
  await client.end();
  process.exit(0);
}

// ── the real run ─────────────────────────────────────────────────────────
const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error("  ANTHROPIC_API_KEY is not set in .env.local");
  await client.end();
  process.exit(1);
}

const [{ default: Anthropic }, helpers] = await Promise.all([
  import("@anthropic-ai/sdk"),
  import("@anthropic-ai/sdk/helpers/zod"),
]);
const anthropic = new Anthropic({ apiKey, maxRetries: 3, timeout: 10 * 60 * 1000 });

const results = [];
let failed = 0;
let inTok = 0,
  outTok = 0;

for (const [i, row] of batch.entries()) {
  const planned = plan(row, i);
  const todo = planned.filter((p) => !p.keep);
  const label = `[${i + 1}/${batch.length}] ${row.id.slice(0, 8)}`;

  if (todo.length === 0) {
    console.log(`${label} already balanced — nothing to do`);
    results.push({ id: row.id, question: row.question_text, planned, rewrites: [], untouched: true });
    continue;
  }

  let message;
  try {
    message = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 4000,
      thinking: { type: "adaptive" },
      output_config: { effort: EFFORT, format: helpers.zodOutputFormat(RewriteSchema) },
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildUserPrompt(row, planned) }],
    });
  } catch (error) {
    failed++;
    console.log(`${label} FAILED — ${error.message}`);
    continue;
  }
  inTok += message.usage?.input_tokens ?? 0;
  outTok += message.usage?.output_tokens ?? 0;

  if (message.stop_reason === "refusal" || message.stop_reason === "max_tokens") {
    failed++;
    console.log(`${label} ${message.stop_reason}`);
    continue;
  }

  const text = message.content.find((b) => b.type === "text")?.text ?? "";
  let parsed;
  try {
    parsed = RewriteSchema.parse(JSON.parse(text));
  } catch (error) {
    failed++;
    console.log(`${label} response was not usable — ${error.message}`);
    continue;
  }

  // Validate every rewrite before it is allowed anywhere near the database.
  const correct = row.choices.find((c) => c.ok);
  const checked = [];
  for (const rw of parsed.rewrites) {
    const target = todo.find((p) => p.letter === rw.letter);
    if (!target) continue;
    const len = rw.new_text.length;
    const problems = [];
    if (len < target.target * 0.85 || len > target.target * 1.15)
      problems.push(`length ${len}, wanted ~${target.target}`);
    if (target.mustBeLonger && len <= correct.len)
      problems.push(`must exceed the correct answer (${correct.len}) but is ${len}`);
    if (!target.mustBeLonger && len >= correct.len)
      problems.push(`must stay under the correct answer (${correct.len}) but is ${len}`);
    if (!/[\u0590-\u05FF]/.test(rw.new_text)) problems.push("no Hebrew");
    if (rw.new_text.trim() === correct.text.trim()) problems.push("identical to the correct answer");
    checked.push({ ...rw, choice_id: target.id, was: target.text, target: target.target, len, problems });
  }

  const bad = checked.filter((c) => c.problems.length);
  console.log(
    `${label} ${checked.length} rewritten${bad.length ? `, ${bad.length} FAILED VALIDATION` : ""}`,
  );
  results.push({ id: row.id, question: row.question_text, planned, rewrites: checked });
}

// ── write the review files ───────────────────────────────────────────────
mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const jsonPath = join(outDir, `angle-lengths-${stamp}.json`);
writeFileSync(jsonPath, JSON.stringify({ model: MODEL, effort: EFFORT, results }, null, 2), "utf8");

const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const htmlPath = join(outDir, `angle-lengths-${stamp}.html`);
writeFileSync(
  htmlPath,
  `<!DOCTYPE html><html dir="rtl" lang="he"><meta charset="utf-8">
<title>בדיקת איזון אורכי מסיחים</title>
<style>
 body{font-family:system-ui,'Segoe UI',Arial;margin:0;padding:2rem;background:#f6f7f9;color:#111;line-height:1.7}
 h1{font-size:1.4rem;margin:0 0 .3rem}
 .sub{color:#666;font-size:.9rem;margin-bottom:2rem}
 .q{background:#fff;border:1px solid #e3e5e8;border-radius:12px;padding:1.2rem 1.4rem;margin-bottom:1.2rem}
 .stem{font-weight:600;margin-bottom:.9rem}
 .opt{padding:.55rem .8rem;border-radius:8px;margin:.3rem 0;font-size:.95rem}
 .correct{background:#eaf7ee;border:1px solid #bfe3ca}
 .kept{background:#fafafa;border:1px solid #eee;color:#555}
 .new{background:#fff8e6;border:1px solid #f0dca8}
 .was{color:#999;text-decoration:line-through;font-size:.85rem;display:block;margin-top:.35rem}
 .why{color:#6b6b6b;font-size:.82rem;margin-top:.35rem;font-style:italic}
 .len{color:#888;font-size:.78rem;font-weight:600;margin-inline-start:.4rem}
 .bad{background:#fdeaea;border:1px solid #f0b4b4}
 .tag{font-size:.72rem;background:#eef1f5;border-radius:5px;padding:.1rem .45rem;color:#555}
</style>
<h1>בדיקת איזון אורכי מסיחים</h1>
<div class="sub">${esc(MODEL)} · ${results.length} שאלות · התשובה הנכונה לא שונתה באף שאלה</div>
${results
  .map((r) => {
    const parts = r.planned
      .map((p) => {
        const rw = (r.rewrites || []).find((x) => x.letter === p.letter);
        if (!rw)
          return `<div class="opt kept">${esc(p.letter)}. ${esc(p.text)}<span class="len">${p.len}</span> <span class="tag">ללא שינוי</span></div>`;
        const cls = rw.problems.length ? "opt bad" : "opt new";
        return `<div class="${cls}">${esc(rw.letter)}. ${esc(rw.new_text)}<span class="len">${rw.len} (יעד ${rw.target})</span>
          <span class="was">${esc(rw.was)}</span>
          <div class="why">נותר שגוי: ${esc(rw.why_still_wrong)}</div>
          ${rw.problems.length ? `<div class="why">⚠ ${esc(rw.problems.join("; "))}</div>` : ""}</div>`;
      })
      .join("");
    return `<div class="q"><div class="stem">${esc(r.question)}</div>${parts}</div>`;
  })
  .join("\n")}
</html>`,
  "utf8",
);

const touched = results.reduce((n, r) => n + (r.rewrites?.length ?? 0), 0);
const flagged = results.reduce(
  (n, r) => n + (r.rewrites?.filter((x) => x.problems.length).length ?? 0),
  0,
);
console.log("");
console.log(`  ${results.length} questions processed, ${failed} failed`);
console.log(`  ${touched} distractors rewritten, ${flagged} flagged by validation`);
console.log(`  tokens: ${inTok} in, ${outTok} out`);
console.log("");
console.log(`  review JSON  ${jsonPath}`);
console.log(`  review page  ${htmlPath}`);

// A generate run NEVER writes. Reviewing and applying are separate commands on
// purpose — see the --from note at the top of this file.
console.log("");
console.log("  Nothing was written to the database. Next:");
console.log("    node scripts/render-angle-length-review.mjs");
console.log(`    node scripts/rebalance-angle-choice-lengths.mjs --from=${jsonPath}`);

await client.end();
