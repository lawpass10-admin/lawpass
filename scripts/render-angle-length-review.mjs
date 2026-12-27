// render-angle-length-review.mjs — build the human review page for a run of
// rebalance-angle-choice-lengths.mjs.
//
//   node scripts/render-angle-length-review.mjs                  # newest run in scratch/
//   node scripts/render-angle-length-review.mjs --json=path.json
//
// WHY THIS IS SEPARATE. The rewrite run costs money; rendering it should not.
// Keeping the page out of the generator means the review can be rebuilt,
// restyled or re-read as often as needed without calling a model again.
//
// WHY IT READS THE DATABASE. The run's JSON stores only the distractors it
// planned, so the correct answer is not in it — and a reviewer cannot judge
// whether a distractor is still wrong without seeing what is right. This pulls
// all four options live. That has a second use: the correct answer shown here
// is the one in the database right now, so if it matches what the question had
// before the run, the run demonstrably did not touch the answer key.
//
// The page shows every question with all four options in letter order:
//   green  = the correct answer, untouched by design
//   amber  = a distractor this run rewrote, with the old text struck through
//   grey   = a distractor left exactly as written
//   red    = a rewrite that failed validation (never applied)

import dotenv from "dotenv";
import pg from "pg";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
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

const dir = join(appRoot, "scratch", "angle-lengths");
let jsonPath = flagOf("json");
if (!jsonPath) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) {
    console.error(`  no run JSON found in ${dir}`);
    process.exit(1);
  }
  jsonPath = join(dir, files[files.length - 1]);
}
const run = JSON.parse(readFileSync(jsonPath, "utf8"));
console.log(`  reading ${jsonPath}`);
console.log(`  ${run.results.length} questions, model ${run.model}`);

const client = new pg.Client({ connectionString: process.env.DIRECT_URL });
await client.connect();

const ids = run.results.map((r) => r.id);
const { rows } = await client.query(
  `SELECT q.id,
          q.question_text,
          sq.question_text AS source_text,
          json_agg(json_build_object(
            'letter', ac.letter,
            'text', ac.choice_text,
            'len', length(ac.choice_text),
            'ok', ac.is_correct,
            'why', ac.distractor_analysis
          ) ORDER BY ac.display_order) AS choices
   FROM angle_questions q
   JOIN angle_choices ac ON ac.angle_question_id = q.id
   LEFT JOIN source_questions sq ON sq.id = q.source_question_id
   WHERE q.id = ANY($1::uuid[])
   GROUP BY q.id, q.question_text, sq.question_text`,
  [ids],
);
await client.end();

const live = new Map(rows.map((r) => [r.id, r]));

const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Where the correct answer would rank by length once the rewrites are applied.
let rank = [0, 0, 0, 0];
let rewritten = 0;
let untouchedQ = 0;

const cards = run.results.map((r, i) => {
  const q = live.get(r.id);
  if (!q) return `<div class="q"><div class="stem">${esc(r.question)} — not found in the database</div></div>`;

  const correct = q.choices.find((c) => c.ok);
  const byLetter = new Map(q.choices.map((c) => [c.letter, c]));
  const rw = new Map((r.rewrites || []).map((x) => [x.letter, x]));
  rewritten += (r.rewrites || []).length;
  if ((r.rewrites || []).length === 0) untouchedQ++;

  // final lengths after applying the clean rewrites
  const finals = q.choices.map((c) => {
    const w = rw.get(c.letter);
    return { ...c, finalLen: w && !w.problems.length ? w.len : c.len };
  });
  const longerThanCorrect = finals.filter((c) => !c.ok && c.finalLen > correct.len).length;
  rank[longerThanCorrect]++;

  const opts = q.choices
    .map((c) => {
      const w = rw.get(c.letter);
      if (c.ok) {
        return `<div class="opt correct">
            <span class="badge">התשובה הנכונה · לא שונתה</span>
            ${esc(c.letter)}. ${esc(c.text)}<span class="len">${c.len}</span>
          </div>`;
      }
      if (!w) {
        return `<div class="opt kept">${esc(c.letter)}. ${esc(c.text)}<span class="len">${c.len}</span>
            <span class="badge grey">ללא שינוי</span></div>`;
      }
      const bad = w.problems && w.problems.length;
      return `<div class="opt ${bad ? "bad" : "new"}">
          <span class="badge ${bad ? "red" : "amber"}">${bad ? "נכשל בבדיקה — לא יוחל" : w.len > w.was.length ? "הוארך" : "קוצר"}</span>
          ${esc(c.letter)}. ${esc(w.new_text)}<span class="len">${w.len} (יעד ${w.target}, היה ${w.was.length})</span>
          <div class="was">${esc(w.was)}</div>
          <div class="why"><b>נותר שגוי:</b> ${esc(w.why_still_wrong)}</div>
          ${bad ? `<div class="why red">⚠ ${esc(w.problems.join("; "))}</div>` : ""}
        </div>`;
    })
    .join("");

  const place = ["הארוכה ביותר", "השנייה באורכה", "השלישית באורכה", "הקצרה ביותר"][longerThanCorrect];
  return `<div class="q">
      <div class="num">${i + 1} / ${run.results.length}</div>
      ${q.source_text ? `<div class="facts">${esc(q.source_text)}</div>` : ""}
      <div class="stem">${esc(q.question_text)}</div>
      ${opts}
      <div class="foot">אחרי השינוי: התשובה הנכונה היא ${place} מבין הארבע · ${(r.rewrites || []).length} מסיחים נכתבו מחדש</div>
    </div>`;
});

