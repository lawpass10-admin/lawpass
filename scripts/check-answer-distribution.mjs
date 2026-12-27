#!/usr/bin/env node
// Answer-key distribution check — run before a batch of questions goes live.
//
// WHY. A multiple-choice bank is only as honest as its key. If the correct
// answer sits in the same position too often, a candidate who notices can
// score far above chance without reading a word — and worse, a candidate who
// studies properly is competing against one who guesses the pattern.
//
// Measured on 2026-12-27, which is why this script exists:
//
//   angle_choices    ב 65.6%   א 27.2%   ג 6.6%   ד 0.6%
//
// Marking the second option on every angle question scored 65.6%. The other
// three banks were close to even (mahoti 22/26/25/26, diuni 19/27/27/27,
// source 23/23/25/29), so this is one generator's habit, not a system-wide
// fault.
//
// WHAT IT CHECKS. Two things, because they fail differently:
//
//   1. GUESS RATE — the share held by the most common position. This is the
//      number that matters: it is literally what a candidate scores by
//      picking that position every time. Chance is 25%.
//
//   2. CHI-SQUARE — whether the spread as a whole is further from even than
//      sampling noise explains. A bank can have an unremarkable top position
//      and still be lopsided underneath (ד at 0.6% is a tell even when the
//      top is only 40%), and a small bank can look skewed purely by chance.
//
// EXIT CODE. 0 if every bank passes, 1 if any fails, so it can gate a
// publish step in CI. --json prints machine-readable output instead.

import dotenv from "dotenv";
import pg from "pg";

dotenv.config({ path: ".env.local" });
dotenv.config();

// A bank fails if either trips. 0.40 is deliberately loose: it is not "this
// bank is perfect", it is "a candidate cannot beat the pass mark by guessing
// one position". Tighten it once the banks are rebalanced.
const MAX_SHARE = 0.4;
// 7.815 = chi-square 0.05 with 3 degrees of freedom (4 positions - 1).
const CHI2_CRITICAL = 7.815;
// Below this a bank is too small for the chi-square to mean anything; the
// guess-rate check still applies.
const MIN_N_FOR_CHI2 = 40;

// ── Answer LENGTH ─────────────────────────────────────────────────────────
// A second way a key leaks, independent of position. Writers pad the correct
// answer because it has to be defensible — every qualifier and exception goes
// in — while a distractor only has to be wrong, so it stays short. A candidate
// who notices picks the longest option and never reads the law.
//
// Measured 2026-12-27:
//
//   angle_choices   75.3% strictly longest, 100.3 chars vs 69.3   <-- broken
//   mahoti          21.5%,  85.7 vs 88.6  (correct is SHORTER)
//   diuni           23.5%,  87.6 vs 88.1
//   source_choices  22.3%,  90.5 vs 90.4
//
// Chance is 25%: with four options one of them is longest. The three
// human-authored banks sit at chance; the generated one does not.
//
// Two thresholds because they catch different faults. The rate catches "the
// longest is usually right". The ratio catches a bank where the correct answer
// runs consistently longer without always topping the list — the same tell,
// one step subtler.
const MAX_LONGEST_RATE = 0.35;
const MAX_LENGTH_RATIO = 1.15;

