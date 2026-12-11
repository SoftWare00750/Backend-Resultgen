const router = require("express").Router();
const { pool, query } = require("../db/pool");
const asyncHandler = require("../utils/asyncHandler");
const { authenticate, requireRole } = require("../middleware/auth");
const overflow = require("../utils/dbOverflow");
const { isUuid } = require("../utils/isUuid");

/**
 * Bills
 * -----
 * Admin  : create / edit / publish / unpublish / delete bills for one or more
 *          classes. Sees every bill (drafts included) in their school.
 * Teacher: read-only. Sees PUBLISHED bills that target a class assigned to them.
 * Parent : read-only. Sees PUBLISHED bills that target the class of at least
 *          one of their wards (and is told which wards each bill applies to).
 *
 * Classes are matched by name because students.class stores the class name.
 */

router.use(authenticate);
router.use(requireRole("admin", "teacher", "parent"));

const VALID_TERMS = ["First", "Second", "Third"];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ─── helpers ────────────────────────────────────────────────────────────────

/** Validates the line items and returns them with a server-computed total. */
function cleanItems(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpError(400, "Add at least one bill item (e.g. Tuition, Uniform).");
  }
  const items = raw.map((it, i) => {
    const name = String(it?.name ?? "").trim();
    const amount = Number(it?.amount);
    if (!name) throw new HttpError(400, `Item ${i + 1} needs a name.`);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new HttpError(400, `Item "${name}" needs an amount of 0 or more.`);
    }
    return { name, amount: Math.round(amount * 100) / 100 };
  });
  const total = Math.round(items.reduce((s, it) => s + it.amount, 0) * 100) / 100;
  if (total > 9999999999.99) throw new HttpError(400, "The bill total is too large.");
  return { items, total };
}

/** Resolves classIds (this school only) to class names. */
async function resolveClassNames(schoolId, classIds) {
  if (!Array.isArray(classIds) || classIds.length === 0) {
    throw new HttpError(400, "Select at least one class for this bill.");
  }
  const unique = [...new Set(classIds.map(String))];
  if (!unique.every(isUuid)) throw new HttpError(400, "One or more selected classes are invalid.");
  const { rows } = await query(
    `SELECT id, name FROM classes
     WHERE school_id = $1 AND deleted_at IS NULL AND id = ANY($2::uuid[])`,
    [schoolId, unique]
  );
  if (rows.length !== unique.length) {
    throw new HttpError(400, "One or more selected classes no longer exist.");
  }
  return rows.map((r) => r.name);
}

function parseTerm(term) {
  if (term === undefined || term === null || term === "") return null;
  if (!VALID_TERMS.includes(term)) {
    throw new HttpError(400, `Invalid term "${term}". Must be one of: ${VALID_TERMS.join(", ")}.`);
  }
  return term;
}

function parseDueDate(value) {
  if (value === undefined || value === null || value === "") return null;
  const s = String(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) {
    throw new HttpError(400, "Due date must be a valid date (YYYY-MM-DD).");
  }
  return s;
}

/** Names of the classes assigned to this teacher. */
async function teacherClassNames(user) {
  const { rows } = await query(
    `SELECT name FROM classes
     WHERE school_id = $1 AND assigned_teacher_id = $2 AND deleted_at IS NULL`,
    [user.schoolId, user.id]
  );
  return rows.map((r) => r.name);
}

/** The parent's wards as [{ id, name, class }] (DB + Sheets overflow store). */
async function parentWards(user) {
  const { rows } = await query(
    `SELECT id, name, class FROM students
     WHERE school_id = $1 AND parent_id = $2 AND deleted_at IS NULL
     ORDER BY name`,
    [user.schoolId, user.id]
  );
  let wards = rows;
  if (overflow.isConfigured()) {
    try {
      const extra = await overflow.students.list(user.schoolId, (r) => r.parent_id === user.id);
      wards = [...rows, ...extra.map((r) => ({ id: r.id, name: r.name, class: r.class }))];
    } catch (err) {
      console.error("Google Sheets overflow read failed (bills: showing DB wards only):", err.message);
    }
  }
  return wards;
}

