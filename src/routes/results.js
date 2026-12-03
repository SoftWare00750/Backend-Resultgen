const router = require("express").Router();
const { query } = require("../db/pool");
const asyncHandler = require("../utils/asyncHandler");
const { authenticate, requireRole } = require("../middleware/auth");
const { calculateGrade } = require("../utils/grading");
const overflow = require("../utils/dbOverflow");
const { isUuid } = require("../utils/isUuid");

router.use(authenticate);

/**
 * `reportExtras` carries the report-sheet fields that have no dedicated
 * column (gender, dob, height, weight, favColor, classSize,
 * gradingScaleVariant, Pre-School checklist, Nursery rated domains). It must
 * be a plain object of reasonable size.
 * Returns { value } on success (value may be undefined = "not provided") or
 * { error } on failure.
 */
function parseReportExtras(raw) {
  if (raw === undefined) return { value: undefined };
  if (raw === null) return { value: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "reportExtras must be an object" };
  }
  if (JSON.stringify(raw).length > 200000) {
    return { error: "reportExtras is too large" };
  }
  return { value: raw };
}

/** Validates the subjects array sent when creating / editing a result. */
function validateSubjects(subjects) {
  if (!Array.isArray(subjects)) return "subjects must be a list";
  for (const s of subjects) {
    if (!s || typeof s.name !== "string" || !s.name.trim()) {
      return "Every subject needs a name";
    }
    const score = Number(s.score);
    if (!Number.isFinite(score) || score < 0 || score > 100) {
      return `Invalid score for "${s.name}" — scores must be between 0 and 100`;
    }
  }
  const names = subjects.map((s) => s.name.trim().toLowerCase());
  if (new Set(names).size !== names.length) {
    return "The same subject appears more than once";
  }
  return null;
}

async function recalcPositions(schoolId, className, term, session, resultType) {
  // One statement instead of 1 SELECT + N sequential UPDATEs (a class of 40
  // students used to cost 41 round-trips). Same ordering as before: highest
  // average first, NULL averages last; ties keep a stable order via id.
  await query(
    `UPDATE results r
        SET position = ranked.pos
       FROM (
         SELECT id, ROW_NUMBER() OVER (ORDER BY average_score DESC NULLS LAST, id) AS pos
           FROM results
          WHERE school_id = $1 AND class = $2 AND term = $3 AND session = $4
            AND result_type = $5 AND deleted_at IS NULL
       ) ranked
      WHERE r.id = ranked.id AND r.position IS DISTINCT FROM ranked.pos`,
    [schoolId, className, term, session, resultType]
  );
}

const VALID_RESULT_TYPES = ["CAT1", "CAT2", "Examination", "Midterm"];
const VALID_TERMS = ["First", "Second", "Third"];

// Report-sheet extras that have no dedicated column (gender, DOB, height,
// weight, checklists, ...). They are persisted in the `extra_data` JSONB
// column. Clients may send them flat (web) or nested under `extraData`
// (mobile) — both are accepted, and only these whitelisted keys are kept.
const EXTRA_KEYS = [
  "gender", "dob", "height", "weight", "favColor", "classSize", "sessionAverage",
  "gradingScaleVariant", "checklistDomains", "ratedDomains",
];