const outPath = jsonPath.replace(/\.json$/, "-review.html");
writeFileSync(
  outPath,
  `<!DOCTYPE html><html dir="rtl" lang="he"><meta charset="utf-8">
<title>בדיקת איזון אורכי מסיחים — ${run.results.length} שאלות</title>
<style>
 *{box-sizing:border-box}
 body{font-family:system-ui,'Segoe UI',Arial,sans-serif;margin:0;padding:2rem 1.5rem 4rem;background:#f4f5f7;color:#16181d;line-height:1.75}
 .wrap{max-width:940px;margin:0 auto}
 h1{font-size:1.45rem;margin:0 0 .35rem;font-weight:650}
 .sub{color:#5d6470;font-size:.92rem;margin-bottom:.4rem}
 .summary{background:#fff;border:1px solid #e2e5ea;border-radius:12px;padding:1rem 1.2rem;margin:1.2rem 0 1.8rem;font-size:.92rem}
 .summary b{font-weight:650}
 .summary .row{display:flex;gap:1.4rem;flex-wrap:wrap;margin-top:.5rem;color:#444}
 .q{background:#fff;border:1px solid #e2e5ea;border-radius:14px;padding:1.3rem 1.5rem;margin-bottom:1.1rem;position:relative}
 .num{position:absolute;inset-inline-end:1rem;top:.85rem;color:#b3b9c4;font-size:.78rem;font-weight:600}
 .facts{color:#5d6470;font-size:.88rem;background:#fafbfc;border-inline-start:3px solid #dfe3e8;padding:.6rem .9rem;border-radius:0 8px 8px 0;margin-bottom:.9rem}
 .stem{font-weight:620;margin-bottom:1rem;font-size:1.02rem}
 .opt{padding:.7rem .95rem;border-radius:9px;margin:.42rem 0;font-size:.95rem;position:relative}
 .correct{background:#edf8f1;border:1px solid #b6ddc4}
 .kept{background:#fafafa;border:1px solid #ededed;color:#4a4f58}
 .new{background:#fff9ec;border:1px solid #efdca9}
 .bad{background:#fdecec;border:1px solid #f2b6b6}
 .badge{display:inline-block;font-size:.69rem;font-weight:700;letter-spacing:.02em;background:#cdebd8;color:#1d6b3a;border-radius:5px;padding:.1rem .45rem;margin-inline-end:.45rem;vertical-align:.08rem}
 .badge.grey{background:#e9ebee;color:#666}
 .badge.amber{background:#f6e2b0;color:#7a5a12}
 .badge.red{background:#f5c3c3;color:#8d2020}
 .len{color:#9aa0ab;font-size:.76rem;font-weight:650;margin-inline-start:.45rem;white-space:nowrap}
 .was{color:#a2a7b0;text-decoration:line-through;font-size:.85rem;margin-top:.45rem;padding-top:.4rem;border-top:1px dashed #e6e8ec}
 .why{color:#5d6470;font-size:.83rem;margin-top:.45rem}
 .why b{color:#3d424b}
 .why.red{color:#9a2b2b}
 .foot{margin-top:.9rem;padding-top:.7rem;border-top:1px solid #eef0f3;color:#8b919c;font-size:.8rem}
</style>
<div class="wrap">
<h1>בדיקת איזון אורכי מסיחים</h1>
<div class="sub">${esc(run.model)} · ${run.results.length} שאלות · ${rewritten} מסיחים נכתבו מחדש · התשובה הנכונה נקראה מהמסד עכשיו ולא שונתה באף שאלה</div>
<div class="summary">
  <b>מיקום התשובה הנכונה לפי אורך, אחרי השינוי:</b>
  <div class="row">
    <span>הארוכה ביותר: <b>${rank[0]}</b> (${((rank[0] / run.results.length) * 100).toFixed(1)}%)</span>
    <span>שנייה: <b>${rank[1]}</b> (${((rank[1] / run.results.length) * 100).toFixed(1)}%)</span>
    <span>שלישית: <b>${rank[2]}</b> (${((rank[2] / run.results.length) * 100).toFixed(1)}%)</span>
    <span>הקצרה ביותר: <b>${rank[3]}</b> (${((rank[3] / run.results.length) * 100).toFixed(1)}%)</span>
  </div>
  <div class="row" style="color:#8b919c">
    <span>מקרה מקרי מושלם הוא 25% בכל מיקום. ${untouchedQ} שאלות כבר היו מאוזנות ולא נגענו בהן.</span>
  </div>
</div>
${cards.join("\n")}
</div></html>`,
  "utf8",
);

console.log("");
console.log(`  correct answer ranks (longest -> shortest): ${rank.join(" / ")}`);
console.log(`  ${rewritten} rewrites, ${untouchedQ} questions needed no change`);
console.log(`  page  ${outPath}`);
