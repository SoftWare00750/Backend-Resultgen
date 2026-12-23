/**
 * One-off backfill: recomputes total / average / overall grade / position for every
 * stored result with the corrected rules (see summarizeResult in src/utils/grading.js).
 *
 *   node scripts/recompute-results.js --dry-run   # list what would change
 *   node scripts/recompute-results.js             # apply
 *
 * Fixes results saved with a wrong "F": CATs and Midterms graded against the wrong
 * maximum, fractional averages that fell between grade bands, and Kindergarten /
 * Pre-School checklist reports stored as 0 / F. Safe to run more than once.
 */
require("dotenv").config();
const { pool } = require("../src/db/pool");
const { summarizeResult } = require("../src/utils/grading");

(async () => {
  const dry = process.argv.includes("--dry-run");
  const { rows } = await pool.query(
    `SELECT id, class, term, session, result_type, school_id, subjects,
            total_score, average_score, overall_grade
       FROM results WHERE deleted_at IS NULL`
  );
  let changed = 0;
  const groups = new Map();
  for (const r of rows) {
    const s = summarizeResult(r.subjects, r.class, r.result_type);
    const same =
      Number(r.total_score) === s.totalScore &&
      (r.average_score === null ? s.averageScore === null : Number(r.average_score) === s.averageScore) &&
      (r.overall_grade || null) === s.overallGrade;
    if (!same) {
      changed++;
      console.log(`${r.id} [${r.class} ${r.result_type}] ${r.average_score}/${r.overall_grade} -> ${s.averageScore}/${s.overallGrade}`);
      if (!dry) {
        await pool.query(
          "UPDATE results SET total_score = $1, average_score = $2, overall_grade = $3 WHERE id = $4",
          [s.totalScore, s.averageScore, s.overallGrade, r.id]
        );
      }
    }
    groups.set([r.school_id, r.class, r.term, r.session, r.result_type].join("|"), r);
  }
  if (!dry) {
    for (const g of groups.values()) {
      await pool.query(
        `UPDATE results r SET position = ranked.pos
           FROM (SELECT id, CASE WHEN average_score IS NULL THEN NULL
                                 ELSE ROW_NUMBER() OVER (ORDER BY average_score DESC NULLS LAST, created_at ASC) END AS pos
                   FROM results
                  WHERE school_id = $1 AND class = $2 AND term = $3 AND session = $4 AND result_type = $5
                    AND deleted_at IS NULL) ranked
          WHERE r.id = ranked.id AND r.position IS DISTINCT FROM ranked.pos`,
        [g.school_id, g.class, g.term, g.session, g.result_type]
      );
    }
  }
  console.log(`${dry ? "Would update" : "Updated"} ${changed} of ${rows.length} results.`);
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
