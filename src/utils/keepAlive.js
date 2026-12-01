/**
 * keepAlive.js
 * ─────────────────────────────────────────────────────────────────────────
 * Render's free web services spin down after ~15 minutes without inbound
 * traffic, and the next request then pays a 30-60s cold start. This module
 * sends a request to our OWN public URL every few minutes so Render sees
 * regular inbound traffic and keeps the instance awake. It also runs a
 * trivial `SELECT 1` so at least one Postgres connection stays warm.
 *
 * IMPORTANT LIMITATION: a self-ping can only keep an instance that is
 * already running awake. If the service has already spun down (or is
 * redeploying) nothing inside it can wake it. Pair this with an external
 * pinger — see .github/workflows/keep-alive.yml (included) or UptimeRobot /
 * cron-job.org pointed at <your-url>/health.
 *
 * Configuration (all optional):
 *   KEEP_ALIVE_URL           Full URL to ping. Defaults to RENDER_EXTERNAL_URL
 *                            (set automatically by Render) + "/health".
 *   KEEP_ALIVE_INTERVAL_MIN  Minutes between pings. Default 4 (must be < 15).
 *   KEEP_ALIVE_ENABLED       Set to "false" to disable. Default: enabled in
 *                            production, disabled in local development.
 */

const { pool } = require("../db/pool");

const DEFAULT_INTERVAL_MIN = 4;
const REQUEST_TIMEOUT_MS = 15000;

function resolveTarget() {
  if (process.env.KEEP_ALIVE_URL) return process.env.KEEP_ALIVE_URL.trim();
  if (process.env.RENDER_EXTERNAL_URL) {
    return `${process.env.RENDER_EXTERNAL_URL.replace(/\/$/, "")}/health`;
  }
  return null;
}

function isEnabled() {
  if (process.env.KEEP_ALIVE_ENABLED === "false") return false;
  if (process.env.KEEP_ALIVE_ENABLED === "true") return true;
  return process.env.NODE_ENV === "production" || !!process.env.RENDER;
}

async function pingOnce(url) {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { "User-Agent": "rgs-keep-alive" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    console.log(`💓 keep-alive ${res.status} ${url} (${Date.now() - started}ms)`);
  } catch (err) {
    console.warn(`💓 keep-alive request failed: ${err.message}`);
  }
  try {
    await pool.query("SELECT 1");
  } catch (err) {
    console.warn(`💓 keep-alive DB ping failed: ${err.message}`);
  }
}

function startKeepAlive() {
  if (!isEnabled()) {
    console.log("💓 Keep-alive self-ping: disabled (set KEEP_ALIVE_ENABLED=true to force on)");
    return null;
  }
  const url = resolveTarget();
  if (!url) {
    console.warn(
      "💓 Keep-alive self-ping: no URL — set KEEP_ALIVE_URL (e.g. https://backend-resultgen.onrender.com/health)"
    );
    return null;
  }
  const minutes = Math.min(
    Math.max(parseFloat(process.env.KEEP_ALIVE_INTERVAL_MIN) || DEFAULT_INTERVAL_MIN, 1),
    14
  );
  console.log(`💓 Keep-alive self-ping: every ${minutes} min -> ${url}`);
  const timer = setInterval(() => pingOnce(url), minutes * 60 * 1000);
  timer.unref(); // never block process shutdown
  return timer;
}

module.exports = { startKeepAlive, pingOnce };
