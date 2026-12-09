"use strict";

const { createCipheriv, createDecipheriv, randomBytes } = require("node:crypto");
const { query } = require("../config/database");

const PROFILES = Object.freeze({
  openai: {
    origin: "https://api.openai.com", catalog: "/v1/models", direction: "/v1/responses",
    headers: key => ({ Authorization: `Bearer ${key}` }),
    models: data => data
      .filter(model => /^gpt-[a-z0-9.-]+$/i.test(model?.id) && !/audio|realtime|transcrib|tts|image|search|moderation|codex/i.test(model.id))
      .slice(0, 60).map(model => ({ id: model.id, name: model.id })),
    request: (model, input, instructions) => ({ model, input, instructions, max_output_tokens: 600 }),
    text: reply => reply.output?.flatMap(item => item.type === "message" ? item.content || [] : [])
      .filter(item => item.type === "output_text").map(item => item.text).join("\n"),
  },
  anthropic: {
    origin: "https://api.anthropic.com", catalog: "/v1/models", direction: "/v1/messages",
    headers: key => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    models: data => data.filter(model => /^claude-[a-z0-9.-]+$/i.test(model?.id))
      .slice(0, 60).map(model => ({ id: model.id, name: shortText(model.display_name) || model.id })),
    request: (model, input, system) => ({ model, system, max_tokens: 500, messages: [{ role: "user", content: input }] }),
    text: reply => reply.content?.filter(item => item.type === "text").map(item => item.text).join("\n"),
  },
  vast: {
    origin: "https://console.vast.ai", catalog: "/api/v1/instances",
    headers: key => ({ Authorization: `Bearer ${key}` }),
  },
});

function shortText(value) {
  return typeof value === "string" ? value.slice(0, 100) : "";
}

function fault(statusCode, message) {
  return Object.assign(new Error(message), { statusCode, goodLabsProviderError: true });
}

function encryptionKey() {
  const value = process.env.GOODLABS_PROVIDER_ENCRYPTION_KEY || "";
  if (!/^[0-9a-f]{64}$/i.test(value)) throw fault(503, "Hosted provider connections are unavailable.");
  return Buffer.from(value, "hex");
}

function aad(owner, provider) {
  return Buffer.from(JSON.stringify(["goodlabs-provider-v1", owner, provider]));
}

function encryptCredential(key, owner, provider, value) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad(owner, provider));
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [nonce, cipher.getAuthTag(), encrypted].map(part => part.toString("base64url")).join(".");
}

function decryptCredential(key, owner, provider, value) {
  const [nonce, tag, encrypted] = value.split(".").map(part => Buffer.from(part, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aad(owner, provider));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

function choose(name) {
  if (!Object.hasOwn(PROFILES, name)) throw fault(404, "Provider not supported.");
  return PROFILES[name];
}

async function providerRequest(profile, path, key, body, fetchProvider) {
  let reply;
  try {
    reply = await fetchProvider(profile.origin + path, {
      method: body ? "POST" : "GET",
      headers: { ...profile.headers(key), Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(body ? 40_000 : 15_000),
    });
  } catch {
    throw fault(502, "The provider could not be reached.");
  }
  if (!reply.ok) {
    await reply.body?.cancel().catch(() => {});
    if ([401, 403].includes(reply.status)) throw fault(422, "The provider rejected the API key or its permissions.");
    if (reply.status === 429) throw fault(429, "The provider is rate limited. Try again shortly.");
    throw fault(502, "The provider declined the request.");
  }
  return reply.json().catch(() => { throw fault(502, "The provider returned invalid data."); });
}

const instructions = "Rewrite the supplied idea as one concise video prompt. Describe subject, action, environment, lighting, framing and camera movement. Return only the prompt. Keep it under 1,500 characters.";

function createProviderService({ db = query, fetchProvider = fetch, keyFor = encryptionKey } = {}) {
  return {
    async list(owner) {
      keyFor();
      const { rows } = await db("SELECT provider, catalog FROM goodlabs_provider_connections WHERE owner_user_id = $1 ORDER BY provider", [owner]);
      return rows.map(row => ({ provider: row.provider, ...row.catalog }));
    },
    async connect(owner, provider, input) {
      const profile = choose(provider);
      const key = typeof input === "string" ? input.trim() : "";
      if (!/^[\x21-\x7e]{12,512}$/.test(key)) throw fault(400, "Enter a valid provider API key.");
      const encryption = keyFor();
      const payload = await providerRequest(profile, profile.catalog, key, undefined, fetchProvider);
      let models = [];
      let instances = [];
      if (profile.models && Array.isArray(payload?.data)) models = profile.models(payload.data);
      else if (provider === "vast" && payload?.success !== false && Array.isArray(payload?.instances)) {
        instances = payload.instances.slice(0, 25).filter(instance => Number.isSafeInteger(instance?.id)).map(instance => ({
          id: instance.id, label: shortText(instance.label), gpu: shortText(instance.gpu_name), status: shortText(instance.actual_status),
        }));
      } else throw fault(502, "The provider returned an invalid account response.");
      const catalog = { models, instances };
      await db(`
        INSERT INTO goodlabs_provider_connections (owner_user_id, provider, credential, catalog)
        VALUES ($1, $2, $3, $4::jsonb)
        ON CONFLICT (owner_user_id, provider) DO UPDATE
        SET credential = EXCLUDED.credential, catalog = EXCLUDED.catalog
      `, [owner, provider, encryptCredential(encryption, owner, provider, key), JSON.stringify(catalog)]);
      return { provider, ...catalog };
    },
    async disconnect(owner, provider) {
      choose(provider);
      await db("DELETE FROM goodlabs_provider_connections WHERE owner_user_id = $1 AND provider = $2", [owner, provider]);
    },
    async direction(owner, provider, body) {
      const profile = choose(provider);
      if (!profile.direction) throw fault(400, "This provider does not draft prompts.");
      const idea = typeof body?.idea === "string" ? body.idea.trim() : "";
      if (!idea || idea.length > 3000) throw fault(400, "Enter a video idea of up to 3,000 characters.");
      const { rows } = await db("SELECT credential, catalog FROM goodlabs_provider_connections WHERE owner_user_id = $1 AND provider = $2", [owner, provider]);
      if (!rows[0]) throw fault(409, "Connect this provider first.");
      if (!rows[0].catalog.models.some(model => model.id === body?.model)) throw fault(400, "Choose an available connected model.");
      const key = decryptCredential(keyFor(), owner, provider, rows[0].credential);
      const payload = await providerRequest(profile, profile.direction, key, profile.request(body.model, idea, instructions), fetchProvider);
      const direction = profile.text(payload)?.trim().slice(0, 1500);
      if (!direction) throw fault(502, "The provider returned no usable video direction.");
      return direction;
    },
  };
}

module.exports = { createProviderService, encryptCredential, decryptCredential };
