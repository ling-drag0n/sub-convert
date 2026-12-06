import { createHttpTransport } from "./studio-network/http.mjs";
import { createMfaService } from "./studio-network/mfa.mjs";
import { createOAuthService } from "./studio-network/oauth.mjs";
import { createProbeService } from "./studio-network/probe.mjs";
import { StudioNetworkError, text } from "./studio-network/errors.mjs";

export function createStudioNetwork({
  env = process.env,
  fetchImpl = globalThis.fetch,
  loadMfaSecret = async () => null,
  now = Date.now,
  access,
  admission,
} = {}) {
  if (!access || typeof access.require !== "function") {
    throw new TypeError("studio network requires access.require");
  }
  if (!admission || typeof admission.run !== "function") {
    throw new TypeError("studio network requires admission.run");
  }
  const http = createHttpTransport({ fetchImpl });
  const oauth = createOAuthService({
    env,
    postJson: http.postJson,
  });
  const mfa = createMfaService({
    env,
    postJson: http.postJson,
    endpointWithSuffix: http.endpointWithSuffix,
    loadMfaSecret,
    now,
  });
  const probe = createProbeService({
    env,
    postJson: http.postJson,
    endpointWithSuffix: http.endpointWithSuffix,
    now,
  });

  async function runNetwork(module, principal, signal, operation) {
    access.require(principal, module);
    return admission.run({
      principal,
      module,
      signal,
      operation,
    });
  }

  function capabilities() {
    return {
      refresh: {
        providers: ["openai", "anthropic"],
        openaiConfigured: Boolean(
          text(env.STUDIO_OPENAI_TOKEN_URL) ||
            "https://auth.openai.com/oauth/token",
        ),
        anthropicConfigured: Boolean(text(env.STUDIO_ANTHROPIC_TOKEN_URL)),
      },
      mfa: {
        local: true,
        upstreamConfigured: Boolean(text(env.STUDIO_MFA_UPSTREAM_URL)),
      },
      probe: probe.capabilities(),
    };
  }

  return {
    refresh: (body, { signal, principal } = {}) =>
      runNetwork("token_refresh", principal, signal, (innerSignal) =>
        oauth.refresh(body, { signal: innerSignal, principal })),
    lookup: (body, { signal, principal } = {}) =>
      runNetwork("online_mfa", principal, signal, (innerSignal) =>
        mfa.lookup(body, { signal: innerSignal, principal })),
    probe: (body, { signal, clientId, principal } = {}) =>
      runNetwork("probe", principal, signal, (innerSignal) =>
        probe.probe(body, { signal: innerSignal, clientId, principal })),
    releaseRecovery: (body, { signal, clientId, principal } = {}) =>
      runNetwork("probe", principal, signal, (innerSignal) =>
        probe.releaseRecovery(body, { signal: innerSignal, clientId, principal })),
    capabilities,
  };
}

export { StudioNetworkError };
