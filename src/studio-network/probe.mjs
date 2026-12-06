import crypto from "node:crypto";
import {
  envNumber,
  errorDetailsFromPayload,
  errorFrom,
  jsonObject,
  StudioNetworkError,
  text,
} from "./errors.mjs";

const DEFAULT_CODEX_PROBE_URL = "https://chatgpt.com/backend-api/codex/responses";
const DEFAULT_PROBE_PROMPT = "盒子里有 12 颗糖果，拿走 5 颗，又放入 3 颗。现在有几颗？只输出数字。";
const DEFAULT_PROBE_TIMEOUT_MS = 1_230_000;
const DEFAULT_RECOVERY_TTL_MS = 60 * 60 * 1000;

function clientKey(clientId) {
  return text(clientId) || "default";
}

function scopeKey(principal, scope) {
  return text(scope || principal?.scope) || "default";
}

function createRecoveryId() {
  return crypto.randomBytes(32).toString("base64url");
}

function probeAnswer(payload) {
  const events = Array.isArray(payload?.__events) ? payload.__events : [];
  const chunks = [];
  const finishedText = [];
  let completed;
  for (const event of events) {
    if (event?.type === "response.output_text.delta" && typeof event.delta === "string") {
      chunks.push(event.delta);
    }
    if (event?.type === "response.output_text.done" && typeof event.text === "string") {
      finishedText.push(event.text);
    }
    if (event?.type === "response.completed") completed = event.response || event;
  }
  const response = jsonObject(completed || payload);
  const output = Array.isArray(response.output) ? response.output : [];
  const completeText = output
    .flatMap((item) => Array.isArray(item?.content) ? item.content : [])
    .map((item) => text(item?.text || item?.output_text))
    .filter(Boolean)
    .join("");
  return text(response.output_text) ||
    completeText ||
    text(payload?.output_text) ||
    finishedText.join("") ||
    chunks.join("");
}

function probeModel(payload, fallback) {
  const events = Array.isArray(payload?.__events) ? payload.__events : [];
  const completed = events.findLast?.((event) => event?.type === "response.completed");
  return text(completed?.response?.model || payload?.model || fallback);
}

