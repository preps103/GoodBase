"use strict";

const { randomUUID, createHash } = require("node:crypto");
const { query, pool } = require("../config/database");
const { hasStorageEntitlement } = require("./goodlabs-billing.service");
const { matchesMediaSignature } = require("../utils/media-signature");

const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 500;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const media = new Set(["image/png", "image/jpeg", "image/webp", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/webm", "audio/mp4", "video/mp4", "video/webm"]);
const columns = 'id, name, mime_type AS type, size_bytes AS size, created_at AS "createdAt"';

function fault(status, message) {
  return Object.assign(new Error(message), { statusCode: status, goodLabsStorageError: true });
}

function storageQuota() {
  if (process.env.GOODLABS_HOSTED_STORAGE_ENABLED !== "1") throw fault(404, "Hosted storage is unavailable.");
  const quota = Number(process.env.GOODLABS_STORAGE_QUOTA_BYTES);
  if (!Number.isSafeInteger(quota) || quota < 1) throw fault(503, "Hosted storage quota is not configured.");
  return quota;
}

function uploadMetadata(file, name, uploadKey) {
  if (!UUID.test(uploadKey || "")) throw fault(400, "An upload ID is required.");
  if (!file?.buffer?.length || file.buffer.length > MAX_FILE_BYTES) throw fault(413, "Select a file between 1 byte and 32 MiB.");
  const mime = String(file.mimetype || "").toLowerCase().split(";")[0];
  const signatureMime = mime === "video/mp4" ? "audio/mp4" : mime === "video/webm" ? "audio/webm" : mime;
  if (!media.has(mime) || !matchesMediaSignature(file.buffer, signatureMime)) {
    throw fault(415, "Use a supported PNG, JPEG, WebP, WAV, MP3, MP4, or WebM file.");
  }
  const cleanName = String(name || file.originalname || "GoodLabs asset").replace(/[\x00-\x1f\x7f/\\]/g, "_").trim().slice(0, 180);
  return { name: cleanName || "GoodLabs asset", mime, size: file.buffer.length, checksum: createHash("sha256").update(file.buffer).digest("hex") };
}

async function usage(db, owner) {
  const { rows } = await db("SELECT COALESCE(SUM(size_bytes),0)::bigint AS bytes, COUNT(*)::integer AS files FROM goodlabs_hosted_assets WHERE owner_user_id = $1", [owner]);
  return { bytes: Number(rows[0].bytes), files: rows[0].files };
}

function createStorageService({ db = query, databasePool = pool, entitlement = hasStorageEntitlement, getQuota = storageQuota } = {}) {
  return {
    async list(owner) {
      const quota = getQuota();
      const [totals, { rows }, canUpload] = await Promise.all([
        usage(db, owner),
        db(`SELECT ${columns} FROM goodlabs_hosted_assets WHERE owner_user_id = $1 ORDER BY created_at DESC, id DESC LIMIT ${MAX_FILES}`, [owner]),
        entitlement(owner).catch(() => false),
      ]);
      return { assets: rows, ...totals, quota, maxFileBytes: MAX_FILE_BYTES, canUpload };
    },
    async upload(owner, file, name, uploadKey, assertEntitlement = true) {
      const quota = getQuota();
      if (assertEntitlement && !await entitlement(owner)) throw fault(403, "Hosted storage requires an active storage plan.");
      const meta = uploadMetadata(file, name, uploadKey);
      const client = await databasePool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`goodlabs-storage:${owner}`]);
        const { rows: existing } = await client.query(`SELECT ${columns}, checksum FROM goodlabs_hosted_assets WHERE owner_user_id=$1 AND upload_key=$2`, [owner, uploadKey]);
        if (existing[0]) {
          const { checksum, ...asset } = existing[0];
          if (checksum !== meta.checksum || asset.name !== meta.name || asset.type !== meta.mime) throw fault(409, "This upload ID belongs to another file.");
          await client.query("COMMIT");
          return asset;
        }
        const totals = await usage(client.query.bind(client), owner);
        if (totals.files >= MAX_FILES || totals.bytes + meta.size > quota) throw fault(409, "Your hosted storage is full. Delete a file to make room.");
        const { rows } = await client.query(`
          INSERT INTO goodlabs_hosted_assets (id, owner_user_id, upload_key, name, mime_type, size_bytes, checksum, content)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${columns}
        `, [randomUUID(), owner, uploadKey, meta.name, meta.mime, meta.size, meta.checksum, file.buffer]);
        await client.query("COMMIT");
        return rows[0];
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    async authorizeUpload(owner) {
      getQuota();
      if (!await entitlement(owner)) throw fault(403, "Hosted storage requires an active storage plan.");
    },
    async download(owner, id) {
      getQuota();
      if (!UUID.test(id || "")) throw fault(404, "Hosted asset not found.");
      const { rows } = await db(`SELECT ${columns}, content FROM goodlabs_hosted_assets WHERE owner_user_id=$1 AND id=$2`, [owner, id]);
      if (!rows[0]) throw fault(404, "Hosted asset not found.");
      return rows[0];
    },
    async remove(owner, id) {
      getQuota();
      if (!UUID.test(id || "")) throw fault(404, "Hosted asset not found.");
      const result = await db("DELETE FROM goodlabs_hosted_assets WHERE owner_user_id=$1 AND id=$2", [owner, id]);
      if (!result.rowCount) throw fault(404, "Hosted asset not found.");
    },
  };
}

module.exports = { MAX_FILE_BYTES, createStorageService, storageQuota };
