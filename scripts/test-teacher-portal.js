/**
 * End-to-end test of the teacher-portal features against the real Express app + Postgres:
 *   - teachers listing parents registered under their own school (GET /users/parents)
 *   - student photos (any image type), parent linking/unlinking, blank-DOB edits
 *   - result creation with report extras, editing, recalculation and ranking, permissions
 *
 * !! It INSERTS test schools/users/students/results. Run it against a THROWAWAY database only.
 *
 *   1. Start the API against a scratch DB:   DATABASE_URL=postgres://… PORT=4100 npm start
 *   2. In another shell:                     DATABASE_URL=postgres://… API_BASE=http://localhost:4100/api \
 *                                            node scripts/test-teacher-portal.js
 */
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");

const BASE = process.env.API_BASE || "http://localhost:4000/api";
if (!process.env.DATABASE_URL) { console.error("Set DATABASE_URL to a throwaway test database."); process.exit(2); }
if (!/(test|scratch|tmp|local)/i.test(process.env.DATABASE_URL) && process.env.ALLOW_NON_TEST_DB !== "1") {
  console.error("Refusing to run: DATABASE_URL does not look like a test database (set ALLOW_NON_TEST_DB=1 to override).");
  process.exit(2);
}
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let pass = 0, fail = 0;
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log("  PASS", name); }
  else { fail++; console.log("  FAIL", name, extra !== undefined ? JSON.stringify(extra) : ""); }
};
async function call(method, p, token, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* */ }
  return { status: res.status, body: json };
}

async function mkUser(name, email, role, schoolId, phone) {
  const hash = await bcrypt.hash("Passw0rd!", 4);
  const { rows } = await pool.query(
    "INSERT INTO users (name,email,password_hash,role,phone,school_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
    [name, email, hash, role, phone || null, schoolId]);
  return rows[0].id;
}
const login = async (email) => (await call("POST", "/auth/login", null, { email, password: "Passw0rd!" })).body.token;

// tiny but valid 1x1 images in several formats (content isn't decoded server side)
const IMG = {
  jpeg: "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  png: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  heic: "data:image/heic;base64,AAAAGGZ0eXBoZWljAAAAAG1pZjFoZWljAAAA",
  tiff: "data:image/tiff;base64,SUkqAAgAAAAAAA==",
  svg: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=",
  avif: "data:image/avif;base64,AAAAIGZ0eXBhdmlm",
};