const BANKS = [
  {
    name: "mahoti_real_questions (דין מהותי)",
    sql: `SELECT correct_answer AS k, count(*)::int n
            FROM mahoti_real_questions GROUP BY 1 ORDER BY 1`,
    lenSql: `
      WITH o AS (
        SELECT real_question_id qid, correct_answer ca,
               (e->>'letter') letter, length(e->>'text') len
        FROM mahoti_real_questions, jsonb_array_elements(options) e
      ), agg AS (
        SELECT qid,
               max(len) maxlen,
               max(len) FILTER (WHERE letter = ca) clen,
               count(*) FILTER (
                 WHERE len = (SELECT max(len) FROM o o2 WHERE o2.qid = o.qid)
               ) nmax,
               avg(len) FILTER (WHERE letter <> ca) wavg
        FROM o GROUP BY qid
      )
      SELECT count(*)::int total,
             count(*) FILTER (WHERE clen = maxlen AND nmax = 1)::int strict_longest,
             round(avg(clen)::numeric, 1)::float8 correct_avg,
             round(avg(wavg)::numeric, 1)::float8 wrong_avg
      FROM agg`,
  },
  {
    name: "diuni_real_questions (דין דיוני)",
    sql: `SELECT correct_answer AS k, count(*)::int n
            FROM diuni_real_questions GROUP BY 1 ORDER BY 1`,
    lenSql: `
      WITH o AS (
        SELECT real_question_id qid, correct_answer ca,
               (e->>'letter') letter, length(e->>'text') len
        FROM diuni_real_questions, jsonb_array_elements(options) e
      ), agg AS (
        SELECT qid,
               max(len) maxlen,
               max(len) FILTER (WHERE letter = ca) clen,
               count(*) FILTER (
                 WHERE len = (SELECT max(len) FROM o o2 WHERE o2.qid = o.qid)
               ) nmax,
               avg(len) FILTER (WHERE letter <> ca) wavg
        FROM o GROUP BY qid
      )
      SELECT count(*)::int total,
             count(*) FILTER (WHERE clen = maxlen AND nmax = 1)::int strict_longest,
             round(avg(clen)::numeric, 1)::float8 correct_avg,
             round(avg(wavg)::numeric, 1)::float8 wrong_avg
      FROM agg`,
  },
  {
    name: "source_choices",
    sql: `SELECT letter AS k, count(*)::int n
            FROM source_choices WHERE is_correct GROUP BY 1 ORDER BY 1`,
    lenSql: `
      WITH o AS (SELECT source_question_id qid, is_correct, length(choice_text) len FROM source_choices), agg AS (
        SELECT qid,
               max(len) maxlen,
               max(len) FILTER (WHERE is_correct) clen,
               count(*) FILTER (
                 WHERE len = (SELECT max(len) FROM o o2 WHERE o2.qid = o.qid)
               ) nmax,
               avg(len) FILTER (WHERE NOT is_correct) wavg
        FROM o GROUP BY qid
      )
      SELECT count(*)::int total,
             count(*) FILTER (WHERE clen = maxlen AND nmax = 1)::int strict_longest,
             round(avg(clen)::numeric, 1)::float8 correct_avg,
             round(avg(wavg)::numeric, 1)::float8 wrong_avg
      FROM agg`,
  },
  {
    name: "angle_choices",
    sql: `SELECT letter AS k, count(*)::int n
            FROM angle_choices WHERE is_correct GROUP BY 1 ORDER BY 1`,
    lenSql: `
      WITH o AS (SELECT angle_question_id qid, is_correct, length(choice_text) len FROM angle_choices), agg AS (
        SELECT qid,
               max(len) maxlen,
               max(len) FILTER (WHERE is_correct) clen,
               count(*) FILTER (
                 WHERE len = (SELECT max(len) FROM o o2 WHERE o2.qid = o.qid)
               ) nmax,
               avg(len) FILTER (WHERE NOT is_correct) wavg
        FROM o GROUP BY qid
      )
      SELECT count(*)::int total,
             count(*) FILTER (WHERE clen = maxlen AND nmax = 1)::int strict_longest,
             round(avg(clen)::numeric, 1)::float8 correct_avg,
             round(avg(wavg)::numeric, 1)::float8 wrong_avg
      FROM agg`,
  },
];

function assess(rows) {
  const total = rows.reduce((a, r) => a + Number(r.n), 0);
  if (total === 0) return { total: 0, skipped: true };

  const expected = total / rows.length;
  const chi2 = rows.reduce((a, r) => {
    const d = Number(r.n) - expected;
    return a + (d * d) / expected;
  }, 0);

  const top = rows.reduce((a, r) => (Number(r.n) > Number(a.n) ? r : a));
  const topShare = Number(top.n) / total;

  const chi2Applies = total >= MIN_N_FOR_CHI2;
  const failShare = topShare > MAX_SHARE;
  const failChi2 = chi2Applies && chi2 > CHI2_CRITICAL;

  return {
    total,
    rows,
    chi2,
    chi2Applies,
    topKey: top.k,
    topShare,
    failShare,
    failChi2,
    ok: !failShare && !failChi2,
  };
}