function pickExtras(body) {
  const nested =
    body.extraData && typeof body.extraData === "object" && !Array.isArray(body.extraData)
      ? body.extraData
      : {};
  const out = {};
  for (const k of EXTRA_KEYS) {
    const v = body[k] !== undefined ? body[k] : nested[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// Returns an error message, or null when `subjects` is acceptable.
function validateSubjects(subjects) {
  if (!Array.isArray(subjects)) return "subjects must be an array";
  const seen = new Set();
  for (const s of subjects) {
    if (!s || typeof s !== "object") return "Every subject must be an object";
    const name = typeof s.name === "string" ? s.name.trim() : "";
    if (!name) return "Every subject needs a name";
    const key = name.toLowerCase();
    if (seen.has(key)) return `Subject "${name}" appears more than once`;
    seen.add(key);
    const score = Number(s.score);
    if (!Number.isFinite(score) || score < 0 || score > 100) {
      return `Score for "${name}" must be a number between 0 and 100`;
    }
  }
  return null;
}

// GET /api/results (?studentId=, ?class=, ?term=, ?session=, ?publishedOnly=true) — scoped by role + school
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const conditions = ["school_id = $1", "deleted_at IS NULL"];
    const params = [req.user.schoolId];

    if (req.user.role === "teacher") {
      params.push(req.user.id);
      conditions.push(`created_by = $${params.length}`);
    }

    if (req.user.role === "parent") {
      conditions.push(
        `student_id IN (SELECT id FROM students WHERE parent_id = $${params.length + 1})`
      );
      params.push(req.user.id);
      conditions.push("published = TRUE");
    }

    if (req.query.studentId) {
      // A non-UUID studentId (e.g. a stale "local_<timestamp>" placeholder)
      // can never match a real row — short-circuit instead of letting it
      // hit Postgres and throw a type-cast error.
      if (!isUuid(req.query.studentId)) return res.json([]);
      params.push(req.query.studentId);
      conditions.push(`student_id = $${params.length}`);
    }
    if (req.query.class) {
      params.push(req.query.class);
      conditions.push(`class = $${params.length}`);
    }
    if (req.query.term) {
      params.push(req.query.term);
      conditions.push(`term = $${params.length}`);
    }
    if (req.query.session) {
      params.push(req.query.session);
      conditions.push(`session = $${params.length}`);
    }
    if (req.query.publishedOnly === "true") {
      conditions.push("published = TRUE");
    }

    const { rows } = await query(
      `SELECT * FROM results WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC`,
      params
    );

    // Merge in anything that got written to the Google Sheets overflow
    // store while Postgres was full, so it doesn't just disappear from
    // view. Best-effort: if Sheets is unreachable, fall back to DB-only
    // results rather than failing the whole request.
    let combined = rows;
    if (overflow.isConfigured()) {
      try {
        const overflowRows = await overflow.results.list(req.user.schoolId, (r) => {
          if (req.user.role === "teacher" && r.created_by !== req.user.id) return false;
          if (req.user.role === "parent" && !r.published) return false;
          if (req.query.studentId && r.student_id !== req.query.studentId) return false;
          if (req.query.class && r.class !== req.query.class) return false;
          if (req.query.term && r.term !== req.query.term) return false;
          if (req.query.session && r.session !== req.query.session) return false;
          if (req.query.publishedOnly === "true" && !r.published) return false;
          return true;
        });
        combined = [...overflowRows, ...rows].sort(
          (a, b) => new Date(b.created_at) - new Date(a.created_at)
        );
      } catch (err) {
        console.error("Google Sheets overflow read failed (showing DB results only):", err.message);
      }
    }

    res.json(combined);
  })
);

