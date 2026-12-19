const GRADING_SCALE = [
  { min: 75, max: 100, grade: "A", remark: "Excellent" },
  { min: 65, max: 74, grade: "B", remark: "Very Good" },
  { min: 55, max: 64, grade: "C", remark: "Good" },
  { min: 45, max: 54, grade: "D", remark: "Fair" },
  { min: 40, max: 44, grade: "E", remark: "Pass" },
  { min: 0, max: 39, grade: "F", remark: "Fail" },
];

function calculateGrade(score) {
  const g = GRADING_SCALE.find((g) => score >= g.min && score <= g.max);
  return g ? { grade: g.grade, remark: g.remark } : { grade: "F", remark: "Fail" };
}

/**
 * Overall average for a result.
 *
 * Normally this is the plain mean of the subject scores (every subject is out
 * of the same maximum). Nursery sheets can mix bases — a CAT-only entry is out
 * of 40 while a term entry with an exam is out of 100 — so each subject may
 * carry an `obtainable` field. When every subject has one, the average is the
 * mean of each subject's PERCENTAGE, which keeps the overall grade honest.
 */
function computeAverage(subjects) {
  if (!Array.isArray(subjects) || !subjects.length) return 0;
  const withBase = subjects.every((s) => Number(s && s.obtainable) > 0);
  if (withBase) {
    const sum = subjects.reduce((a, s) => a + ((Number(s.score) || 0) / Number(s.obtainable)) * 100, 0);
    return Math.min(100, sum / subjects.length);
  }
  const total = subjects.reduce((a, s) => a + (Number(s && s.score) || 0), 0);
  return total / subjects.length;
}

module.exports = { GRADING_SCALE, calculateGrade, computeAverage };
