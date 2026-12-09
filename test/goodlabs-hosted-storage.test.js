"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { test } = require("node:test");
const { Pool } = require("pg");
const { createStorageService, storageQuota } = require("../src/services/goodlabs-storage.service");

test("hosted storage is disabled by default", () => {
  const previous = process.env.GOODLABS_HOSTED_STORAGE_ENABLED;
  delete process.env.GOODLABS_HOSTED_STORAGE_ENABLED;
  try { assert.throws(storageQuota, { statusCode: 404 }); }
  finally {
    if (previous !== undefined) process.env.GOODLABS_HOSTED_STORAGE_ENABLED = previous;
  }
});

test("hosted storage isolates users, serializes quota, and reuses an upload ID", {
  skip: !process.env.GOODLABS_TEST_DATABASE_URL && "Requires an isolated PostgreSQL test database",
}, async t => {
  const connectionString = process.env.GOODLABS_TEST_DATABASE_URL;
  const schema = "storage_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await pool.query("CREATE TABLE users (id UUID PRIMARY KEY)");
  await pool.query(await readFile(path.join(__dirname, "../migrations/20261208_goodlabs_hosted_storage.sql"), "utf8"));
  const owner = randomUUID();
  const other = randomUUID();
  await pool.query("INSERT INTO users (id) VALUES ($1),($2)", [owner, other]);
  const wav = Buffer.concat([Buffer.from("RIFF0000WAVE"), Buffer.alloc(20)]);
  const file = { buffer: wav, mimetype: "audio/wav", originalname: "line.wav" };
  let active = true;
  const service = createStorageService({
    db: pool.query.bind(pool),
    databasePool: pool,
    entitlement: async id => id === owner && active,
    getQuota: () => wav.length,
  });

  await assert.rejects(service.upload(other, file, "line.wav", randomUUID()), { statusCode: 403 });
  const attempt = () => service.upload(owner, file, "line.wav", randomUUID());
  const outcomes = await Promise.allSettled([attempt(), attempt()]);
  const [accepted] = outcomes.filter(result => result.status === "fulfilled");
  assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(outcomes.find(result => result.status === "rejected").reason.statusCode, 409);
  const asset = accepted.value;
  const stored = await pool.query("SELECT upload_key FROM goodlabs_hosted_assets WHERE id=$1", [asset.id]);
  assert.equal((await service.upload(owner, file, "line.wav", stored.rows[0].upload_key)).id, asset.id);
  await assert.rejects(service.upload(owner, file, "other-name.wav", stored.rows[0].upload_key), { statusCode: 409 });
  assert.equal((await service.list(owner)).bytes, wav.length);
  assert.deepEqual((await service.list(other)).assets, []);
  await assert.rejects(service.download(other, asset.id), { statusCode: 404 });
  await assert.rejects(service.remove(other, asset.id), { statusCode: 404 });
  active = false;
  assert.equal((await service.list(owner)).canUpload, false);
  assert.deepEqual((await service.download(owner, asset.id)).content, wav);
  await service.remove(owner, asset.id);
  assert.equal((await service.list(owner)).bytes, 0);
  active = true;
  await assert.rejects(service.upload(owner, { ...file, mimetype: "image/png" }, "fake.png", randomUUID()), { statusCode: 415 });
  assert.equal((await attempt()).name, "line.wav");
});
