require("dotenv").config();
const express = require("express");
const cors = require("cors");
const compression = require("compression");
const { runMigrations } = require("./db/migrate");
const { seedCentralAdmins } = require("./db/seed");
const { startKeepAlive } = require("./utils/keepAlive");

const authRoutes = require("./routes/auth");
const userRoutes = require("./routes/users");
const authCodeRoutes = require("./routes/authCodes");
const classRoutes = require("./routes/classes");
const studentRoutes = require("./routes/students");
const resultRoutes = require("./routes/results");
const sessionRoutes = require("./routes/sessions");
const schoolRoutes = require("./routes/school");
const adminSignupRoutes = require("./routes/adminSignup");
const passwordResetRoutes = require("./routes/passwordReset");
const paymentRoutes = require("./routes/payments");
const centralAdminRoutes = require("./routes/centralAdmin");

const app = express();

// Render sits behind a proxy; trusting it gives correct req.ip / protocol.
app.set("trust proxy", 1);
app.disable("x-powered-by");

// gzip/deflate JSON responses (results/students lists compress ~5-10x),
// which is the biggest win on slow mobile connections.
app.use(compression({ threshold: 1024 }));

// Allow multiple origins: the env var + common Vercel preview patterns
const allowedOrigins = new Set(
  (process.env.CLIENT_ORIGIN || "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean)
);

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (curl, Postman, server-to-server)
      if (!origin) return callback(null, true);
      const normalised = origin.replace(/\/$/, "");
      if (
        allowedOrigins.has(normalised) ||
        // Allow any *.vercel.app subdomain for preview deployments
        /^https:\/\/[a-z0-9-]+(\.vercel\.app)$/.test(normalised)
      ) {
        return callback(null, true);
      }
      console.warn(`CORS blocked: ${origin}`);
      return callback(new Error(`CORS policy: origin ${origin} not allowed`));
    },
    credentials: true,
  })
);

// `verify` stashes the raw request bytes on req.rawBody so the Paystack
// webhook handler can compute an HMAC signature over the exact payload sent
// (JSON.stringify(req.body) is not guaranteed to match byte-for-byte).
app.use(
  express.json({
    limit: "10mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  })
);

// Boot-state: the HTTP server starts listening immediately and flips this
// once migrations finish (see start() below).
let isReady = false;
let markReady;
const readyPromise = new Promise((resolve) => (markReady = resolve));

// Root route — confirms the API is live
app.get("/", (req, res) => {
  res.json({
    status: "ok",
    message: "RGS API is running",
    version: "1.0.0",
    endpoints:
      "/health, /api/auth, /api/users, /api/classes, /api/students, /api/results, /api/sessions, /api/school, /api/admin-signup, /api/password-reset, /api/payments, /api/central",
  });
});

// Cheap liveness probe — answers immediately, even while migrations are
// still running, so Render / pingers never see a timeout during boot.
app.get("/health", (req, res) =>
  res.json({ status: "ok", ready: isReady, uptime: Math.round(process.uptime()), time: new Date().toISOString() })
);

// Everything below needs the database schema. Requests that arrive while
// migrations are still running wait (up to 60s) instead of failing.
app.use(async (req, res, next) => {
  if (isReady) return next();
  try {
    await Promise.race([
      readyPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 60000)),
    ]);
    return next();
  } catch {
    return res.status(503).set("Retry-After", "5").json({ error: "Server is starting up, please retry shortly" });
  }
});

app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/auth-codes", authCodeRoutes);
app.use("/api/classes", classRoutes);
app.use("/api/students", studentRoutes);
app.use("/api/results", resultRoutes);
app.use("/api/sessions", sessionRoutes);
app.use("/api/school", schoolRoutes);
app.use("/api/admin-signup", adminSignupRoutes);
app.use("/api/password-reset", passwordResetRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/central", centralAdminRoutes);

// 404 handler
app.use((req, res) => res.status(404).json({ error: "Not found" }));

// Centralised error handler
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || "Internal server error" });
});

const PORT = process.env.PORT || 4000;

function logIntegrationStatus() {
  const gmailReady = !!(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD);
  const paystackReady = !!(process.env.PAYSTACK_SECRET_KEY && process.env.PAYSTACK_PUBLIC_KEY);
  const sheetsOverflowReady = require("./utils/dbOverflow").isConfigured();
  console.log(
    `📧 Gmail (admin auth-code emails): ${gmailReady ? "configured" : "NOT configured — codes will only be logged to this console"}`
  );
  console.log(
    `💳 Paystack (payments): ${paystackReady ? "configured" : "NOT configured — /api/payments/initialize will return an error until PAYSTACK_SECRET_KEY / PAYSTACK_PUBLIC_KEY are set"}`
  );
  console.log(
    `📊 Google Sheets overflow store: ${sheetsOverflowReady ? "configured — results/students will fail over to Sheets if Postgres runs out of storage" : "NOT configured — writes will simply error if Postgres runs out of storage"}`
  );
}

// Always serve plain HTTP. TLS termination is handled upstream (Render,
// Vercel, nginx, etc. in production; the Next.js dev proxy locally).
//
// A previous version of this file conditionally started an HTTPS server
// using local, self-signed certificates (localhost-key.pem / localhost.pem)
// if it found them on disk. Self-signed certs are not trusted by Node's
// default CA store, so any Node-side fetch (Next.js server-side rewrites,
// SSR, etc.) to that endpoint failed with:
//   "self-signed certificate; if the root CA is installed locally, try
//    running Node.js with --use-system-ca"
// which is exactly the error blocking login/register for every portal.
// Removing the self-signed HTTPS branch removes the failure mode entirely.
// Apply schema.sql on every boot before accepting traffic. schema.sql is
// fully idempotent (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS everywhere), so
// this is safe to run against a database that's already up to date, and it
// guarantees the running code and the live schema can never drift apart —
// which is what caused `relation "schools" does not exist`: schema.sql had
// been updated to add multi-tenancy (the `schools` table) but that change
// was never applied to the deployed database because `npm run migrate` is a
// separate manual step that's easy to forget after a deploy.
async function start() {
  // Listen FIRST so the platform's port check passes instantly and the
  // service can answer /health during migrations (previously a cold start
  // could take 30s+ before the port even opened).
  const server = app.listen(PORT, () => {
    console.log(`🚀 RGS backend listening on http://localhost:${PORT}`);
    logIntegrationStatus();
  });
  // Keep sockets open slightly longer than Render's proxy (default 60s idle)
  // to avoid sporadic 502s on reused connections.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  try {
    console.log("Running database migrations...");
    const result = await runMigrations();
    console.log(
      result && result.skipped
        ? "✅ Database schema unchanged — migrations skipped."
        : "✅ Database schema is up to date."
    );
  } catch (err) {
    console.error("❌ Database migration failed on boot:", err.message);
    process.exit(1);
  }

  isReady = true;
  markReady();

  startKeepAlive();

  // Seeding is idempotent and not needed to serve most requests, so it runs
  // after the server is already accepting traffic.
  try {
    console.log("Ensuring default Central Admin accounts exist...");
    await seedCentralAdmins();
    console.log("✅ Central Admin accounts ready.");
  } catch (err) {
    console.error("⚠️  Central Admin auto-seed failed:", err.message);
  }
}

start();
