const express = require("express");
const router = express.Router();

/**
 * GET /api/app-config  (public, no auth)
 *
 * Remote config for the mobile app. Ad unit IDs and the on/off switch live
 * here, so ads can be paused or re-pointed without shipping a new build.
 * Ads stay disabled until ADS_ENABLED=true AND the AdMob IDs are set.
 */
router.get("/", (req, res) => {
  const banner = {
    android: process.env.ADMOB_BANNER_ANDROID || "",
    ios: process.env.ADMOB_BANNER_IOS || "",
  };
  const platform = req.get("x-app-platform") === "ios" ? "ios" : "android";
  const enabled = process.env.ADS_ENABLED === "true" && !!banner[platform];

  res.set("Cache-Control", "public, max-age=300");
  res.json({
    ads: { enabled, banner },
    minVersion: process.env.MIN_MOBILE_VERSION || null,
    updateUrl: {
      android: process.env.MOBILE_UPDATE_URL_ANDROID || "",
      ios: process.env.MOBILE_UPDATE_URL_IOS || "",
    },
  });
});

module.exports = router;
