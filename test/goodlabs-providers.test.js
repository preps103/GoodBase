"use strict";

const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { test } = require("node:test");
const { createProviderService, encryptCredential, decryptCredential } = require("../src/services/goodlabs-providers.service");

test("provider ciphertext authenticates the account and provider", () => {
  const key = randomBytes(32);
  const secret = "test-provider-credential";
  const cipher = encryptCredential(key, "owner-a", "openai", secret);
  assert.equal(decryptCredential(key, "owner-a", "openai", cipher), secret);
  assert.notEqual(encryptCredential(key, "owner-a", "openai", secret), cipher);
  assert.throws(() => decryptCredential(key, "owner-b", "openai", cipher));
  assert.throws(() => decryptCredential(key, "owner-a", "anthropic", cipher));
});

test("hosted connection verifies and encrypts credentials, drafts under the same owner, and disconnects", async () => {
  const rows = new Map();
  const key = "test-provider-credential";
  const calls = [];
  const encryption = randomBytes(32);
  const service = createProviderService({
    keyFor: () => encryption,
    db: async (sql, [owner, provider, credential, catalog]) => {
      const index = `${owner}:${provider}`;
      if (sql.includes("INSERT INTO")) {
        assert.ok(!credential.includes(key));
        rows.set(index, { provider, credential, catalog: JSON.parse(catalog) });
        return { rows: [] };
      }
      if (sql.startsWith("DELETE")) {
        rows.delete(index);
        return { rows: [] };
      }
      if (sql.includes("ORDER BY provider")) {
        return { rows: [...rows].filter(([id]) => id.startsWith(owner + ":")).map(([, row]) => row) };
      }
      return { rows: rows.has(index) ? [rows.get(index)] : [] };
    },
    fetchProvider: async (url, options) => {
      calls.push(url);
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, `Bearer ${key}`);
      if (url.endsWith("/models")) return Response.json({ data: [{ id: "gpt-model" }, { id: "gpt-realtime" }] });
      assert.equal(JSON.parse(options.body).input, "A quiet studio");
      return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "A soft-lit studio." }] }] });
    },
  });
  const expected = { provider: "openai", models: [{ id: "gpt-model", name: "gpt-model" }], instances: [] };
  assert.deepEqual(await service.connect("owner-a", "openai", key), expected);
  assert.deepEqual(await service.list("owner-a"), [expected]);
  assert.deepEqual(await service.list("owner-b"), []);
  const draft = { model: "gpt-model", idea: "A quiet studio" };
  await assert.rejects(service.direction("owner-b", "openai", draft), { statusCode: 409 });
  await assert.rejects(service.direction("owner-a", "openai", { ...draft, model: "other" }), { statusCode: 400 });
  assert.equal(await service.direction("owner-a", "openai", draft), "A soft-lit studio.");
  assert.deepEqual(calls, ["https://api.openai.com/v1/models", "https://api.openai.com/v1/responses"]);
  await service.disconnect("owner-a", "openai");
  assert.deepEqual(await service.list("owner-a"), []);
});
