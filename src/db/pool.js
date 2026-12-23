require("dotenv").config();
const { Pool } = require("pg");

/**
 * Repairs malformed DATABASE_URLs where the query string got concatenated
 * onto the path without a "?" separator, e.g.
 *   postgres://user:pass@host:5432/rgs_db_xzpwsslmode=require
 * -> postgres://user:pass@host:5432/rgs_db_xzpw?sslmode=require
 */
function sanitizeDatabaseUrl(raw) {
  return raw.replace(/([^?&])(sslmode=)/, "$1?$2");
}

/**
 * Strips any ssl*-related query params (sslmode, sslcert, sslkey, sslrootcert)
 * from a Postgres connection string.
 *
 * Why this matters: pg's ConnectionParameters constructor does
 *   config = Object.assign({}, config, parse(config.connectionString))
 * i.e. whatever pg-connection-string derives FROM the connection string is
 * applied *after*, and therefore OVERWRITES, any `ssl` option we pass
 * explicitly alongside `connectionString`. Since a bare `sslmode=require`
 * (without `uselibpqcompat=true`) is now parsed as an *empty* ssl object
 * (strict/verify-full validation - see the pg-connection-string deprecation
 * warning about 'prefer'/'require'/'verify-ca' being aliases for
 * 'verify-full'), our explicit `ssl: { rejectUnauthorized: false }` below
 * was being silently discarded, causing:
 *   "self-signed certificate; if the root CA is installed locally, try
 *    running Node.js with --use-system-ca" (DEPTH_ZERO_SELF_SIGNED_CERT)
 * on every query against Render's self-signed Postgres cert.
 * Stripping these params means pg-connection-string returns no `ssl` key at
 * all, so Object.assign leaves our explicit override untouched.
 */
function stripSslParams(raw) {
  const [base, query] = raw.split("?");
  if (!query) return raw;
  const kept = query
    .split("&")
    .filter((pair) => !/^ssl(mode|cert|key|rootcert)=/i.test(pair));
  return kept.length ? `${base}?${kept.join("&")}` : base;
}

/**
 * Why the API "stops responding a while after running":
 *
 * Managed Postgres (Render, Neon, Supabase...) and the network in front of it
 * silently drop idle TCP connections. node-postgres keeps those dead sockets in
 * the pool, hands one to the next request, and — because no query timeout was
 * set — that query waits forever. With a pool of only 5, five such requests
 * exhaust the pool and EVERY later request hangs behind them, which looks
 * exactly like the server having died.
 *
 * The settings below prevent that:
 *  - keepAlive            : TCP keep-alive probes detect/avoid dead sockets
 *  - idleTimeoutMillis    : recycle idle connections before the server/proxy kills them
 *  - query_timeout / statement_timeout : a stuck query fails fast instead of holding a slot forever
 *  - idle_in_transaction_session_timeout : a leaked transaction can't pin a connection
 *  - larger pool          : one slow request can't starve the rest
 */
const POOL_TUNING = {
  max: parseInt(process.env.PG_POOL_MAX || "10", 10),
  min: 0,
  idleTimeoutMillis: parseInt(process.env.PG_IDLE_TIMEOUT_MS || "10000", 10),
  connectionTimeoutMillis: 10000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000,
  maxUses: 5000, // recycle connections periodically so none lives forever
  query_timeout: parseInt(process.env.PG_QUERY_TIMEOUT_MS || "20000", 10),
  statement_timeout: parseInt(process.env.PG_QUERY_TIMEOUT_MS || "20000", 10),
  idle_in_transaction_session_timeout: 30000,
  allowExitOnIdle: false,
};

function createPool() {
  if (process.env.DATABASE_URL) {
    const fixed = stripSslParams(sanitizeDatabaseUrl(process.env.DATABASE_URL.trim()));

    return new Pool({
      connectionString: fixed,
      ssl: {
        rejectUnauthorized: false,
      },
      ...POOL_TUNING,
    });
  }

  // Fallback: individual env vars (local development)
  const config = {
    host: process.env.PGHOST || "localhost",
    port: parseInt(process.env.PGPORT || "5432", 10),
    database: process.env.PGDATABASE || "rgs_db",
    user: process.env.PGUSER,
    password: process.env.PGPASSWORD,
    ...POOL_TUNING,
  };

  // Only add SSL locally if explicitly requested
  if (process.env.PGSSL === "true") {
    config.ssl = { rejectUnauthorized: false };
  }

  return new Pool(config);
}
const pool = createPool();

pool.on("error", (err) => {
  // Fired when an *idle* client errors (e.g. the provider closed the socket).
  // pg removes that client from the pool; we just must not crash on it.
  console.error("Unexpected Postgres pool error:", err.message);
});

// Errors that mean "that connection was dead", not "your SQL is wrong".
const TRANSIENT_CODES = new Set([
  "ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED",
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now (DB waking up)
  "08000", "08003", "08006", // connection_exception / does_not_exist / failure
]);
function isTransient(err) {
  if (!err) return false;
  if (err.code && TRANSIENT_CODES.has(err.code)) return true;
  return /connection terminated|connection timeout|timeout exceeded when trying to connect|server closed the connection/i.test(
    err.message || ""
  );
}

/**
 * pool.query with one automatic retry for read-only statements when the
 * failure was a dead connection. Writes are never retried (they might have
 * been applied before the socket died).
 */
async function query(text, params) {
  try {
    return await pool.query(text, params);
  } catch (err) {
    const isRead = typeof text === "string" && /^\s*(select|with\s)/i.test(text);
    if (isRead && isTransient(err)) {
      console.warn("Postgres read failed on a dead connection, retrying once:", err.message);
      return pool.query(text, params);
    }
    throw err;
  }
}

/** Cheap liveness probe used by /health?deep=1 and the keep-warm ping. */
async function ping(timeoutMs = 5000) {
  const timer = new Promise((_, rej) =>
    setTimeout(() => rej(new Error("DB ping timed out")), timeoutMs)
  );
  await Promise.race([pool.query("SELECT 1"), timer]);
}

module.exports = { pool, query, ping, isTransient };