// POST /api/results  (teacher/admin only)
router.post(
  "/",
  requireRole("admin", "teacher"),
  asyncHandler(async (req, res) => {
    const {
      studentId, studentName, admissionNumber, class: className,
      term, session, resultType, subjects = [],
      teacherComment, principalComment, attendance, affectiveDomain,
      psychomotorSkills, house, club, age, reportExtras,
    } = req.body;

    if (!studentId || !className || !term || !session || !resultType) {
      return res.status(400).json({ error: "Missing required result fields" });
    }

    // Keep this in sync with the `result_type` Postgres enum (schema.sql) and
    // the frontend's ResultType union (src/lib/types/index.ts) / zod schema
    // (src/lib/validation.ts). Validating here turns a mismatch into a clear
    // 400 instead of a raw `invalid input value for enum result_type: "..."`
    // error bubbling up from Postgres.
    if (!VALID_RESULT_TYPES.includes(resultType)) {
      return res.status(400).json({
        error: `Invalid result type "${resultType}". Must be one of: ${VALID_RESULT_TYPES.join(", ")}.`,
      });
    }

    // `student_id` is a UUID column referencing students(id). A malformed id
    // here (e.g. a "local_<timestamp>" placeholder left over from a student
    // record that never actually made it to the database) would otherwise
    // reach Postgres and fail as a raw, confusing type-cast error. Catch it
    // early with a message that tells the teacher what to actually do.
    if (!isUuid(studentId)) {
      return res.status(400).json({
        error:
          "This student record isn't saved to the database yet, so a result can't be attached to it. " +
          "Please re-add the student from the Students page and try again.",
      });
    }

    const subjectsError = validateSubjects(subjects);
    if (subjectsError) return res.status(400).json({ error: subjectsError });
    const extras = parseReportExtras(reportExtras);
    if (extras.error) return res.status(400).json({ error: extras.error });
    const reportExtrasValue = extras.value || {};

    const totalScore = subjects.reduce((sum, s) => sum + (Number(s.score) || 0), 0);
    const averageScore = subjects.length ? totalScore / subjects.length : 0;
    const { grade } = calculateGrade(averageScore);
    const attendanceData = attendance || { opened: 0, present: 0, absent: 0 };

    let insertedId;
    try {
      const { rows } = await query(
        `INSERT INTO results
          (student_id, student_name, admission_number, class, term, session, result_type,
           subjects, total_score, average_score, overall_grade, teacher_comment, principal_comment,
           published, attendance, affective_domain, psychomotor_skills, house, club, age, created_by, school_id,
           extra_data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,FALSE,$14,$15,$16,$17,$18,$19,$20,$21,$22)
         RETURNING *`,
        [
          studentId, studentName, admissionNumber, className, term, session, resultType,
          JSON.stringify(subjects), totalScore, averageScore.toFixed(2), grade,
          teacherComment || null, principalComment || null,
          JSON.stringify(attendanceData),
          JSON.stringify(affectiveDomain || {}), JSON.stringify(psychomotorSkills || {}),
          house || null, club || null, age || null, req.user.id, req.user.schoolId,
          JSON.stringify(pickExtras(req.body)),
        ]
      );
      insertedId = rows[0].id;
    } catch (err) {
      if (!overflow.isStorageFullError(err)) throw err;
      if (!overflow.isConfigured()) {
        console.error("Postgres is full and Google Sheets overflow is not configured:", err.message);
        throw err;
      }

      console.warn(
        `⚠ Postgres is out of storage — writing result for student ${studentId} to the ` +
          "Google Sheets overflow store instead."
      );
      const fallbackRow = await overflow.results.create({
        student_id: studentId,
        student_name: studentName,
        admission_number: admissionNumber,
        class: className,
        term,
        session,
        result_type: resultType,
        subjects,
        total_score: totalScore,
        average_score: averageScore.toFixed(2),
        overall_grade: grade,
        position: null,
        teacher_comment: teacherComment || null,
        principal_comment: principalComment || null,
        published: false,
        attendance: attendanceData,
        affective_domain: affectiveDomain || {},
        psychomotor_skills: psychomotorSkills || {},
        house: house || null,
        club: club || null,
        age: age || null,
        created_by: req.user.id,
        school_id: req.user.schoolId,
        extra_data: pickExtras(req.body),
      });
      return res.status(201).json(fallbackRow);
    }

    await recalcPositions(req.user.schoolId, className, term, session, resultType);
    const { rows: finalRow } = await query("SELECT * FROM results WHERE id = $1", [insertedId]);
    res.status(201).json(finalRow[0]);
  })
);

