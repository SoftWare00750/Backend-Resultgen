require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { runMigrations } = require("./db/migrate");
const { seedCentralAdmins } = require("./db/seed");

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
const billRoutes = require("./routes/bills");
const appConfigRoutes = require("./routes/appConfig");
const mobileVersionGate = require("./middleware/mobileVersionGate");

const { pool, query } = require("./db/pool");

// ── Process-level safety nets ───────────────────────────────────────────────
// A single stray rejected promise (e.g. a failed fire-and-forget email or
// Sheets call) must never take the API down or leave it in a half-dead state.
process.on("unhandledRejection", (reason) => {
  console.error("[process] Unhandled promise rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[process] Uncaught exception — exiting so the host restarts a clean process:", err);
  // Give logs a moment to flush, then let Render/PM2/Docker restart us.
  setTimeout(() => process.exit(1), 500).unref();
});

const app = express();
// Render (and most PaaS) sit behind a proxy.
app.set("trust proxy", 1);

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

// Hard per-request deadline. If anything downstream stalls (DB, Sheets, SMTP,
// Paystack) the client gets a clear 503 instead of a connection that hangs
// until the mobile app's own 30s timeout fires.
const REQUEST_TIMEOUT_MS = parseInt(process.env.REQUEST_TIMEOUT_MS || "25000", 10);
app.use((req, res, next) => {
  const timer = setTimeout(() => {
    if (!res.headersSent) {
      console.error(`[timeout] ${req.method} ${req.originalUrl} exceeded ${REQUEST_TIMEOUT_MS}ms`);
      res.status(503).json({ error: "The server took too long to respond. Please try again." });
    }
  }, REQUEST_TIMEOUT_MS);
  const clear = () => clearTimeout(timer);
  res.on("finish", clear);
  res.on("close", clear);
  next();
});

// Root route — confirms the API is live
app.get("/", (req, res) => {
  res.json({
    status: "ok",
    message: "RGS API is running",
    version: "1.0.0",
    endpoints:
      "/health, /api/auth, /api/users, /api/classes, /api/students, /api/results, /api/sessions, /api/school, /api/admin-signup, /api/password-reset, /api/payments, /api/central, /api/bills, /api/app-config",
  });
});

app.get("/health", (req, res) =>
  res.json({ status: "ok", time: new Date().toISOString() })
);

// Deeper health check that also proves the database connection is alive.
// Point an uptime monitor / Render's health check at this one.
app.get("/health/db", async (req, res) => {
  try {
    await query("SELECT 1");
    res.json({ status: "ok", db: "up", time: new Date().toISOString(), pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount } });
  } catch (err) {
    res.status(503).json({ status: "degraded", db: "down", error: err.message });
  }
});

// Mobile ads/update gate + remote config (see middleware/mobileVersionGate.js)
app.use("/api", mobileVersionGate);
app.use("/api/app-config", appConfigRoutes);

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
app.use("/api/bills", billRoutes);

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A transient DB hiccup at boot (Render restarting Postgres, cold network)
// used to kill the process on the first failure. Retry a few times first.
async function withRetry(label, fn, attempts = 5) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      console.error(`${label} failed (attempt ${i}/${attempts}): ${err.message}`);
      if (i < attempts) await sleep(Math.min(2000 * i, 8000));
    }
  }
  throw lastErr;
}

// Keeps the service and its DB connections warm.
//  - Render's free tier spins an instance down after ~15 min without inbound
//    traffic; the next user then waits 30-60s (the app looks "stopped").
//    Pinging our own PUBLIC url counts as inbound traffic, so it stays up.
//  - A cheap SELECT 1 every few minutes stops pooled connections going stale.
// RENDER_EXTERNAL_URL is set automatically by Render; use SELF_PING_URL
// elsewhere. Set KEEP_ALIVE=false to disable.
function startKeepAlive() {
  if (process.env.KEEP_ALIVE === "false") return;

  setInterval(() => {
    query("SELECT 1").catch((err) => console.warn("[keep-alive] DB ping failed:", err.message));
  }, 4 * 60 * 1000).unref();

  const base = (process.env.SELF_PING_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
  if (!base) return;
  setInterval(() => {
    fetch(`${base}/health`, { signal: AbortSignal.timeout(15000) }).catch((err) =>
      console.warn("[keep-alive] self ping failed:", err.message)
    );
  }, 10 * 60 * 1000).unref();
  console.log(`♻️  Keep-alive pinging ${base}/health every 10 minutes`);
}

async function start() {
  try {
    console.log("Running database migrations...");
    await withRetry("Database migration", runMigrations);
    console.log("✅ Database schema is up to date.");
  } catch (err) {
    console.error("❌ Database migration failed on boot:", err.message);
    process.exit(1);
  }

  try {
    // Guarantees admin@school.edu.ng and admin1@school.edu.ng (or whatever
    // CENTRAL_ADMIN*_EMAIL is set to) always exist, on every boot, without a
    // manual `npm run seed` step. Idempotent — skips accounts that already
    // exist, so it's safe to run on every deploy/restart.
    console.log("Ensuring default Central Admin accounts exist...");
    await seedCentralAdmins();
    console.log("✅ Central Admin accounts ready.");
  } catch (err) {
    // Don't crash the whole server over this — migrations already succeeded
    // and most of the app works without it. Log loudly so it's not missed.
    console.error("⚠️  Central Admin auto-seed failed:", err.message);
  }

  const server = app.listen(PORT, () => {
    console.log(`🚀 RGS backend listening on http://localhost:${PORT}`);
    logIntegrationStatus();
    startKeepAlive();
  });

  // Node closes idle keep-alive sockets after 5s by default, but Render's load
  // balancer reuses them for ~60s -> intermittent 502s / "stuck" requests.
  // Keep ours open longer than the proxy's (and headersTimeout > keepAlive).
  server.keepAliveTimeout = 65 * 1000;
  server.headersTimeout = 66 * 1000;
  server.requestTimeout = 60 * 1000;

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received — shutting down gracefully...`);
    server.close(async () => {
      try { await pool.end(); } catch { /* ignore */ }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 10000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

start();
