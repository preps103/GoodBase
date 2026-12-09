"use strict";

const express = require("express");
const { rateLimit } = require("express-rate-limit");
const authRequired = require("../middleware/authRequired");
const { createProviderService } = require("../services/goodlabs-providers.service");

const router = express.Router();
const service = createProviderService();
router.use(authRequired, rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false }));
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (req.get("Origin") !== "https://labs.goodos.app" || req.get("X-GoodBase-Client") !== "GoodLabs-Providers/1.0") {
    return res.status(403).json({ message: "Open provider connections from labs.goodos.app." });
  }
  return next();
});

async function respond(res, next, operation) {
  try {
    return res.json(await operation());
  } catch (error) {
    if (error.goodLabsProviderError) return res.status(error.statusCode).json({ message: error.message });
    return next(error);
  }
}

router.get("/", (req, res, next) => respond(res, next, async () => ({ accounts: await service.list(req.user.id) })));
router.post("/:provider/connect", (req, res, next) => {
  const key = req.body?.key;
  if (typeof req.body === "object" && req.body !== null) delete req.body.key;
  return respond(res, next, async () => ({ account: await service.connect(req.user.id, req.params.provider, key) }));
});
router.post("/:provider/disconnect", (req, res, next) => respond(res, next, async () => {
  await service.disconnect(req.user.id, req.params.provider);
  return { disconnected: true };
}));
router.post("/:provider/direction", (req, res, next) => respond(res, next, async () => ({
  direction: await service.direction(req.user.id, req.params.provider, req.body),
})));

module.exports = router;