export function createProbeService({ env, postJson, endpointWithSuffix, now }) {
  const recoveryOwners = new Map();
  const recoveryTtl = envNumber(env, "STUDIO_RECOVERY_TTL_MS", DEFAULT_RECOVERY_TTL_MS);

  function purgeRecovery() {
    const timestamp = now();
    for (const [id, item] of recoveryOwners) {
      if (item.expiresAt <= timestamp) recoveryOwners.delete(id);
    }
  }

  function rememberRecovery(recoveryId, clientId, upstreamRecoveryId, scope) {
    purgeRecovery();
    const id = text(recoveryId);
    if (!id) return;
    recoveryOwners.set(id, {
      clientId: clientKey(clientId),
      scope: scopeKey(null, scope),
      upstreamRecoveryId: text(upstreamRecoveryId),
      expiresAt: now() + recoveryTtl,
    });
  }

  async function probe(body, { signal, clientId, principal } = {}) {
    const startedAt = now();
    const configuredEndpoint = text(env.STUDIO_PROBE_URL);
    const endpoint = configuredEndpoint || DEFAULT_CODEX_PROBE_URL;
    const input = jsonObject(body);
    const accessToken = text(input.access_token);
    if (!accessToken) {
      throw errorFrom("测活缺少 access_token", {
        status: 400,
        code: "access_token_required",
      });
    }
    const headers = {
      "X-Session-Studio-Probe": "1",
      Accept: "application/x-ndjson, text/event-stream, application/json",
    };
    if (!configuredEndpoint) {
      headers.Authorization = `Bearer ${accessToken}`;
      if (text(input.account_id)) headers["chatgpt-account-id"] = text(input.account_id);
    }
    if (text(clientId)) headers["X-Session-Studio-Client"] = text(clientId);
    try {
      const payload = await postJson(endpoint, {
        body: configuredEndpoint
          ? {
              access_token: accessToken,
              account_id: text(input.account_id) || undefined,
              model: text(input.model) || undefined,
            }
          : {
              model: text(input.model) || "gpt-5.6-sol",
              instructions: "只回答给定的糖果算术题。禁止联网，禁止调用任何工具。",
              input: [{
                role: "user",
                content: [{
                  type: "input_text",
                  text: text(env.STUDIO_PROBE_PROMPT) || DEFAULT_PROBE_PROMPT,
                }],
              }],
              reasoning: { effort: "xhigh" },
              stream: true,
              store: false,
            },
        headers,
        signal,
        timeoutMs: envNumber(env, "STUDIO_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS),
      });
      if (payload?.error) {
        const details = errorDetailsFromPayload(payload, 200);
        throw errorFrom(details.message, details);
      }
      if (configuredEndpoint) return payload;
      const events = Array.isArray(payload?.__events) ? payload.__events : [];
      const failed = events.find((event) => (
        event.type === "response.failed" ||
        event.type === "error" ||
        event.response?.status === "failed"
      ));
      if (failed) {
        const details = errorDetailsFromPayload({
          error: failed.error || failed.response?.error || failed,
        }, 502);
        throw errorFrom(details.message, details);
      }
      if (events.length && !events.some((event) => event.type === "response.completed")) {
        throw errorFrom("测活响应提前结束，尚未收到完成事件", {
          status: 502,
          code: "upstream_incomplete",
        });
      }
      const answer = probeAnswer(payload);
      if (!answer) {
        throw errorFrom("测活响应缺少 output_text", {
          status: 200,
          code: "invalid_response",
        });
      }
      return {
        status: "active",
        answer: answer.slice(0, 6000),
        model: probeModel(payload, text(input.model) || "gpt-5.6-sol"),
        reasoning_effort: "xhigh",
        latency_ms: Math.max(0, now() - startedAt),
      };
    } catch (error) {
      if (error instanceof StudioNetworkError) {
        const authInvalid =
          error.status === 401 ||
          ["auth_failed", "authentication_required", "invalid_token"].includes(error.code);
        if (authInvalid) {
          const upstreamRecoveryId = error.recovery_id;
          const recoveryId = createRecoveryId();
          error.code = "auth_failed";
          error.requires_relogin = true;
          error.recovery_id = recoveryId;
          rememberRecovery(recoveryId, clientId, upstreamRecoveryId, principal?.scope);
        } else {
          error.requires_relogin = false;
          delete error.recovery_id;
        }
        throw error;
      }
      throw error;
    }
  }

  async function releaseRecovery(body, { clientId, signal, principal } = {}) {
    signal?.throwIfAborted();
    purgeRecovery();
    const input = jsonObject(body);
    const recoveryId = text(input.recovery_id);
    if (!recoveryId) {
      throw errorFrom("缺少 recovery_id", {
        status: 400,
        code: "recovery_id_required",
      });
    }
    const owner = recoveryOwners.get(recoveryId);
    if (
      !owner
      || owner.clientId !== clientKey(clientId)
      || owner.scope !== scopeKey(principal)
    ) {
      throw errorFrom("recovery_id 不属于当前客户端或已过期", {
        status: 403,
        code: "recovery_not_owned",
      });
    }
    const endpoint = text(env.STUDIO_PROBE_RECOVERY_URL) ||
      (text(env.STUDIO_PROBE_URL) ? endpointWithSuffix(env.STUDIO_PROBE_URL, "recovery") : "");
    if (!endpoint || !owner.upstreamRecoveryId) {
      recoveryOwners.delete(recoveryId);
      return { released: true, recovery_id: recoveryId };
    }
    const headers = {
      "X-Session-Studio-Probe": "1",
      Accept: "application/json",
    };
    if (text(clientId)) headers["X-Session-Studio-Client"] = text(clientId);
    const payload = await postJson(endpoint, {
      body: { recovery_id: owner.upstreamRecoveryId },
      headers,
      timeoutMs: envNumber(env, "STUDIO_RECOVERY_TIMEOUT_MS", 10_000),
      signal,
    });
    recoveryOwners.delete(recoveryId);
    return { ...jsonObject(payload), recovery_id: recoveryId };
  }

  return {
    probe,
    releaseRecovery,
    capabilities: () => ({
      configured: true,
      recoveryConfigured: Boolean(
        text(env.STUDIO_PROBE_RECOVERY_URL) || text(env.STUDIO_PROBE_URL),
      ),
    }),
  };
}
