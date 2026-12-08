"use strict";

const express = require("express");
const { rateLimit } = require("express-rate-limit");
const authRequired = require("../middleware/authRequired");
const billing = require("../services/goodlabs-billing.service");

const router = express.Router();
router.use(authRequired, rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false }));

async function respond(res, next, operation) {
  try {
    return res.set("Cache-Control", "no-store").json({ success: true, data: await operation() });
  } catch (failure) {
    if (String(failure.code || "").startsWith("GOODLABS_")) {
      return res.status(failure.statusCode).json({ success: false, code: failure.code, message: failure.message });
    }
    return next(failure);
  }
}

router.get("/license", (req, res, next) => respond(res, next, () => billing.lifetimeLicense(req.user.id)));
router.get("/", (req, res, next) => respond(res, next, () => billing.summary(req.user.id)));
function requireLabsOrigin(req, res, next) {
  if (req.get("Origin") !== "https://labs.goodos.app") {
    return res.status(403).json({ success: false, code: "GOODLABS_ORIGIN_REQUIRED", message: "Open billing from labs.goodos.app." });
  }
  return next();
}

router.post("/checkout", requireLabsOrigin, (req, res, next) => respond(res, next, () => billing.checkout(req.user.id, req.body?.plan)));
router.post("/portal", requireLabsOrigin, (req, res, next) => respond(res, next, () => billing.portal(req.user.id)));

module.exports = router;
