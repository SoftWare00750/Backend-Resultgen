const { calculateGrade } = require("./grading");

/**
 * Mirrors the frontends' getReportStyle() (web src/lib/types + mobile
 * src/lib/types). Keep the three in sync.
 */
function getReportStyle(className, resultType) {
  if (resultType === "Midterm") return "midterm";
  const c = String(className || "").toLowerCase();
  if (c.includes("pre") || c.includes("kg") || c.includes("kindergarten")) return "preschool";
  if (c.includes("nursery")) return "nursery";
  if (c.includes("primary") || c.includes("pri ")) return "primary";
  return "standard"; // JSS / SS / College
}

/** Marks a single subject is scored out of, for this result type + class level. */
function maxPerSubject(className, resultType) {
  if (resultType === "Midterm") return 20; // 1st C.A. (10) + 2nd C.A. (10)
  if (resultType === "Examination") return 100;
  // CAT1 / CAT2: Nursery & Primary use one test out of 40; JSS/SS use Notes+Assignment+Test = 20.
  const style = getReportStyle(className, resultType);
  return style === "nursery" || style === "primary" ? 40 : 20;
}

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Totals/average/grade for a result.
 *
 *  - No scored subjects (Pre-School / Kindergarten checklist reports) -> there is
 *    nothing to grade, so average and grade are null instead of a bogus "0 / F".
 *  - Otherwise the average is a PERCENTAGE of the marks obtainable, so a CAT out
 *    of 20/40 or a Midterm out of 20 is graded on the same A-F scale as an
 *    exam out of 100 (previously the raw average was graded, so 32/40 was an F).
 */
function summarizeResult(subjects, className, resultType) {
  const list = Array.isArray(subjects) ? subjects : [];
  if (list.length === 0) return { totalScore: 0, averageScore: null, overallGrade: null };
  const totalScore = list.reduce((sum, s) => sum + (Number(s && s.score) || 0), 0);
  const obtainable = list.length * maxPerSubject(className, resultType);
  const pct = obtainable ? (totalScore / obtainable) * 100 : 0;
  return {
    totalScore: round2(totalScore),
    averageScore: round2(pct),
    overallGrade: calculateGrade(pct).grade,
  };
}

// Report-sheet extras that have no dedicated column (gender, dob, height, weight,
// class size, Pre-School checklist, grading-scale variant, ...). Stored together
// in results.extra_data (JSONB).
const EXTRA_KEYS = [
  "gender", "dob", "height", "weight", "favColor", "classSize", "sessionAverage",
  "gradingScaleVariant", "checklistDomains",
];

/** Collects extras from `body.extraData` and/or top-level fields. Only defined keys are returned. */
function pickExtras(body) {
  const out = {};
  const nested = body && typeof body.extraData === "object" && body.extraData ? body.extraData : {};
  for (const k of EXTRA_KEYS) {
    const v = body && body[k] !== undefined ? body[k] : nested[k];
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

module.exports = { getReportStyle, maxPerSubject, summarizeResult, pickExtras, EXTRA_KEYS };
