/**
 * password.js — single entry point for password hashing.
 *
 * Uses the NATIVE `bcrypt` addon (C++, runs on libuv's thread pool, so it is
 * several times faster than pure-JS bcryptjs AND doesn't block the event
 * loop while hashing). If the native binary can't be loaded for some reason
 * (unsupported platform, failed build) it falls back to `bcryptjs`
 * (optionalDependency) so logins never break — a warning is logged once.
 *
 * Hash format is identical ($2a/$2b), so every existing password hash in the
 * database keeps working with no migration.
 */
let impl;
let name;
try {
  impl = require("bcrypt");
  name = "bcrypt (native)";
} catch (err) {
  console.warn(
    `⚠️  Native bcrypt failed to load (${err.message.split("\n")[0]}). ` +
      "Falling back to bcryptjs (slower). Run `npm run build:native` to fix."
  );
  impl = require("bcryptjs");
  name = "bcryptjs (JS fallback)";
}

module.exports = {
  hash: (password, rounds = 10) => impl.hash(password, rounds),
  compare: (password, hash) => impl.compare(password, hash),
  implementation: name,
};
