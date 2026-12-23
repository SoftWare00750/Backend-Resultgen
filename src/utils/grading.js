const GRADING_SCALE = [
  { min: 75, max: 100, grade: "A", remark: "Excellent" },
  { min: 65, max: 74, grade: "B", remark: "Very Good" },
  { min: 55, max: 64, grade: "C", remark: "Good" },
  { min: 45, max: 54, grade: "D", remark: "Fair" },
  { min: 40, max: 44, grade: "E", remark: "Pass" },
  { min: 0, max: 39, grade: "F", remark: "Fail" },
];

// Bands are matched on `min` only (the scale runs high -> low). Matching on min
// AND max left gaps for fractional scores — e.g. 54.5 sits between D (45-54) and
// C (55-64) — which fell through to "F".
function calculateGrade(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return { grade: "F", remark: "Fail" };
  const g = GRADING_SCALE.find((band) => n >= band.min);
  return g ? { grade: g.grade, remark: g.remark } : { grade: "F", remark: "Fail" };
}

/**
 * Mirrors the frontends' getReportStyle() (web src/lib/types, mobile src/lib/types).
 * Only used here to know which marks a CAT is out of — keep in sync with them.
 */
function getReportStyle(className, resultType) {
  if (resultType === "Midterm") return "midterm";
  const c = String(className || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (/(^| )(pre|kg\d*|creche|play ?group)( |$)|preschool|kindergarten/.test(c)) return "preschool";
  if (/nurs|reception/.test(c)) return "nursery";
  if (/primary|(^| )pri( |$)|basic [1-6]/.test(c)) return "primary";
  return "standard"; // JSS / SS / College
}

/** Marks one subject is scored out of for this class level + result type (when the subject does not say). */
function maxPerSubject(className, resultType) {
  if (resultType === "Midterm") return 20; // 1st C.A. (10) + 2nd C.A. (10)
  if (resultType === "Examination") return 100;
  // CAT1 / CAT2: Nursery & Primary = one test out of 40; JSS/SS = Notes + Assignment + Test = 20.
  const style = getReportStyle(className, resultType);
  return style === "nursery" || style === "primary" ? 40 : 20;
}

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Totals / average / overall grade for a result.
 *
 *  - No scored subjects (Pre-School / Kindergarten checklist reports) -> nothing to
 *    grade, so average and grade are null instead of a bogus "0 / F".
 *  - Otherwise the average is a PERCENTAGE: each subject is scored against its own
 *    `obtainable` (Nursery rows carry one) or, failing that, the maximum for the
 *    class level + result type. Previously the raw average was graded out of 100, so a
 *    CAT of 32/40 or a Midterm of 16/20 always came out as an F.
 */
function summarizeResult(subjects, className, resultType) {
  const list = Array.isArray(subjects) ? subjects : [];

  // Exclude checklist entries and missing scores.
  // A genuine numerical score of 0 remains valid.
  const scoredSubjects = list.filter((s) => {
    if (!s || s.score === null || s.score === undefined) {
      return false;
    }

    if (typeof s.score === "string" && s.score.trim() === "") {
      return false;
    }

    if (
      typeof s.score !== "number" &&
      typeof s.score !== "string"
    ) {
      return false;
    }

    return Number.isFinite(Number(s.score));
  });

  if (scoredSubjects.length === 0) {
    return {
      totalScore: 0,
      averageScore: null,
      overallGrade: null,
    };
  }

  const fallbackMax = maxPerSubject(className, resultType);

  let total = 0;
  let pctSum = 0;

  for (const s of scoredSubjects) {
    const score = Number(s.score);

    const max =
      Number(s.obtainable) > 0
        ? Number(s.obtainable)
        : fallbackMax;

    total += score;
    pctSum += Math.min(100, (score / max) * 100);
  }

  const pct = pctSum / scoredSubjects.length;

  return {
    totalScore: round2(total),
    averageScore: round2(pct),
    overallGrade: calculateGrade(pct).grade,
  };
}
module.exports = { GRADING_SCALE, calculateGrade, getReportStyle, maxPerSubject, summarizeResult };