function serialize(row, classNames, extra = {}) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    term: row.term,
    session: row.session,
    items: Array.isArray(row.items) ? row.items : [],
    total_amount: Number(row.total_amount),
    due_date: row.due_date_str || null,
    payment_instructions: row.payment_instructions,
    published: row.published,
    published_at: row.published_at,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    classes: classNames,
    ...extra,
  };
}

async function classNamesByBill(billIds) {
  const map = new Map(billIds.map((id) => [id, []]));
  if (!billIds.length) return map;
  const { rows } = await query(
    `SELECT bill_id, class_name FROM bill_classes
     WHERE bill_id = ANY($1::uuid[]) ORDER BY class_name`,
    [billIds]
  );
  rows.forEach((r) => map.get(r.bill_id)?.push(r.class_name));
  return map;
}

/**
 * Loads the bills the caller is allowed to see, already serialized.
 * Optional: { id } for one bill, { className } to narrow to one class.
 */
async function loadVisibleBills(user, { id, className, published } = {}) {
  const params = [user.schoolId];
  const where = ["b.school_id = $1", "b.deleted_at IS NULL"];

  let viewerClasses = null; // null = admin (no class restriction)
  let wards = [];

  if (user.role === "teacher") {
    viewerClasses = await teacherClassNames(user);
  } else if (user.role === "parent") {
    wards = await parentWards(user);
    viewerClasses = [...new Set(wards.map((w) => w.class))];
  }

  if (viewerClasses !== null) {
    if (!viewerClasses.length) return [];
    // Non-admins never see drafts.
    where.push("b.published = TRUE");
    params.push(viewerClasses);
    where.push(
      `EXISTS (SELECT 1 FROM bill_classes bc
               WHERE bc.bill_id = b.id AND bc.class_name = ANY($${params.length}::text[]))`
    );
  } else if (published === true || published === false) {
    params.push(published);
    where.push(`b.published = $${params.length}`);
  }

  if (id) {
    params.push(id);
    where.push(`b.id = $${params.length}`);
  }
  if (className) {
    params.push(className);
    where.push(
      `EXISTS (SELECT 1 FROM bill_classes bc2
               WHERE bc2.bill_id = b.id AND bc2.class_name = $${params.length})`
    );
  }

  const { rows } = await query(
    // due_date is read as text: node-pg turns DATE into a local-midnight JS Date,
    // which shifts by a day when serialized to UTC in non-UTC timezones.
    `SELECT b.*, to_char(b.due_date, 'YYYY-MM-DD') AS due_date_str
     FROM bills b WHERE ${where.join(" AND ")} ORDER BY b.created_at DESC`,
    params
  );
  const classMap = await classNamesByBill(rows.map((r) => r.id));

  return rows.map((row) => {
    const all = classMap.get(row.id) || [];
    if (viewerClasses === null) return serialize(row, all);

    // Teachers/parents only see the classes that concern them.
    const mine = all.filter((c) => viewerClasses.includes(c));
    if (user.role === "parent") {
      const applies = wards
        .filter((w) => all.includes(w.class))
        .map((w) => ({ id: w.id, name: w.name, class: w.class }));
      return serialize(row, mine, { wards: applies });
    }
    return serialize(row, mine);
  });
}

async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ─── routes ─────────────────────────────────────────────────────────────────

// GET /api/bills  (?class=<name>, ?published=true|false — admin only filter)
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const published =
      req.query.published === "true" ? true : req.query.published === "false" ? false : undefined;
    const bills = await loadVisibleBills(req.user, {
      className: req.query.class || undefined,
      published,
    });
    res.json(bills);
  })
);

// GET /api/bills/:id
router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Bill not found" });
    const [bill] = await loadVisibleBills(req.user, { id: req.params.id });
    if (!bill) return res.status(404).json({ error: "Bill not found" });
    res.json(bill);
  })
);

