"use strict";

const express = require("express");
const multer = require("multer");
const { rateLimit } = require("express-rate-limit");
const authRequired = require("../middleware/authRequired");
const { MAX_FILE_BYTES, storageQuota, createStorageService } = require("../services/goodlabs-storage.service");

const router = express.Router();
const service = createStorageService();
const MAX_CONCURRENT_UPLOADS = 3;
let activeUploads = 0;
const multipart = multer({ limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 1, fieldSize: 1000, parts: 3 } }).single("file");
router.use((req, res, next) => {
  res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
  try { storageQuota(); } catch (error) { return res.status(error.statusCode).json({ message: error.message }); }
  return next();
}, authRequired, rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false }));
router.use((req, res, next) => {
  if (req.get("Origin") !== "https://labs.goodos.app" || req.get("X-GoodBase-Client") !== "GoodLabs-Storage/1.0") {
    return res.status(403).json({ message: "Open hosted storage from labs.goodos.app." });
  }
  return next();
});

async function respond(res, next, operation) {
  try { return await operation(); }
  catch (error) {
    if (error.goodLabsStorageError) return res.status(error.statusCode).json({ message: error.message });
    return next(error);
  }
}

router.get("/", (req, res, next) => respond(res, next, async () => res.json(await service.list(req.user.id))));
router.post("/", (req, res, next) => respond(res, next, async () => {
  await service.authorizeUpload(req.user.id);
  return next();
}), (req, res, next) => {
  if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
    return res.status(429).json({ message: "Hosted uploads are busy. Try again shortly." });
  }
  activeUploads++;
  res.once("close", () => { activeUploads--; });
  return multipart(req, res, error => {
    if (error instanceof multer.MulterError) return res.status(413).json({ message: "Select one file up to 32 MiB." });
    return next(error);
  });
}, (req, res, next) => respond(res, next, async () =>
  res.status(201).json({ asset: await service.upload(req.user.id, req.file, req.body?.name, req.get("Idempotency-Key"), false) })));

router.get("/:id", (req, res, next) => respond(res, next, async () => {
  const file = await service.download(req.user.id, req.params.id);
  return res.attachment(file.name).type(file.type).send(file.content);
}));
router.delete("/:id", (req, res, next) => respond(res, next, async () => {
  await service.remove(req.user.id, req.params.id);
  return res.status(204).end();
}));
module.exports = router;
