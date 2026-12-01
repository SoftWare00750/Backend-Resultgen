/* Verifies the native bcrypt addon loads and benchmarks it vs bcryptjs.
 * Runs automatically after `npm install` (never fails the install) and on
 * demand with `npm run check:bcrypt`. */
try {
  const native = require("bcrypt");
  const t = Date.now();
  const h = native.hashSync("rgs-check", 10);
  const ok = native.compareSync("rgs-check", h);
  console.log(`✅ native bcrypt OK (hash+compare ${Date.now() - t}ms, verify=${ok})`);
  if (process.argv.includes("--bench")) {
    const js = require("bcryptjs");
    const t2 = Date.now();
    const hj = js.hashSync("rgs-check", 10);
    console.log(`   bcryptjs hash: ${Date.now() - t2}ms; cross-compat: native verifies JS hash = ${native.compareSync("rgs-check", hj)}, JS verifies native hash = ${js.compareSync("rgs-check", h)}`);
  }
} catch (err) {
  console.warn("⚠️  native bcrypt NOT available:", err.message.split("\n")[0]);
  console.warn("   The app will fall back to bcryptjs. Try: npm run build:native");
  process.exitCode = 1;
}