(async () => {
  const stamp = Date.now();
  const { rows: sA } = await pool.query("INSERT INTO schools (name) VALUES ('School A') RETURNING id");
  const { rows: sB } = await pool.query("INSERT INTO schools (name) VALUES ('School B') RETURNING id");
  const A = sA[0].id, B = sB[0].id;
  const adminA = await mkUser("Admin A", `admina${stamp}@t.io`, "admin", A);
  const teacher1 = await mkUser("Teacher One", `t1${stamp}@t.io`, "teacher", A);
  const teacher2 = await mkUser("Teacher Two", `t2${stamp}@t.io`, "teacher", A);
  const parentA1 = await mkUser("Alice Parent", `pa1${stamp}@t.io`, "parent", A, "0800111");
  const parentA2 = await mkUser("Bob Guardian", `pa2${stamp}@t.io`, "parent", A, "0800222");
  const parentB = await mkUser("Carl OtherSchool", `pb${stamp}@t.io`, "parent", B);
  const tokA = await login(`admina${stamp}@t.io`);
  const tok1 = await login(`t1${stamp}@t.io`);
  const tok2 = await login(`t2${stamp}@t.io`);
  const tokP = await login(`pa1${stamp}@t.io`);

  console.log("\n[1] Parent/Guardian list for teachers (same admin/school only)");
  let r = await call("GET", "/users", tok1);
  ok(r.status === 403, "teacher still cannot call admin-only GET /users (was the root cause)", r.status);
  r = await call("GET", "/users/parents", tok1);
  ok(r.status === 200 && Array.isArray(r.body), "teacher can call GET /users/parents", r.status);
  const ids = (r.body || []).map((u) => u.id);
  ok(ids.includes(parentA1) && ids.includes(parentA2), "lists both parents registered to the same school");
  ok(!ids.includes(parentB), "does NOT list a parent from another school");
  ok(!ids.includes(teacher1) && !ids.includes(adminA), "does not list teachers/admins");
  ok(!(r.body || []).some((u) => "password_hash" in u), "no password hash leaked");
  r = await call("GET", "/users/parents", tokA);
  ok(r.status === 200 && r.body.length === 2, "admin can list them too", r.body && r.body.length);
  r = await call("GET", "/users/parents", tokP);
  ok(r.status === 403, "a parent cannot list other parents", r.status);

  console.log("\n[2] Student creation: parent link + photos of every image type");
  const base = { name: "Stu One", class: "Primary 1", gender: "Male" };
  r = await call("POST", "/students", tok1, { ...base, admissionNumber: "A1", parentId: parentA1, photoUrl: IMG.jpeg });
  ok(r.status === 201 && r.body.parent_id === parentA1, "create with same-school parent", r.body);
  const stu1 = r.body.id;
  ok(r.body.photo_url === IMG.jpeg, "photo stored");
  for (const [fmt, url] of Object.entries(IMG)) {
    r = await call("POST", "/students", tok1, { ...base, name: "Img " + fmt, admissionNumber: "IMG-" + fmt, photoUrl: url });
    ok(r.status === 201 && r.body.photo_url === url, `photo accepted: image/${fmt}`, r.body);
  }
  r = await call("POST", "/students", tok1, { ...base, admissionNumber: "BAD1", photoUrl: "data:application/pdf;base64,AAAA" });
  ok(r.status === 400, "non-image data URL rejected", r.body);
  r = await call("POST", "/students", tok1, { ...base, admissionNumber: "BAD2", photoUrl: "not an image" });
  ok(r.status === 400, "garbage photo rejected", r.body);
  r = await call("POST", "/students", tok1, { ...base, admissionNumber: "BAD3", photoUrl: "data:image/jpeg;base64," + "A".repeat(1_100_000) });
  ok(r.status === 400, "oversized photo rejected with 400 (not a 500)", r.status);
  r = await call("POST", "/students", tok1, { ...base, admissionNumber: "BADP", parentId: parentB });
  ok(r.status === 400 && /not registered under your school/i.test(r.body.error), "cannot link a parent from another school", r.body);
  r = await call("POST", "/students", tok1, { ...base, admissionNumber: "BADP2", parentId: teacher2 });
  ok(r.status === 400, "cannot link a non-parent account", r.body);
  r = await call("POST", "/students", tok1, { ...base, admissionNumber: "BADP3", parentId: "local_123" });
  ok(r.status === 400, "malformed parent id -> clean 400", r.body);
  r = await call("POST", "/students", tok1, { ...base, admissionNumber: "NOPARENT" });
  ok(r.status === 201 && r.body.parent_id === null, "student can be created before a parent has registered");
  const stuNoParent = r.body.id;

  console.log("\n[3] Student edit: change/unlink parent, replace/remove photo");
  r = await call("PATCH", `/students/${stu1}`, tok1, { name: "Stu One Renamed", parentId: parentA2 });
  ok(r.status === 200 && r.body.parent_id === parentA2 && r.body.name === "Stu One Renamed", "teacher can re-link parent on edit", r.body);
  ok(r.body.photo_url === IMG.jpeg, "photo untouched when photoUrl omitted");
  r = await call("PATCH", `/students/${stu1}`, tok1, { photoUrl: IMG.png });
  ok(r.status === 200 && r.body.photo_url === IMG.png && r.body.parent_id === parentA2, "photo replaced, parent kept when parentId omitted", r.body);
  r = await call("PATCH", `/students/${stu1}`, tok1, { photoUrl: "" });
  ok(r.status === 200 && r.body.photo_url === null, "photo can be removed with empty string", r.body);
  r = await call("PATCH", `/students/${stu1}`, tok1, { parentId: null });
  ok(r.status === 200 && r.body.parent_id === null, "parent can be unlinked", r.body);
  r = await call("PATCH", `/students/${stu1}`, tok1, { parentId: parentB });
  ok(r.status === 400, "edit cannot link cross-school parent", r.body);
  r = await call("PATCH", `/students/${stuNoParent}`, tok1, { parentId: parentA1 });
  ok(r.status === 200 && r.body.parent_id === parentA1, "link a parent later, once they have registered");
  r = await call("PATCH", `/students/${stuNoParent}`, tokP, { parentId: parentA2, address: "12 Lane" });
  ok(r.status === 200 && r.body.parent_id === parentA1 && r.body.address === "12 Lane", "a parent cannot re-assign a student (parentId ignored)", r.body);

  console.log("\n[3b] Date of birth on edit (regression: blank DOB used to 500)");
  r = await call("PATCH", `/students/${stuNoParent}`, tok1, { name: "No Parent Renamed", dateOfBirth: "", photoUrl: IMG.png, parentId: parentA1 });
  ok(r.status === 200 && r.body.date_of_birth === null, "editing a student with a blank DOB succeeds (was a 500)", [r.status, r.body]);
  r = await call("PATCH", `/students/${stuNoParent}`, tok1, { dateOfBirth: "2016-05-17" });
  ok(r.status === 200 && String(r.body.date_of_birth).startsWith("2016-05-17"), "a valid DOB is saved", r.body);
  r = await call("PATCH", `/students/${stuNoParent}`, tok1, { address: "x" });
  ok(r.status === 200 && String(r.body.date_of_birth).startsWith("2016-05-17"), "DOB kept when not sent");
  r = await call("PATCH", `/students/${stuNoParent}`, tok1, { dateOfBirth: "" });
  ok(r.status === 200 && r.body.date_of_birth === null, "a blank DOB clears it", r.body);
  r = await call("PATCH", `/students/${stuNoParent}`, tok1, { dateOfBirth: "not-a-date" });
  ok(r.status === 400, "garbage DOB -> clean 400 (not a 500)", [r.status, r.body]);
  r = await call("POST", "/students", tok1, { ...base, admissionNumber: "BADDOB", dateOfBirth: "31/02/abc" });
  ok(r.status === 400, "create with garbage DOB -> 400", r.status);

  console.log("\n[4] Results: create (with report extras), then edit");
  const { rows: stuB } = await pool.query(
    "INSERT INTO students (name,admission_number,class,school_id) VALUES ('Stu Two','A2','Primary 1',$1) RETURNING id", [A]);
  const stu2 = stuB[0].id;
  const extras = { gender: "Male", dob: "2015-04-02", height: "120 cm", weight: "24 kg", favColor: "Blue",
    classSize: "12", gradingScaleVariant: "genius", checklistDomains: [{ title: "Language", items: [{ label: "Speaks", mark: "E" }] }] };
  const mkResult = (studentId, name, adm, score) => ({
    studentId, studentName: name, admissionNumber: adm, class: "Primary 1", term: "First", session: "2025/2026",
    resultType: "Examination",
    subjects: [{ name: "Maths", score, cat1Total: 20, examScore: score - 20 }, { name: "English", score: 50, cat1Total: 10, examScore: 40 }],
    teacherComment: "Good", attendance: { opened: 100, present: 90, absent: 10 }, reportExtras: extras,
  });
  r = await call("POST", "/results", tok1, mkResult(stu1, "Stu One", "A1", 70));
  ok(r.status === 201 && require("util").isDeepStrictEqual(r.body.report_extras, extras), "create persists report extras (were dropped before)", r.body && r.body.report_extras);
  const res1 = r.body.id;
  r = await call("POST", "/results", tok1, mkResult(stu2, "Stu Two", "A2", 60));
  const res2 = r.body.id;
  r = await call("GET", "/results", tok1);
  const g1 = r.body.find((x) => x.id === res1), g2 = r.body.find((x) => x.id === res2);
  ok(g1.position === 1 && g2.position === 2, "initial positions 1 / 2", [g1.position, g2.position]);

  r = await call("PATCH", `/results/${res2}`, tok1, {
    subjects: [{ name: "Maths", score: 95 }, { name: "English", score: 90 }, { name: "Biology", score: 85 }],
    teacherComment: "Corrected", reportExtras: { ...extras, height: "122 cm" } });
  ok(r.status === 200, "teacher edits own result (fix scores + ADD a subject)", r.body);
  ok(r.body.subjects.length === 3 && Number(r.body.total_score) === 270, "subject added, total recalculated", [r.body.subjects.length, r.body.total_score]);
  ok(Number(r.body.average_score) === 90 && r.body.overall_grade === "A", "average + grade recalculated", [r.body.average_score, r.body.overall_grade]);
  ok(r.body.teacher_comment === "Corrected" && r.body.report_extras.height === "122 cm", "comment + extras updated");
  ok(r.body.position === 1, "position recalculated after edit (now 1st)", r.body.position);
  r = await call("GET", "/results", tok1);
  ok(r.body.find((x) => x.id === res1).position === 2, "the other student's position shifts to 2nd");

  r = await call("PATCH", `/results/${res2}`, tok1, { attendance: { opened: 120, present: 118, absent: 2 } });
  ok(r.status === 200 && r.body.attendance.present === 118 && r.body.subjects.length === 3, "partial edit (attendance only) leaves subjects intact");
  r = await call("PATCH", `/results/${res2}`, tok1, { teacherComment: "" });
  ok(r.status === 200 && r.body.teacher_comment === "", "a comment can be cleared");
  r = await call("PATCH", `/results/${res2}`, tok1, { subjects: [{ name: "Maths", score: 150 }] });
  ok(r.status === 400, "score above 100 rejected", r.body);
  r = await call("PATCH", `/results/${res2}`, tok1, { subjects: [{ name: "Maths", score: 5 }, { name: "maths", score: 6 }] });
  ok(r.status === 400, "duplicate subject rejected", r.body);
  r = await call("PATCH", `/results/${res2}`, tok1, { subjects: "oops" });
  ok(r.status === 400, "non-list subjects rejected", r.body);
  r = await call("PATCH", `/results/${res2}`, tok1, { reportExtras: [1, 2] });
  ok(r.status === 400, "bad reportExtras rejected", r.body);
  r = await call("PATCH", `/results/${res2}`, tok2, { teacherComment: "hijack" });
  ok(r.status === 403, "another teacher cannot edit it", r.status);
  r = await call("PATCH", `/results/${res2}`, tokA, { principalComment: "Seen by principal" });
  ok(r.status === 200 && r.body.principal_comment === "Seen by principal", "admin can edit any result in the school");
  r = await call("PATCH", `/results/${res2}`, tok1, { published: true });
  ok(r.status === 200 && r.body.published === true, "publish toggle still works");
  r = await call("PATCH", `/results/${res2}`, tok1, { subjects: [{ name: "Maths", score: 80 }] });
  ok(r.status === 200 && r.body.published === true, "editing a published result keeps it published");
  r = await call("POST", "/results", tok1, { ...mkResult(stu1, "x", "A1", 70), subjects: [{ name: "", score: 5 }] });
  ok(r.status === 400, "create also rejects a nameless subject", r.body);

  console.log(`\n${pass} passed, ${fail} failed`);
  await pool.end();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("TEST CRASH", e); process.exit(2); });
