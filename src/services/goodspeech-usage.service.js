"use strict";

const crypto = require("node:crypto");
const database = require("../config/database");

const DEFAULT_REQUEST_LIMIT = 1_000;
const DEFAULT_CHARACTER_LIMIT = 200_000;

function positiveLimit(value, fallback) {
  const parsed = Number.parseInt(String(value || ""), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function limits() {
  return {
    requests: positiveLimit(process.env.GOODSPEECH_MONTHLY_REQUEST_LIMIT, DEFAULT_REQUEST_LIMIT),
    characters: positiveLimit(process.env.GOODSPEECH_MONTHLY_CHARACTER_LIMIT, DEFAULT_CHARACTER_LIMIT),
  };
}

function preferenceRecord(row, configured = limits()) {
  return {
    requestBudget: Math.min(configured.requests, positiveLimit(row?.request_budget, configured.requests)),
    characterBudget: Math.min(configured.characters, positiveLimit(row?.character_budget, configured.characters)),
    warningPercent: Math.min(95, Math.max(50, Number.parseInt(String(row?.warning_percent || 80), 10) || 80)),
    maximums: configured,
  };
}

async function getPreferences({ userId, context }) {
  const currentScope = scope(context);
  const result = await database.query(
    `SELECT * FROM goodspeech_usage_preferences
     WHERE organization_id = $1 AND owner_user_id = $2::uuid LIMIT 1`,
    [currentScope.organizationId, userId],
  );
  return preferenceRecord(result.rows[0]);
}

async function updatePreferences({ userId, context, payload }) {
  const configured = limits();
  const requestBudget = positiveLimit(payload?.requestBudget, 0);
  const characterBudget = positiveLimit(payload?.characterBudget, 0);
  const warningPercent = Number.parseInt(String(payload?.warningPercent || ""), 10);
  if (!requestBudget || requestBudget > configured.requests) {
    throw Object.assign(new Error(`Request budget must be between 1 and ${configured.requests.toLocaleString()}.`), { statusCode: 400, code: "GOODSPEECH_REQUEST_BUDGET_INVALID" });
  }
  if (!characterBudget || characterBudget > configured.characters) {
    throw Object.assign(new Error(`Character budget must be between 1 and ${configured.characters.toLocaleString()}.`), { statusCode: 400, code: "GOODSPEECH_CHARACTER_BUDGET_INVALID" });
  }
  if (!Number.isInteger(warningPercent) || warningPercent < 50 || warningPercent > 95) {
    throw Object.assign(new Error("Warning threshold must be between 50 and 95 percent."), { statusCode: 400, code: "GOODSPEECH_WARNING_THRESHOLD_INVALID" });
  }
  const currentScope = scope(context);
  const client = await database.pool.connect();
  try {
    await client.query("BEGIN");
    const saved = await client.query(
      `INSERT INTO goodspeech_usage_preferences (
         organization_id, project_id, environment_id, owner_user_id,
         request_budget, character_budget, warning_percent
       ) VALUES ($1,$2,$3,$4::uuid,$5,$6,$7)
       ON CONFLICT (organization_id, owner_user_id) DO UPDATE SET
         project_id = COALESCE(EXCLUDED.project_id, goodspeech_usage_preferences.project_id),
         environment_id = COALESCE(EXCLUDED.environment_id, goodspeech_usage_preferences.environment_id),
         request_budget = EXCLUDED.request_budget,
         character_budget = EXCLUDED.character_budget,
         warning_percent = EXCLUDED.warning_percent,
         updated_at = NOW()
       RETURNING *`,
      [currentScope.organizationId, currentScope.projectId, currentScope.environmentId, userId,
        requestBudget, characterBudget, warningPercent],
    );
    await client.query(
      `UPDATE goodspeech_monthly_usage SET request_limit = $4, character_limit = $5, updated_at = NOW()
       WHERE organization_id = $1 AND user_id = $2::uuid AND period_start = $3::date`,
      [currentScope.organizationId, userId, periodBounds().start, requestBudget, characterBudget],
    );
    await client.query("COMMIT");
    return preferenceRecord(saved.rows[0], configured);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function periodBounds(now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return {
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
  };
}

function scope(context = {}) {
  return {
    organizationId: String(context.organizationId || "org_goodos"),
    projectId: context.projectId ? String(context.projectId) : null,
    environmentId: context.environmentId ? String(context.environmentId) : null,
  };
}

function quotaError(message, current, limit, metric) {
  const error = new Error(message);
  error.statusCode = 429;
  error.code = "GOODSPEECH_QUOTA_EXCEEDED";
  error.metric = metric;
  error.current = current;
  error.limit = limit;
  return error;
}

function dateOnly(value, fallback) {
  if (value instanceof Date && Number.isFinite(value.valueOf())) {
    return value.toISOString().slice(0, 10);
  }
  const match = String(value || "").match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : fallback;
}

function usageSnapshot(row, configuredLimits = limits(), bounds = periodBounds(), warningPercent = 80) {
  const requests = Number(row?.request_count || 0);
  const characters = Number(row?.text_characters || 0);
  const successes = Number(row?.successful_count || 0);
  const failures = Number(row?.failed_count || 0);
  const audioBytes = Number(row?.audio_bytes || 0);
  const latencyTotal = Number(row?.latency_ms_total || 0);
  const requestLimit = Math.min(configuredLimits.requests, Number(row?.request_limit || configuredLimits.requests));
  const characterLimit = Math.min(configuredLimits.characters, Number(row?.character_limit || configuredLimits.characters));
  const requestPercent = Math.min(100, Math.round((requests / requestLimit) * 100));
  const characterPercent = Math.min(100, Math.round((characters / characterLimit) * 100));
  return {
    period: {
      start: dateOnly(row?.period_start, bounds.start),
      end: dateOnly(row?.period_end, bounds.end),
      timezone: "UTC",
    },
    usage: {
      requests,
      successfulRequests: successes,
      failedRequests: failures,
      characters,
      audioBytes,
      averageLatencyMs: successes > 0 ? Math.round(latencyTotal / successes) : null,
    },
    limits: {
      requests: requestLimit,
      characters: characterLimit,
    },
    remaining: {
      requests: Math.max(0, requestLimit - requests),
      characters: Math.max(0, characterLimit - characters),
    },
    percentUsed: {
      requests: requestPercent,
      characters: characterPercent,
    },
    safeguards: {
      warningPercent,
      warning: requestPercent >= warningPercent || characterPercent >= warningPercent,
      exhausted: requests >= requestLimit || characters >= characterLimit,
    },
    pricing: {
      status: "included_beta",
      currency: "USD",
      amountDueCents: 0,
      message: "GoodSpeech synthesis is included during beta; monthly safeguards still apply.",
    },
  };
}

async function getUsage({ userId, context }) {
  const preferences = await getPreferences({ userId, context });
  const configuredLimits = { requests: preferences.requestBudget, characters: preferences.characterBudget };
  const bounds = periodBounds();
  const currentScope = scope(context);
  const result = await database.query(
    `SELECT * FROM goodspeech_monthly_usage
     WHERE organization_id = $1 AND user_id = $2::uuid AND period_start = $3::date
     LIMIT 1`,
    [currentScope.organizationId, userId, bounds.start],
  );
  return usageSnapshot(result.rows[0], configuredLimits, bounds, preferences.warningPercent);
}

async function reserveUsage({ userId, context, characters, cueRequest }) {
  const quantity = Number(characters);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 2_000) {
    throw Object.assign(new Error("A valid synthesis character count is required."), {
      statusCode: 400,
      code: "GOODSPEECH_USAGE_INVALID",
    });
  }

  const preferences = await getPreferences({ userId, context });
  const configuredLimits = { requests: preferences.requestBudget, characters: preferences.characterBudget };
  const bounds = periodBounds();
  const currentScope = scope(context);
  const client = await database.pool.connect();
  try {
    await client.query("BEGIN");
    if (cueRequest) {
      const values = [currentScope.organizationId, userId, cueRequest.key];
      const claimed = await client.query(
        `INSERT INTO goodspeech_cue_requests (organization_id, user_id, request_key, request_hash)
         VALUES ($1,$2::uuid,$3,$4) ON CONFLICT DO NOTHING RETURNING request_key`,
        [...values, cueRequest.hash],
      );
      if (!claimed.rows.length) {
        const existing = await client.query(
          `SELECT cue.request_hash, cue.completed,
                  CASE WHEN cue.replay_until > NOW() AND NOT privacy.zero_retention
                       AND privacy.generation_retention_days > 0 THEN cue.replay_audio END AS replay_audio
           FROM goodspeech_cue_requests cue
           LEFT JOIN goodspeech_privacy_settings privacy
             ON privacy.organization_id = cue.organization_id AND privacy.owner_user_id = cue.user_id
           WHERE cue.organization_id = $1 AND cue.user_id = $2::uuid AND cue.request_key = $3`, values,
        );
        const row = existing.rows[0];
        const mismatch = row?.request_hash !== cueRequest.hash;
        if (!mismatch && row.completed && row.replay_audio?.length) {
          await client.query("COMMIT");
          return { replayAudio: row.replay_audio };
        }
        throw Object.assign(new Error(mismatch ? "This cue request key belongs to different speech."
          : row.completed ? "This cue was already rendered. GoodBase did not reserve usage again."
          : "This cue request is still pending. GoodBase did not reserve usage again."), {
          statusCode: 409,
          code: mismatch ? "GOODSPEECH_CUE_CONFLICT" : row.completed ? "GOODSPEECH_CUE_COMPLETED" : "GOODSPEECH_CUE_PENDING",
        });
      }
    }
    await client.query(
      `INSERT INTO goodspeech_monthly_usage (
         organization_id, project_id, environment_id, user_id, period_start, period_end,
         request_limit, character_limit
       ) VALUES ($1,$2,$3,$4::uuid,$5::date,$6::date,$7,$8)
       ON CONFLICT (organization_id, user_id, period_start) DO UPDATE SET
         request_limit = EXCLUDED.request_limit,
         character_limit = EXCLUDED.character_limit,
         updated_at = NOW()`,
      [currentScope.organizationId, currentScope.projectId, currentScope.environmentId, userId,
        bounds.start, bounds.end, configuredLimits.requests, configuredLimits.characters],
    );
    const locked = await client.query(
      `SELECT * FROM goodspeech_monthly_usage
       WHERE organization_id = $1 AND user_id = $2::uuid AND period_start = $3::date
       FOR UPDATE`,
      [currentScope.organizationId, userId, bounds.start],
    );
    const row = locked.rows[0];
    const requestLimit = Number(row.request_limit || configuredLimits.requests);
    const characterLimit = Number(row.character_limit || configuredLimits.characters);
    const currentRequests = Number(row.request_count || 0);
    const currentCharacters = Number(row.text_characters || 0);
    if (currentRequests + 1 > requestLimit) {
      throw quotaError("Your monthly GoodSpeech generation limit has been reached.", currentRequests, requestLimit, "requests");
    }
    if (currentCharacters + quantity > characterLimit) {
      throw quotaError("Your monthly GoodSpeech character limit has been reached.", currentCharacters, characterLimit, "characters");
    }
    const updated = await client.query(
      `UPDATE goodspeech_monthly_usage
       SET request_count = request_count + 1,
           text_characters = text_characters + $4,
           project_id = COALESCE($5, project_id),
           environment_id = COALESCE($6, environment_id),
           updated_at = NOW()
       WHERE organization_id = $1 AND user_id = $2::uuid AND period_start = $3::date
       RETURNING *`,
      [currentScope.organizationId, userId, bounds.start, quantity, currentScope.projectId, currentScope.environmentId],
    );
    await client.query("COMMIT");
    return {
      reservationId: `gsr_${crypto.randomUUID().replace(/-/g, "")}`,
      cueRequestKey: cueRequest?.key,
      characters: quantity,
      warningPercent: preferences.warningPercent,
      scope: currentScope,
      period: bounds,
      snapshot: usageSnapshot(updated.rows[0], configuredLimits, bounds, preferences.warningPercent),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function finishUsage({ userId, reservation, audioBytes, latencyMs, firstByteMs, success, request, replayAudio }) {
  const bytes = Math.max(0, Math.round(Number(audioBytes) || 0));
  const latency = Math.max(0, Math.round(Number(latencyMs) || 0));
  const firstAudio = Math.max(0, Math.round(Number(firstByteMs) || latency));
  const { organizationId, projectId, environmentId } = reservation.scope;
  const client = await database.pool.connect();
  try {
    await client.query("BEGIN");
    if (reservation.cueRequestKey) {
      const values = [organizationId, userId, reservation.cueRequestKey];
      let retainedAudio = null;
      if (success && replayAudio?.length) {
        const privacy = await client.query(
          `SELECT zero_retention, generation_retention_days FROM goodspeech_privacy_settings
           WHERE organization_id = $1 AND owner_user_id = $2::uuid FOR SHARE`, values.slice(0, 2),
        );
        const policy = privacy.rows[0];
        if (policy && !policy.zero_retention && Number(policy.generation_retention_days) > 0) retainedAudio = replayAudio;
      }
      const claim = await client.query(success
        ? `UPDATE goodspeech_cue_requests SET completed = true, replay_audio = $4::bytea,
             replay_until = CASE WHEN $4::bytea IS NOT NULL THEN NOW() + INTERVAL '15 minutes' END
           WHERE organization_id = $1 AND user_id = $2::uuid AND request_key = $3 AND completed = false RETURNING request_key`
        : `DELETE FROM goodspeech_cue_requests
           WHERE organization_id = $1 AND user_id = $2::uuid AND request_key = $3 AND completed = false RETURNING request_key`,
      success ? [...values, retainedAudio] : values);
      if (!claim.rows.length) {
        await client.query("ROLLBACK");
        return null;
      }
    }
    const updated = success
      ? await client.query(
        `UPDATE goodspeech_monthly_usage
         SET successful_count = successful_count + 1,
             audio_bytes = audio_bytes + $4,
             latency_ms_total = latency_ms_total + $5,
             updated_at = NOW()
         WHERE organization_id = $1 AND user_id = $2::uuid AND period_start = $3::date
         RETURNING *`,
        [organizationId, userId, reservation.period.start, bytes, latency],
      )
      : await client.query(
        `UPDATE goodspeech_monthly_usage
         SET request_count = GREATEST(0, request_count - 1),
             text_characters = GREATEST(0, text_characters - $4),
             failed_count = failed_count + 1,
             updated_at = NOW()
         WHERE organization_id = $1 AND user_id = $2::uuid AND period_start = $3::date
         RETURNING *`,
        [organizationId, userId, reservation.period.start, reservation.characters],
      );

    if (success) {
      const eventId = `usageevt_${crypto.randomUUID().replace(/-/g, "")}`;
      const route = String(request?.originalUrl || "/api/goodspeech/v1/speech").split("?")[0].slice(0, 500);
      const metadata = JSON.stringify({
        reservationId: reservation.reservationId,
        audioBytes: bytes,
        latencyMs: latency,
        firstByteMs: firstAudio,
      });
      await client.query(
        `INSERT INTO backend_usage_events (
           id, metric_key, category, source, quantity, unit, user_id,
           organization_id, project_id, environment_id, route, method, status_code, metadata_json
         ) VALUES ($1,'goodspeech.characters.monthly','ai-speech','goodspeech',$2,'characters',$3::uuid,$4,$5,$6,$7,'POST',200,$8::jsonb)`,
        [eventId, reservation.characters, userId, organizationId, projectId, environmentId, route, metadata],
      );
      await client.query(
        `INSERT INTO backend_meter_events (
           id, metric_key, meter_name, quantity, unit, billable,
           organization_id, project_id, environment_id, usage_event_id, metadata_json
         ) VALUES ($1,'goodspeech.characters.monthly','goodspeech_characters',$2,'characters',false,$3,$4,$5,$6,$7::jsonb)`,
        [`meter_${crypto.randomUUID().replace(/-/g, "")}`, reservation.characters, organizationId,
          projectId, environmentId, eventId, metadata],
      );
    }
    await client.query("COMMIT");
    return usageSnapshot(
      updated.rows[0],
      undefined,
      reservation.period,
      reservation.warningPercent,
    );
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[GoodSpeech usage] completion failed:", error.message);
    return null;
  } finally {
    client.release();
  }
}

module.exports = {
  DEFAULT_REQUEST_LIMIT,
  DEFAULT_CHARACTER_LIMIT,
  limits,
  periodBounds,
  dateOnly,
  usageSnapshot,
  getUsage,
  reserveUsage,
  finishUsage,
  getPreferences,
  preferenceRecord,
  updatePreferences,
};
