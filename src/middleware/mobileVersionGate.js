/**
 * Mobile version gate.
 *
 * Why this exists: ads (AdMob) need native code, so app versions installed
 * BEFORE the ads release can never show ads themselves — no server change can
 * add that. The only lever that reaches them is the API they already talk to.
 * Old builds surface `message` from any failed response (see mobile
 * src/lib/api.ts), so when enforcement is switched on they show an
 * "update required" message instead of working until the user installs the
 * ads build.
 *
 * Off by default. Turn on with ENFORCE_MOBILE_UPDATE=true once the new build
 * is live in the stores / distributed (otherwise you lock everyone out).
 *
 * Who counts as "mobile":
 *  - NEW builds send `X-App-Version` + `X-App-Platform` headers.
 *  - LEGACY builds send neither, have no browser `Origin` header, and use the
 *    stock React Native user-agent (okhttp on Android, CFNetwork/Darwin on iOS).
 * Browsers (web app) always send Origin, and Paystack's webhook has its own
 * user-agent, so neither is affected.
 */
const { compareVersions } = require("../utils/appVersion");

const EXEMPT = [/^\/app-config/, /^\/payments\/webhook/];
const LEGACY_UA = /okhttp|cfnetwork|darwin|expo/i;

module.exports = function mobileVersionGate(req, res, next) {
  if (process.env.ENFORCE_MOBILE_UPDATE !== "true") return next();
  if (req.method === "OPTIONS") return next();
  if (EXEMPT.some((re) => re.test(req.path))) return next();

  const minVersion = process.env.MIN_MOBILE_VERSION || "";
  const version = req.get("x-app-version");

  let blocked = false;
  if (version) {
    blocked = !!minVersion && compareVersions(version, minVersion) < 0;
  } else if (!req.get("origin") && LEGACY_UA.test(req.get("user-agent") || "")) {
    blocked = true; // legacy build: predates version headers
  }
  if (!blocked) return next();

  const updateUrl =
    (req.get("x-app-platform") === "ios" ? process.env.MOBILE_UPDATE_URL_IOS : process.env.MOBILE_UPDATE_URL_ANDROID) ||
    process.env.MOBILE_UPDATE_URL_ANDROID ||
    process.env.MOBILE_UPDATE_URL_IOS ||
    "";
  return res.status(426).json({
    error: "Update required",
    message:
      process.env.MOBILE_UPDATE_MESSAGE ||
      `A new version of RGS is available and this version is no longer supported. Please update the app${updateUrl ? ` here: ${updateUrl}` : " from the store"} to continue.`,
    updateUrl,
    minVersion,
  });
};