// POST /api/bills  (admin) — creates a draft unless `published: true` is sent
router.post(
  "/",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const {
      title, description, term, session, items, dueDate,
      paymentInstructions, classIds, published,
    } = req.body;

    const cleanTitle = String(title ?? "").trim();
    if (!cleanTitle) throw new HttpError(400, "A bill title is required.");

    const { items: cleanedItems, total } = cleanItems(items);
    const classNames = await resolveClassNames(req.user.schoolId, classIds);
    const cleanTerm = parseTerm(term);
    const cleanDue = parseDueDate(dueDate);
    const publishNow = published === true;

    const id = await withTransaction(async (db) => {
      const { rows } = await db.query(
        `INSERT INTO bills
           (school_id, title, description, term, session, items, total_amount,
            due_date, payment_instructions, published, published_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [
          req.user.schoolId, cleanTitle, description?.trim() || null, cleanTerm,
          session?.trim() || null, JSON.stringify(cleanedItems), total, cleanDue,
          paymentInstructions?.trim() || null, publishNow,
          publishNow ? new Date() : null, req.user.id,
        ]
      );
      const billId = rows[0].id;
      await db.query(
        `INSERT INTO bill_classes (bill_id, class_name)
         SELECT $1, UNNEST($2::text[])`,
        [billId, classNames]
      );
      return billId;
    });

    const [bill] = await loadVisibleBills(req.user, { id });
    res.status(201).json(bill);
  })
);

// PATCH /api/bills/:id  (admin) — edit fields and/or publish / unpublish
router.patch(
  "/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Bill not found" });

    const { rows: existingRows } = await query(
      `SELECT *, to_char(due_date, 'YYYY-MM-DD') AS due_date_str
       FROM bills WHERE id = $1 AND school_id = $2 AND deleted_at IS NULL`,
      [req.params.id, req.user.schoolId]
    );
    const existing = existingRows[0];
    if (!existing) return res.status(404).json({ error: "Bill not found" });

    const body = req.body;
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k);

    const next = {
      title: existing.title,
      description: existing.description,
      term: existing.term,
      session: existing.session,
      items: existing.items,
      total: existing.total_amount,
      due: existing.due_date_str,
      payment: existing.payment_instructions,
      published: existing.published,
      publishedAt: existing.published_at,
    };

    if (has("title")) {
      const t = String(body.title ?? "").trim();
      if (!t) throw new HttpError(400, "A bill title is required.");
      next.title = t;
    }
    if (has("description")) next.description = body.description?.trim() || null;
    if (has("term")) next.term = parseTerm(body.term);
    if (has("session")) next.session = body.session?.trim() || null;
    if (has("dueDate")) next.due = parseDueDate(body.dueDate);
    if (has("paymentInstructions")) next.payment = body.paymentInstructions?.trim() || null;
    if (has("items")) {
      const cleaned = cleanItems(body.items);
      next.items = cleaned.items;
      next.total = cleaned.total;
    }
    if (has("published")) {
      if (typeof body.published !== "boolean") {
        throw new HttpError(400, "`published` must be true or false.");
      }
      next.published = body.published;
      if (body.published && !existing.published) next.publishedAt = new Date();
      if (!body.published) next.publishedAt = null;
    }

    const classNames = has("classIds")
      ? await resolveClassNames(req.user.schoolId, body.classIds)
      : null;

    await withTransaction(async (db) => {
      await db.query(
        `UPDATE bills SET
           title = $1, description = $2, term = $3, session = $4, items = $5,
           total_amount = $6, due_date = $7, payment_instructions = $8,
           published = $9, published_at = $10
         WHERE id = $11 AND school_id = $12`,
        [
          next.title, next.description, next.term, next.session,
          JSON.stringify(next.items), next.total, next.due, next.payment,
          next.published, next.publishedAt, req.params.id, req.user.schoolId,
        ]
      );
      if (classNames) {
        await db.query("DELETE FROM bill_classes WHERE bill_id = $1", [req.params.id]);
        await db.query(
          `INSERT INTO bill_classes (bill_id, class_name)
           SELECT $1, UNNEST($2::text[])`,
          [req.params.id, classNames]
        );
      }
    });

    const [bill] = await loadVisibleBills(req.user, { id: req.params.id });
    res.json(bill);
  })
);

// DELETE /api/bills/:id  (admin) — permanent delete, like the other school-level deletes
router.delete(
  "/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Bill not found" });
    const { rows } = await query(
      "DELETE FROM bills WHERE id = $1 AND school_id = $2 RETURNING id",
      [req.params.id, req.user.schoolId]
    );
    if (!rows[0]) return res.status(404).json({ error: "Bill not found" });
    res.status(204).send();
  })
);

module.exports = router;