// PATCH /api/results/:id  (teacher/admin only)
// Edits an existing result sheet. Used both for corrections (subjects/scores,
// student name, admission number, class, term, session, result type,
// comments, attendance, ratings, extras) and for publish/unpublish.
// A teacher may only edit results they created; an admin may edit any result
// in their school. Totals, average, grade and class positions are recomputed
// server-side whenever the subjects (or the class/term/session/type group)
// change, so they can never drift from the scores.
router.patch(
  "/:id",
  requireRole("admin", "teacher"),
  asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) {
      return res.status(404).json({ error: "Result not found" });
    }
    const { rows: existingRows } = await query(
      "SELECT * FROM results WHERE id = $1 AND school_id = $2 AND deleted_at IS NULL",
      [req.params.id, req.user.schoolId]
    );
    let existing = existingRows[0];

    // Not in Postgres — check whether it was written to the Sheets overflow
    // store instead (i.e. it was created while the DB was full).
    let isOverflowRow = false;
    if (!existing && overflow.isConfigured()) {
      const overflowExisting = await overflow.results.findById(req.params.id);
      if (overflowExisting && overflowExisting.school_id === req.user.schoolId) {
        existing = overflowExisting;
        isOverflowRow = true;
      }
    }
    if (!existing) return res.status(404).json({ error: "Result not found" });

    if (req.user.role === "teacher" && existing.created_by !== req.user.id) {
      return res.status(403).json({ error: "You can only edit results that you created" });
    }

    const {
      subjects, teacherComment, principalComment, published,
      attendance, affectiveDomain, psychomotorSkills, house, club, age,
      studentName, admissionNumber, class: className, term, session, resultType,
    } = req.body;

    // ── Validation ──────────────────────────────────────────────────────────
    if (subjects !== undefined) {
      const err = validateSubjects(subjects);
      if (err) return res.status(400).json({ error: err });
    }
    if (resultType !== undefined && !VALID_RESULT_TYPES.includes(resultType)) {
      return res.status(400).json({
        error: `Invalid result type "${resultType}". Must be one of: ${VALID_RESULT_TYPES.join(", ")}.`,
      });
    }
    if (term !== undefined && !VALID_TERMS.includes(term)) {
      return res.status(400).json({
        error: `Invalid term "${term}". Must be one of: ${VALID_TERMS.join(", ")}.`,
      });
    }
    const textFields = { studentName, admissionNumber, class: className, session };
    const cleanText = {};
    for (const [key, value] of Object.entries(textFields)) {
      if (value === undefined) continue;
      const trimmed = typeof value === "string" ? value.trim() : "";
      if (!trimmed) return res.status(400).json({ error: `${key} cannot be empty` });
      cleanText[key] = trimmed;
    }

    // ── Derived values ──────────────────────────────────────────────────────
    let totalScore = existing.total_score;
    let averageScore = existing.average_score;
    let overallGrade = existing.overall_grade;
    if (subjects !== undefined) {
      totalScore = subjects.reduce((sum, s) => sum + (Number(s.score) || 0), 0);
      const avg = subjects.length ? totalScore / subjects.length : 0;
      overallGrade = calculateGrade(avg).grade;
      averageScore = avg.toFixed(2);
    }

    const next = {
      class: cleanText.class ?? existing.class,
      term: term ?? existing.term,
      session: cleanText.session ?? existing.session,
      result_type: resultType ?? existing.result_type,
    };
    const groupChanged =
      next.class !== existing.class || next.term !== existing.term ||
      next.session !== existing.session || next.result_type !== existing.result_type;

    const extras = pickExtras(req.body);
    const hasExtras = Object.keys(extras).length > 0;

    // ── Sheets overflow row ─────────────────────────────────────────────────
    if (isOverflowRow) {
      const updated = await overflow.results.update(req.params.id, {
        student_name: cleanText.studentName ?? existing.student_name,
        admission_number: cleanText.admissionNumber ?? existing.admission_number,
        class: next.class,
        term: next.term,
        session: next.session,
        result_type: next.result_type,
        subjects: subjects !== undefined ? subjects : existing.subjects,
        total_score: totalScore,
        average_score: averageScore,
        overall_grade: overallGrade,
        teacher_comment: teacherComment !== undefined ? teacherComment : existing.teacher_comment,
        principal_comment: principalComment !== undefined ? principalComment : existing.principal_comment,
        published: published !== undefined ? published : existing.published,
        attendance: attendance || existing.attendance,
        affective_domain: affectiveDomain || existing.affective_domain,
        psychomotor_skills: psychomotorSkills || existing.psychomotor_skills,
        house: house !== undefined ? house : existing.house,
        club: club !== undefined ? club : existing.club,
        age: age !== undefined ? age : existing.age,
        extra_data: hasExtras ? { ...(existing.extra_data || {}), ...extras } : existing.extra_data,
      });
      return res.json(updated);
    }

    // ── Postgres row ────────────────────────────────────────────────────────
    const { rows } = await query(
      `UPDATE results SET
         student_name = COALESCE($1, student_name),
         admission_number = COALESCE($2, admission_number),
         class = COALESCE($3, class),
         term = COALESCE($4::term_type, term),
         session = COALESCE($5, session),
         result_type = COALESCE($6::result_type, result_type),
         subjects = COALESCE($7, subjects),
         total_score = $8,
         average_score = $9,
         overall_grade = $10,
         teacher_comment = COALESCE($11, teacher_comment),
         principal_comment = COALESCE($12, principal_comment),
         published = COALESCE($13, published),
         attendance = COALESCE($14, attendance),
         affective_domain = COALESCE($15, affective_domain),
         psychomotor_skills = COALESCE($16, psychomotor_skills),
         house = COALESCE($17, house),
         club = COALESCE($18, club),
         age = COALESCE($19, age),
         extra_data = COALESCE(extra_data, '{}'::jsonb) || COALESCE($20::jsonb, '{}'::jsonb)
       WHERE id = $21 AND school_id = $22
       RETURNING id`,
      [
        cleanText.studentName ?? null, cleanText.admissionNumber ?? null,
        cleanText.class ?? null, term ?? null, cleanText.session ?? null, resultType ?? null,
        subjects !== undefined ? JSON.stringify(subjects) : null,
        totalScore, averageScore, overallGrade,
        teacherComment, principalComment, published,
        attendance ? JSON.stringify(attendance) : null,
        affectiveDomain ? JSON.stringify(affectiveDomain) : null,
        psychomotorSkills ? JSON.stringify(psychomotorSkills) : null,
        house, club, age,
        hasExtras ? JSON.stringify(extras) : null,
        req.params.id, req.user.schoolId,
      ]
    );
    if (!rows[0]) return res.status(404).json({ error: "Result not found" });

    if (subjects !== undefined || groupChanged) {
      await recalcPositions(req.user.schoolId, next.class, next.term, next.session, next.result_type);
      // Moving a result out of its old class/term/session/type leaves a gap
      // in that group's ranking — close it.
      if (groupChanged) {
        await recalcPositions(
          req.user.schoolId, existing.class, existing.term, existing.session, existing.result_type
        );
      }
    }

    const { rows: refreshed } = await query("SELECT * FROM results WHERE id = $1", [req.params.id]);
    res.json(refreshed[0]);
  })
);

// DELETE /api/results/:id — real, permanent delete by the school's own admin/teacher
router.delete(
  "/:id",
  requireRole("admin", "teacher"),
  asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) {
      return res.status(404).json({ error: "Result not found" });
    }
    const { rows } = await query(
      "DELETE FROM results WHERE id = $1 AND school_id = $2 RETURNING id",
      [req.params.id, req.user.schoolId]
    );
    if (rows[0]) return res.status(204).send();

    if (overflow.isConfigured()) {
      const existing = await overflow.results.findById(req.params.id);
      if (existing && existing.school_id === req.user.schoolId) {
        await overflow.results.remove(req.params.id);
        return res.status(204).send();
      }
    }

    res.status(404).json({ error: "Result not found" });
  })
);

module.exports = router;