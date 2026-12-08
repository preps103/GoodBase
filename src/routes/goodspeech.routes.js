"use strict";

const { Readable, Transform } = require("node:stream");
const { createHash } = require("node:crypto");
const express = require("express");
const { rateLimit } = require("express-rate-limit");
const multer = require("multer");
const env = require("../config/env");
const authRequired = require("../middleware/authRequired");
const goodspeechAccess = require("../middleware/goodspeechAccess");
const { logAudit } = require("../services/audit.service");
const usageService = require("../services/goodspeech-usage.service");
const videoService = require("../services/goodspeech-video.service");
const avatarService = require("../services/goodspeech-avatar.service");
const voiceService = require("../services/goodspeech-voice.service");
const webhookService = require("../services/goodspeech-webhook.service");
const transcriptionService = require("../services/goodspeech-transcription.service");

const router = express.Router();
const MAX_TEXT_LENGTH = 2000;
const PROVIDER_TIMEOUT_MS = 55_000;
const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const KOKORO_MODEL = "hexgrad/Kokoro-82M";
const KOKORO_HEALTH_TIMEOUT_MS = 4_000;
const KOKORO_VOICES = Object.freeze({
  Kore: "af_kore",
  Puck: "am_puck",
  Charon: "am_onyx",
  Fenrir: "am_fenrir",
  Zephyr: "af_sky",
  Amara: "af_heart",
  Celeste: "af_bella",
  Bennett: "bm_george",
  Ellis: "am_michael",
});
const FEMALE_VOICES = new Set(["Kore", "Zephyr", "Amara", "Celeste"]);
const KOKORO_LANGUAGES = Object.freeze({
  "en-us": { label: "English (US)", female: "af_heart", male: "am_michael" },
  "en-gb": { label: "English (UK)", female: "bf_emma", male: "bm_george" },
  es: { label: "Spanish", female: "ef_dora", male: "em_alex" },
  "fr-fr": { label: "French", female: "ff_siwis", male: "ff_siwis" },
  hi: { label: "Hindi", female: "hf_alpha", male: "hm_omega" },
  it: { label: "Italian", female: "if_sara", male: "im_nicola" },
  "ja-jp": { label: "Japanese", female: "jf_alpha", male: "jm_kumo" },
  "pt-br": { label: "Portuguese (Brazil)", female: "pf_dora", male: "pm_alex" },
  "zh-cn": { label: "Chinese (Mandarin)", female: "zf_xiaobei", male: "zm_yunjian" },
});
const KOKORO_SPEED_BIAS = Object.freeze({
  Kore: 0.98,
  Puck: 1.01,
  Charon: 0.95,
  Fenrir: 0.98,
  Zephyr: 0.96,
  Amara: 0.97,
  Celeste: 1,
  Bennett: 0.94,
  Ellis: 0.99,
});
const KOKORO_TOOL_IDS = Object.freeze(["speech", "studio", "dubbing", "audiobooks"]);
const BROWSER_TOOL_IDS = Object.freeze([
  "image",
  "sound-effects",
  "music",
  "voice-changer",
  "voice-isolator",
  "upscale",
  "flows",
  "templates",
]);
const BROWSER_TOOL_ENGINES = Object.freeze({
  image: "canvas-design",
  "sound-effects": "web-audio-synthesis",
  music: "web-audio-composer",
  "voice-changer": "web-audio-voice-fx",
  "voice-isolator": "web-audio-dialogue-cleanup",
  upscale: "canvas-super-sampling",
  flows: "goodspeech-flow-runner",
  templates: "goodspeech-template-library",
});
const ALLOWED_VOICES = new Set(Object.keys(KOKORO_VOICES));
const ALLOWED_STYLES = new Set(["Natural", "Cheerfully", "Sadly", "Angrily", "Professionally", "Whispering", "Excitedly"]);
const ALLOWED_TONES = new Set(["Standard", "Warm", "Bright", "Airy", "Deep", "Gritty", "Crisp", "Soft"]);

const speechLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 12,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => `goodspeech-user:${req.user.id}`,
  message: {
    success: false,
    code: "GOODSPEECH_RATE_LIMITED",
    message: "Too many speech requests. Try again shortly.",
  },
});
const statusLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
});
const videoLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (req) => `goodspeech-video-user:${req.user.id}`,
  message: {
    success: false,
    code: "GOODSPEECH_VIDEO_RATE_LIMITED",
    message: "Too many AI video requests. Try again later.",
  },
});
const videoUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 2,
    fields: 20,
  },
});
const avatarLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 12,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (req) => `goodspeech-avatar-user:${req.user.id}`,
  message: {
    success: false,
    code: "GOODSPEECH_AVATAR_RATE_LIMITED",
    message: "Too many avatar render requests. Try again later.",
  },
});
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024,
    files: 2,
    fields: 10,
  },
});

function cleanEnum(value, allowed, fallback) {
  return allowed.has(value) ? value : fallback;
}

function validatePayload(body = {}) {
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) return { error: "Text is required." };
  if (text.length > MAX_TEXT_LENGTH) return { error: `Text is limited to ${MAX_TEXT_LENGTH} characters.`, status: 413 };

  const voice = body.voice && typeof body.voice === "object" ? body.voice : {};
  const apiVoice = cleanEnum(voice.apiVoice, ALLOWED_VOICES, "Kore");
  const isCloned = voice.category === "Cloned";
  if (isCloned) {
    return {
      error: "Voice cloning is not available with the current GoodSpeech engine.",
      status: 422,
      code: "GOODSPEECH_CLONING_UNAVAILABLE",
    };
  }

  return {
    value: {
      text,
      apiVoice,
      language: Object.hasOwn(KOKORO_LANGUAGES, body.language) ? body.language : "en-us",
      style: cleanEnum(body.style, ALLOWED_STYLES, "Natural"),
      tone: cleanEnum(body.tone, ALLOWED_TONES, "Standard"),
      intensity: Math.min(100, Math.max(0, Number.isFinite(body.intensity) ? Math.round(body.intensity) : 50)),
      contextualExpressiveness: body.contextualExpressiveness !== false,
    },
  };
}

function kokoroSpeed(input) {
  const styleSpeed = {
    Cheerfully: 1.05,
    Sadly: 0.91,
    Angrily: 1.04,
    Professionally: 0.96,
    Whispering: 0.88,
    Excitedly: 1.1,
  }[input.style] || 1;
  const toneAdjustment = {
    Warm: -0.02,
    Airy: -0.03,
    Deep: -0.04,
    Gritty: -0.02,
    Bright: 0.03,
    Crisp: 0.02,
    Soft: -0.03,
  }[input.tone] || 0;
  const intensityAdjustment = ((input.intensity - 50) / 50) * 0.025;
  const voiceBias = KOKORO_SPEED_BIAS[input.apiVoice] || 1;
  return Math.min(1.2, Math.max(0.8, Number(((styleSpeed + toneAdjustment + intensityAdjustment) * voiceBias).toFixed(3))));
}

function buildCapabilities(health, videoHealth = {
  ready: false,
  message: "Open AI video generation needs a connected GoodMotion GPU worker. Motion Canvas remains available.",
}, avatarHealth = {
  ready: false,
  engine: "browser-live",
  model: null,
  message: "Private browser live mode is ready; high-fidelity lip sync is not connected.",
}, voiceHealth = {
  ready: false,
  message: "Private voice cloning is still loading.",
}, transcriptionHealth = {
  ready: false,
  message: "Managed transcription is still loading; private on-device transcription remains available.",
}) {
  const kokoroStatus = health.ready ? "ready" : "unavailable";
  const kokoroIssue = health.ready ? null : health.message;
  return [
    ...KOKORO_TOOL_IDS.map((id) => ({
      id,
      execution: "goodbase",
      engine: "kokoro",
      status: kokoroStatus,
      issue: kokoroIssue,
    })),
    {
      id: "video",
      execution: videoHealth.ready ? "goodbase" : "browser",
      engine: videoHealth.ready ? "goodmotion-open" : "motion-canvas",
      status: "ready",
      issue: null,
    },
    {
      id: "avatars",
      execution: avatarHealth.ready ? "goodbase" : "browser",
      engine: avatarHealth.ready ? (avatarHealth.model || avatarHealth.engine || "liveavatar-open") : "browser-live",
      status: "ready",
      issue: null,
    },
    {
      id: "speech-to-text",
      execution: transcriptionHealth.ready ? "goodbase" : "browser",
      engine: transcriptionHealth.ready ? "faster-whisper-small" : "whisper-small",
      status: "ready",
      issue: null,
    },
    {
      id: "assets",
      execution: "goodbase",
      engine: "storage-v2",
      status: "ready",
      issue: null,
    },
    {
      id: "agents",
      execution: "goodbase",
      engine: "goodspeech-grounded-v1",
      status: "ready",
      issue: null,
    },
    {
      id: "voices",
      execution: "goodbase",
      engine: voiceHealth.ready ? "chatterbox-nano" : "kokoro-voice-design",
      status: "ready",
      issue: null,
    },
    ...BROWSER_TOOL_IDS.map((id) => ({
      id,
      execution: "browser",
      engine: BROWSER_TOOL_ENGINES[id] || "native-media",
      status: "ready",
      issue: null,
    })),
  ];
}