async function main() {
  const json = process.argv.includes("--json");
  const url = process.env.DIRECT_URL || process.env.DATABASE_URL;
  if (!url) {
    console.error("No DIRECT_URL or DATABASE_URL — run from the app/ folder.");
    process.exit(2);
  }

  const client = new pg.Client({ connectionString: url });
  await client.connect();

  const results = [];
  let failed = false;

  for (const bank of BANKS) {
    let rows;
    try {
      rows = (await client.query(bank.sql)).rows;
    } catch (err) {
      results.push({ name: bank.name, error: err.message.split("\n")[0] });
      failed = true;
      continue;
    }
    const a = assess(rows);

    let len = null;
    if (bank.lenSql) {
      try {
        const lr = (await client.query(bank.lenSql)).rows[0];
        const total = Number(lr.total);
        const rate = total ? Number(lr.strict_longest) / total : 0;
        const ratio = Number(lr.wrong_avg)
          ? Number(lr.correct_avg) / Number(lr.wrong_avg)
          : 1;
        len = {
          total,
          strictLongest: Number(lr.strict_longest),
          rate,
          correctAvg: Number(lr.correct_avg),
          wrongAvg: Number(lr.wrong_avg),
          ratio,
          failRate: rate > MAX_LONGEST_RATE,
          failRatio: ratio > MAX_LENGTH_RATIO,
        };
        len.ok = !len.failRate && !len.failRatio;
      } catch (err) {
        len = { error: err.message.split("\n")[0] };
      }
    }

    results.push({ name: bank.name, ...a, len });
    if (a.ok === false) failed = true;
    if (len && len.ok === false) failed = true;
  }

  await client.end();

  if (json) {
    console.log(JSON.stringify({ ok: !failed, banks: results }, null, 2));
    process.exit(failed ? 1 : 0);
  }

  for (const r of results) {
    if (r.error) {
      console.log(`\n${r.name}\n  ERROR: ${r.error}`);
      continue;
    }
    if (r.skipped) {
      console.log(`\n${r.name}\n  no rows — nothing to check`);
      continue;
    }
    console.log(`\n${r.name}   (n=${r.total})`);
    for (const row of r.rows) {
      const pct = (Number(row.n) / r.total) * 100;
      console.log(
        `  ${String(row.k).padEnd(4)}${String(row.n).padStart(6)}  ` +
          `${pct.toFixed(1).padStart(5)}%  ${"#".repeat(Math.round(pct / 2))}`
      );
    }
    const guess = (r.topShare * 100).toFixed(1);
    console.log(
      `  guess rate: ${guess}% by always picking ${r.topKey} ` +
        `(chance is ${(100 / r.rows.length).toFixed(0)}%)`
    );
    console.log(
      `  chi-square: ${r.chi2.toFixed(1)} ` +
        (r.chi2Applies
          ? `(critical ${CHI2_CRITICAL})`
          : `(n < ${MIN_N_FOR_CHI2}, not applied)`)
    );
    const why = [
      r.failShare ? `guess rate ${guess}% > ${MAX_SHARE * 100}%` : null,
      r.failChi2 ? `distribution is not even` : null,
    ].filter(Boolean);
    console.log(
      r.ok ? "  position: PASS" : `  position: FAIL — ${why.join("; ")}`
    );

    if (r.len && !r.len.error && r.len.total) {
      const L = r.len;
      console.log(
        `  length:   correct is the longest option in ` +
          `${(L.rate * 100).toFixed(1)}% of questions (chance 25%); ` +
          `${L.correctAvg} chars vs ${L.wrongAvg} ` +
          `(${L.ratio.toFixed(2)}x)`
      );
      const lwhy = [
        L.failRate
          ? `longest ${(L.rate * 100).toFixed(1)}% > ${MAX_LONGEST_RATE * 100}%`
          : null,
        L.failRatio
          ? `correct runs ${L.ratio.toFixed(2)}x longer than distractors`
          : null,
      ].filter(Boolean);
      console.log(
        L.ok ? "  length:   PASS" : `  length:   FAIL — ${lwhy.join("; ")}`
      );
    } else if (r.len && r.len.error) {
      console.log(`  length:   ERROR: ${r.len.error}`);
    }
  }

  console.log(
    failed
      ? "\nFAILED — at least one bank is predictable. Do not publish as is.\n"
      : "\nAll banks pass.\n"
  );
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error("check failed:", err.message);
  process.exit(2);
});