function buildSystemReadiness(speech, video, avatars) {
  const fallbacksActive = [];
  if (!video.ready) {
    fallbacksActive.push({ capability: "video", engine: "motion-canvas" });
  }
  if (!avatars.ready) {
    fallbacksActive.push({ capability: "avatars", engine: "browser-live" });
  }
  return {
    success: speech.ready,
    status: speech.ready ? "ready" : "unready",
    primaryEngineReady: speech.ready,
    optionalEnhancementsReady: Boolean(video.ready && avatars.ready),
    fallbacksActive,
  };
}

function kokoroEndpoint() {
  const configured = String(process.env.KOKORO_TTS_URL || "").trim();
  if (!configured) return null;
  try {
    const url = new URL(configured);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/audio/speech`;
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function kokoroHealthEndpoint() {
  const configured = String(process.env.KOKORO_TTS_URL || "").trim();
  if (!configured) return null;
  try {
    const url = new URL(configured);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/health/ready`;
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function kokoroStreamEndpoint() {
  const endpoint = kokoroEndpoint();
  if (!endpoint) return null;
  const url = new URL(endpoint);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/stream`;
  return url.toString();
}

function kokoroRequest(input) {
  const language = KOKORO_LANGUAGES[input.language] || KOKORO_LANGUAGES["en-us"];
  const voice = input.language === "en-us"
    ? (KOKORO_VOICES[input.apiVoice] || KOKORO_VOICES.Kore)
    : (FEMALE_VOICES.has(input.apiVoice) ? language.female : language.male);
  return {
    model: KOKORO_MODEL,
    voice,
    language: input.language,
    body: {
      model: KOKORO_MODEL,
      input: input.text,
      voice,
      language: input.language,
      speed: kokoroSpeed(input),
      response_format: "wav",
    },
  };
}

function configuredProvider() {
  const endpoint = kokoroEndpoint();
  const token = String(process.env.KOKORO_TTS_TOKEN || "").trim();
  if (!endpoint || token.length < 32) return null;
  return { endpoint, token };
}

async function checkKokoroHealth({
  fetchFn = global.fetch,
  timeoutMs = KOKORO_HEALTH_TIMEOUT_MS,
} = {}) {
  const provider = configuredProvider();
  const endpoint = kokoroHealthEndpoint();
  if (!provider || !endpoint) {
    return {
      ready: false,
      code: "GOODSPEECH_NOT_CONFIGURED",
      message: "GoodSpeech's Kokoro engine is not configured.",
    };
  }
  if (typeof fetchFn !== "function") {
    return {
      ready: false,
      code: "GOODSPEECH_PROVIDER_UNAVAILABLE",
      message: "GoodSpeech's Kokoro engine is unavailable.",
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(endpoint, {
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "X-GoodBase-Service": "GoodSpeech",
      },
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return {
        ready: false,
        code: "GOODSPEECH_PROVIDER_UNAVAILABLE",
        message: "GoodSpeech's Kokoro engine is still starting or unavailable.",
      };
    }

    const payload = await response.json().catch(() => null);
    return {
      ready: true,
      code: "GOODSPEECH_READY",
      message: "GoodSpeech's Kokoro engine is ready.",
      model: payload?.model || KOKORO_MODEL,
    };
  } catch {
    return {
      ready: false,
      code: "GOODSPEECH_PROVIDER_UNAVAILABLE",
      message: "GoodSpeech's Kokoro engine is unavailable.",
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function readAudioBytes(response, maxBytes = MAX_AUDIO_BYTES) {
  if (!response.body) {
    throw Object.assign(new Error("Speech provider returned no audio."), { status: 502 });
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw Object.assign(new Error("Speech provider returned oversized audio."), { status: 502 });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (!total) {
    throw Object.assign(new Error("Speech provider returned empty audio."), { status: 502 });
  }
  return Buffer.concat(chunks, total);
}

router.get("/status", statusLimiter, async (_req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  const [speech, video, avatars, voices, transcription] = await Promise.all([
    checkKokoroHealth(),
    videoService.checkHealth(),
    avatarService.checkHealth(),
    voiceService.checkHealth(),
    transcriptionService.checkHealth(),
  ]);
  const readiness = buildSystemReadiness(speech, video, avatars);
  return res.status(speech.ready ? 200 : 503).json({
    ...readiness,
    service: "GoodSpeech",
    version: env.version,
    releaseCommit: env.releaseCommit,
    engines: { speech, video, avatars, voices, transcription },
    checkedAt: new Date().toISOString(),
  });
});

router.get("/health", goodspeechAccess("read:goodspeech"), async (_req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  const health = await checkKokoroHealth();
  return res.status(health.ready ? 200 : 503).json({
    success: health.ready,
    service: "GoodSpeech",
    provider: "kokoro",
    ...health,
  });
});

router.get("/capabilities", goodspeechAccess("read:goodspeech"), async (_req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  const [health, videoHealth, avatarHealth, voiceHealth, transcriptionHealth] = await Promise.all([
    checkKokoroHealth(),
    videoService.checkHealth(),
    avatarService.checkHealth(),
    voiceService.checkHealth(),
    transcriptionService.checkHealth(),
  ]);
  return res.json({
    success: true,
    service: "GoodSpeech",
    provider: "kokoro",
    degraded: !health.ready,
    optionalEnhancementsReady: Boolean(videoHealth.ready && avatarHealth.ready),
    fallbacksActive: buildSystemReadiness(health, videoHealth, avatarHealth).fallbacksActive,
    engine: health,
    engines: {
      speech: health,
      video: videoHealth,
      avatars: avatarHealth,
      voices: voiceHealth,
      transcription: transcriptionHealth,
    },
    voices: Object.keys(KOKORO_VOICES),
    languages: Object.entries(KOKORO_LANGUAGES).map(([id, item]) => ({ id, label: item.label })),
    capabilities: buildCapabilities(health, videoHealth, avatarHealth, voiceHealth, transcriptionHealth),
  });
});

router.get("/usage", goodspeechAccess("read:goodspeech"), async (req, res) => {
  res.set("Cache-Control", "private, no-store, max-age=0");
  try {
    return res.json({
      success: true,
      data: await usageService.getUsage({ userId: req.user.id, context: req.tenantContext }),
    });
  } catch (error) {
    console.error("[GoodSpeech usage] snapshot failed:", error.message);
    return res.status(500).json({
      success: false,
      code: "GOODSPEECH_USAGE_UNAVAILABLE",
      message: "GoodSpeech usage is temporarily unavailable.",
    });
  }
});

router.get("/usage/preferences", goodspeechAccess("read:goodspeech"), async (req, res) => {
  res.set("Cache-Control", "private, no-store, max-age=0");
  try {
    return res.json({ success: true, data: await usageService.getPreferences({ userId: req.user.id, context: req.tenantContext }) });
  } catch (error) {
    console.error("[GoodSpeech usage] preferences failed:", error.message);
    return res.status(500).json({ success: false, code: "GOODSPEECH_USAGE_PREFERENCES_UNAVAILABLE", message: "GoodSpeech usage safeguards are temporarily unavailable." });
  }
});

router.patch("/usage/preferences", goodspeechAccess("write:goodspeech"), async (req, res) => {
  res.set("Cache-Control", "private, no-store, max-age=0");
  try {
    const data = await usageService.updatePreferences({ userId: req.user.id, context: req.tenantContext, payload: req.body });
    logAudit({
      userId: req.user.id,
      action: "goodspeech.usage.safeguards.update",
      entityType: "goodspeech_usage_preferences",
      entityId: req.user.id,
      ipAddress: req.ip,
      metadata: { requestBudget: data.requestBudget, characterBudget: data.characterBudget, warningPercent: data.warningPercent },
    }).catch(() => {});
    return res.json({ success: true, data });
  } catch (error) {
    const status = error.statusCode || 500;
    return res.status(status).json({ success: false, code: error.code || "GOODSPEECH_USAGE_PREFERENCES_FAILED", message: Number.isInteger(error.statusCode) ? error.message : "GoodSpeech could not save usage safeguards." });
  }
});

function sendAvatarError(res, error) {
  const status = error?.statusCode || 500;
  console.error("[GoodSpeech Avatar] request failed", {
    status,
    code: error?.code || "GOODSPEECH_AVATAR_ERROR",
  });
  return res.status(status).json({
    success: false,
    code: error?.code || "GOODSPEECH_AVATAR_ERROR",
    message: String(error?.code || "").startsWith("GOODSPEECH_AVATAR_")
      ? error.message
      : "The avatar request could not be completed.",
  });
}

router.get("/avatars/status", authRequired, async (_req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  return res.json({ success: true, ...(await avatarService.checkHealth()) });
});

router.post(
  "/avatars/render",
  authRequired,
  avatarLimiter,
  avatarUpload.fields([
    { name: "portrait", maxCount: 1 },
    { name: "audio", maxCount: 1 },
  ]),
  async (req, res) => {
    res.set("Cache-Control", "private, no-store, max-age=0");
    try {
      const upstream = await avatarService.renderAvatar(req.body, req.files || {});
      logAudit({
        userId: req.user.id,
        action: "goodspeech.avatar.render",
        entityType: "goodspeech_avatar_render",
        ipAddress: req.ip,
        metadata: {
          consent: "self",
          portraitBytes: req.files?.portrait?.[0]?.size || 0,
          audioBytes: req.files?.audio?.[0]?.size || 0,
        },
      }).catch(() => {});
      res.status(200);
      res.set("Content-Type", upstream.headers.get("content-type") || "video/mp4");
      const length = upstream.headers.get("content-length");
      if (length) res.set("Content-Length", length);
      return Readable.fromWeb(upstream.body).pipe(res);
    } catch (error) {
      return sendAvatarError(res, error);
    }
  },
);

function sendVideoError(res, error) {
  const status = error?.statusCode || 500;
  console.error("[GoodSpeech Video] request failed", {
    status,
    code: error?.code || "GOODSPEECH_VIDEO_ERROR",
  });
  return res.status(status).json({
    success: false,
    code: error?.code || "GOODSPEECH_VIDEO_ERROR",
    message: status >= 500 && !String(error?.code || "").startsWith("GOODSPEECH_VIDEO_")
      ? "The AI video request could not be completed."
      : error?.message || "The AI video request could not be completed.",
  });
}

router.get("/video/models", authRequired, async (_req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  const health = await videoService.checkHealth();
  return res.json({
    success: true,
    health,
    models: videoService.VIDEO_MODELS.map((model) => ({
      ...model,
      available: health.ready,
    })),
  });
});

router.post(
  "/video/jobs",
  authRequired,
  videoLimiter,
  videoUpload.fields([
    { name: "startFrame", maxCount: 1 },
    { name: "endFrame", maxCount: 1 },
  ]),
  async (req, res) => {
    res.set("Cache-Control", "no-store, max-age=0");
    try {
      const job = await videoService.createJob(req.body, req.files || {}, req.user.id);
      logAudit({
        userId: req.user.id,
        action: "goodspeech.video.generate",
        entityType: "goodspeech_video_job",
        entityId: job.jobId.slice(0, 80),
        ipAddress: req.ip,
        metadata: {
          model: job.model,
          mode: req.body.mode,
          duration: Number(req.body.duration),
          aspect: req.body.aspect,
        },
      }).catch(() => {});
      return res.status(202).json({ success: true, ...job });
    } catch (error) {
      return sendVideoError(res, error);
    }
  },
);

router.get("/video/jobs/:jobId", authRequired, async (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  try {
    return res.json({
      success: true,
      ...(await videoService.getJob(req.params.jobId, req.user.id)),
    });
  } catch (error) {
    return sendVideoError(res, error);
  }
});

router.get("/video/jobs/:jobId/content", authRequired, async (req, res) => {
  res.set("Cache-Control", "private, no-store, max-age=0");
  try {
    const upstream = await videoService.getContent(req.params.jobId, req.user.id);
    res.status(200);
    res.set("Content-Type", upstream.headers.get("content-type") || "video/mp4");
    const length = upstream.headers.get("content-length");
    if (length) res.set("Content-Length", length);
    return Readable.fromWeb(upstream.body).pipe(res);
  } catch (error) {
    return sendVideoError(res, error);
  }
});

router.post("/dubbing/translate", goodspeechAccess("write:goodspeech"), speechLimiter, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const { cues, source, target } = req.body || {};
  const language = /^[a-z]{2,3}$/;
  if (typeof source !== "string" || typeof target !== "string" ||
      !language.test(source) || !language.test(target) ||
      !Array.isArray(cues) || cues.length < 1 || cues.length > 8 ||
      cues.some((cue) => typeof cue !== "string" || !cue.trim() || cue.length > MAX_TEXT_LENGTH)) {
    return res.status(400).json({ message: "Provide up to eight timed cues and valid language codes." });
  }
  let endpoint;
  const argos = process.env.GOODSPEECH_TRANSLATION_ENGINE === "argos";
  const token = process.env.GOODSPEECH_TRANSLATION_API_KEY;
  try {
    endpoint = new URL(process.env.GOODSPEECH_TRANSLATION_URL || "");
    const localArgos = argos && endpoint.origin === "http://127.0.0.1:8883" &&
      endpoint.pathname === "/v1/translate" && !endpoint.search && !endpoint.hash;
    if ((!localArgos && endpoint.protocol !== "https:") || endpoint.username || endpoint.password || (argos && !token)) {
      throw new Error("Invalid endpoint");
    }
  } catch {
    return res.status(503).json({ message: "GoodBase translation is not configured." });
  }
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        Accept: "application/json", "Content-Type": "application/json",
        ...(argos ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(argos ? { texts: cues, source, target } : {
        q: cues, source, target, format: "text",
        ...(token ? { api_key: token } : {}),
      }),
    });
    if (!response.ok) throw new Error("Translation rejected");
    const payload = JSON.parse((await readAudioBytes(response, 128_000)).toString("utf8"));
    const result = argos ? payload.translations : payload.translatedText;
    if (!Array.isArray(result) || result.length !== cues.length ||
        result.some((cue) => typeof cue !== "string" || !cue.trim() || cue.length > MAX_TEXT_LENGTH)) {
      throw new Error("Invalid translation");
    }
    return res.json({ data: { cues: result } });
  } catch {
    return res.status(502).json({ message: "GoodBase could not translate these cues. Your draft was unchanged." });
  }
});

router.post("/speech", goodspeechAccess("write:goodspeech"), speechLimiter, renderSpeech);
router.post("/dubbing/speech", goodspeechAccess("write:goodspeech"), speechLimiter, renderSpeech);

async function renderSpeech(req, res) {
  res.set("Cache-Control", "no-store");
  const cueKey = req.path === "/dubbing/speech" ? req.body?.cueRequestKey : undefined;
  if (req.path === "/dubbing/speech" && (typeof cueKey !== "string" || !/^[a-f0-9]{64}$/.test(cueKey))) {
    return res.status(400).json({ code: "GOODSPEECH_CUE_KEY_INVALID", message: "Invalid dubbing cue key." });
  }
  res.set("Cache-Control", "no-store, max-age=0");
  res.set("Pragma", "no-cache");

  const validation = validatePayload(req.body);
  if (validation.error) {
    return res.status(validation.status || 400).json({
      success: false,
      code: validation.code || "GOODSPEECH_INVALID_REQUEST",
      message: validation.error,
    });
  }

  const provider = configuredProvider();
  if (!provider) {
    return res.status(503).json({
      success: false,
      code: "GOODSPEECH_NOT_CONFIGURED",
      message: "GoodSpeech's Kokoro engine is not configured.",
    });
  }

  const request = kokoroRequest(validation.value);
  let reservation;
  try {
    reservation = await usageService.reserveUsage({
      userId: req.user.id,
      context: req.tenantContext,
      characters: validation.value.text.length,
      cueRequest: cueKey ? {
        key: cueKey,
        hash: createHash("sha256").update(JSON.stringify(request.body)).digest("hex"),
      } : undefined,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "GOODSPEECH_USAGE_UNAVAILABLE",
      message: [409, 429].includes(error.statusCode) ? error.message : "GoodSpeech usage is temporarily unavailable.",
      usage: error.statusCode === 429 ? { metric: error.metric, current: error.current, limit: error.limit } : undefined,
    });
  }
  if (reservation.replayAudio) {
    return res.json({
      success: true,
      data: { audioBase64: reservation.replayAudio.toString("base64"), mimeType: "audio/wav", sampleRate: 24000, channels: 1 },
    });
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  const started = Date.now();

  try {
    const response = await fetch(provider.endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Accept: "audio/wav",
        Authorization: `Bearer ${provider.token}`,
        "Content-Type": "application/json",
        "X-GoodBase-Service": "GoodSpeech",
      },
      body: JSON.stringify(request.body),
    });

    if (!response.ok) {
      await response.arrayBuffer().catch(() => null);
      throw Object.assign(new Error("Speech provider rejected the request."), { status: response.status });
    }
    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    if (!contentType.startsWith("audio/") && contentType !== "application/octet-stream") {
      throw new Error("Speech provider returned an invalid content type.");
    }
    const contentLength = Number(response.headers.get("content-length") || 0);
    if (contentLength > MAX_AUDIO_BYTES) {
      throw Object.assign(new Error("Speech provider returned oversized audio."), { status: 502 });
    }
    const audioBytes = await readAudioBytes(response);
    const usage = await usageService.finishUsage({
      userId: req.user.id,
      reservation,
      audioBytes: audioBytes.length,
      latencyMs: Date.now() - started,
      success: true,
      replayAudio: cueKey && req.body?.allowCueReplay === true ? audioBytes : undefined,
      request: req,
    });

    logAudit({
      userId: req.user.id,
      action: "goodspeech.generate",
      entityType: "goodspeech_request",
      ipAddress: req.ip,
      metadata: {
        model: request.model,
        provider: "kokoro",
        voice: request.voice,
        language: request.language,
        textLength: validation.value.text.length,
        durationMs: Date.now() - started,
      },
    }).catch(() => {});

    await webhookService.emitEvent({
      type: "speech.completed",
      context: req.tenantContext,
      userId: req.user.id,
      data: {
        engine: "kokoro",
        model: request.model,
        voice: request.voice,
        language: request.language,
        characters: validation.value.text.length,
        audioBytes: audioBytes.length,
        latencyMs: Date.now() - started,
      },
    }).catch((error) => console.error("[GoodSpeech webhooks] speech event failed:", error.message));

    return res.json({
      success: true,
      data: {
        audioBase64: audioBytes.toString("base64"),
        mimeType: contentType.startsWith("audio/") ? contentType.split(";")[0] : "audio/wav",
        sampleRate: 24000,
        channels: 1,
        usage,
      },
    });
  } catch (error) {
    const timedOut = error?.name === "AbortError";
    console.error("[GoodSpeech] generation failed", {
      status: error?.status || 0,
      timedOut,
      durationMs: Date.now() - started,
    });
    await usageService.finishUsage({
      userId: req.user.id,
      reservation,
      audioBytes: 0,
      latencyMs: Date.now() - started,
      success: false,
      request: req,
    });
    return res.status(timedOut ? 504 : 502).json({
      success: false,
      code: timedOut ? "GOODSPEECH_TIMEOUT" : "GOODSPEECH_PROVIDER_ERROR",
      message: timedOut
        ? "Speech generation timed out. Try again."
        : "Speech generation is temporarily unavailable.",
    });
  } finally {
    clearTimeout(timeout);
  }
}

router.post("/speech/stream", goodspeechAccess("write:goodspeech"), speechLimiter, async (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  res.set("Pragma", "no-cache");

  const validation = validatePayload(req.body);
  if (validation.error) {
    return res.status(validation.status || 400).json({
      success: false,
      code: validation.code || "GOODSPEECH_INVALID_REQUEST",
      message: validation.error,
    });
  }
  const provider = configuredProvider();
  const endpoint = kokoroStreamEndpoint();
  if (!provider || !endpoint) {
    return res.status(503).json({
      success: false,
      code: "GOODSPEECH_NOT_CONFIGURED",
      message: "GoodSpeech's streaming engine is not configured.",
    });
  }

  let reservation;
  try {
    reservation = await usageService.reserveUsage({
      userId: req.user.id,
      context: req.tenantContext,
      characters: validation.value.text.length,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "GOODSPEECH_USAGE_UNAVAILABLE",
      message: error.statusCode === 429 ? error.message : "GoodSpeech usage is temporarily unavailable.",
      usage: error.statusCode === 429 ? { metric: error.metric, current: error.current, limit: error.limit } : undefined,
    });
  }

  const request = kokoroRequest(validation.value);
  request.body.response_format = "pcm_s16le";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  const started = Date.now();
  let completed = false;

  try {
    const upstream = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Accept: "audio/pcm",
        Authorization: `Bearer ${provider.token}`,
        "Content-Type": "application/json",
        "X-GoodBase-Service": "GoodSpeech",
      },
      body: JSON.stringify(request.body),
    });
    if (!upstream.ok || !upstream.body) {
      await upstream.arrayBuffer().catch(() => null);
      throw Object.assign(new Error("Speech provider rejected the streaming request."), { status: upstream.status });
    }
    const contentType = String(upstream.headers.get("content-type") || "").toLowerCase();
    if (!contentType.startsWith("audio/")) throw new Error("Speech provider returned an invalid streaming content type.");

    let total = 0;
    const bounded = new Transform({
      transform(chunk, _encoding, callback) {
        total += chunk.length;
        if (total > MAX_AUDIO_BYTES) {
          callback(Object.assign(new Error("Speech provider returned oversized audio."), { status: 502 }));
          return;
        }
        callback(null, chunk);
      },
    });
    res.status(200);
    res.set("Content-Type", "audio/pcm");
    res.set("X-GoodSpeech-Audio-Format", "pcm_s16le");
    res.set("X-GoodSpeech-Sample-Rate", "24000");
    res.set("X-GoodSpeech-Channels", "1");
    const firstByteMs = Date.now() - started;
    res.set("X-GoodSpeech-First-Byte-Ms", String(firstByteMs));
    res.flushHeaders();

    const complete = async (success) => {
      if (completed) return;
      completed = true;
      clearTimeout(timeout);
      await usageService.finishUsage({
        userId: req.user.id,
        reservation,
        audioBytes: total,
        latencyMs: Date.now() - started,
        firstByteMs,
        success,
        request: req,
      });
      if (success) {
        await webhookService.emitEvent({
          type: "speech.completed",
          context: req.tenantContext,
          userId: req.user.id,
          data: {
            engine: "kokoro-stream",
            model: request.model,
            voice: request.voice,
            language: request.language,
            characters: validation.value.text.length,
            audioBytes: total,
            latencyMs: Date.now() - started,
          },
        }).catch((error) => console.error("[GoodSpeech webhooks] stream event failed:", error.message));
      }
    };
    bounded.once("end", () => void complete(true));
    bounded.once("error", () => {
      controller.abort();
      void complete(false);
      if (!res.destroyed) res.destroy();
    });
    res.once("close", () => {
      if (!res.writableEnded) {
        controller.abort();
        void complete(false);
      }
    });
    return Readable.fromWeb(upstream.body).pipe(bounded).pipe(res);
  } catch (error) {
    clearTimeout(timeout);
    await usageService.finishUsage({
      userId: req.user.id,
      reservation,
      audioBytes: 0,
      latencyMs: Date.now() - started,
      success: false,
      request: req,
    });
    const timedOut = error?.name === "AbortError";
    return res.status(timedOut ? 504 : 502).json({
      success: false,
      code: timedOut ? "GOODSPEECH_TIMEOUT" : "GOODSPEECH_PROVIDER_ERROR",
      message: timedOut ? "Speech streaming timed out. Try again." : "Speech streaming is temporarily unavailable.",
    });
  }
});

module.exports = router;
module.exports.validatePayload = validatePayload;
module.exports.kokoroRequest = kokoroRequest;
module.exports.kokoroSpeed = kokoroSpeed;
module.exports.buildCapabilities = buildCapabilities;
module.exports.buildSystemReadiness = buildSystemReadiness;
module.exports.kokoroEndpoint = kokoroEndpoint;
module.exports.kokoroHealthEndpoint = kokoroHealthEndpoint;
module.exports.kokoroStreamEndpoint = kokoroStreamEndpoint;
module.exports.configuredProvider = configuredProvider;
module.exports.checkKokoroHealth = checkKokoroHealth;
module.exports.readAudioBytes = readAudioBytes;
module.exports.KOKORO_LANGUAGES = KOKORO_LANGUAGES;
