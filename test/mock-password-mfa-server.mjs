#!/usr/bin/env node
import crypto from "node:crypto";
import http from "node:http";

const port = Number(process.argv[2] || 4494);
const base = `http://127.0.0.1:${port}`;
const factorId = "0123456789abcdef0123456789abcdef";
const password = "local-test-password";
const totpSecret = "JBSWY3DPEHPK3PXP";
const organizationWorkspaceId = "workspace-organization";
const personalWorkspaceId = "workspace-personal";
const workspaceSwitchWorkspaces = [
  { id: "workspace-switch-team", name: "Switch Team", kind: "team" },
  { id: "workspace-switch-organization", name: "Switch Organization", kind: "organization" },
  { id: "workspace-switch-personal", name: "Switch Personal", kind: "personal" },
];
const workspaceSwitchEmails = new Set([
  "workspace-switch@example.test",
  "workspace-switch-token-mismatch@example.test",
  "workspace-switch-direct@example.test",
]);
let chatgptWorkspaceSelected = false;
let chatgptLoginComplete = false;
let workspaceSelectionCount = 0;
let selectedWorkspaceId = "";
let selectedEmail = "mfa-test@example.com";
let totpEnabled = false;
let passwordVerifySentinelCount = 0;
let mfaIssueCount = 0;
let oauthTokenIssueCount = 0;
let codexState = "";
const requestEvents = [];
let loginSession = "";
let authorizationFlow = "";
let webBootstrapRequestCount = 0;

function codexCallback() {
  const callback = new URL("http://localhost:1455/auth/callback");
  callback.searchParams.set("code", "mock-code");
  callback.searchParams.set("state", codexState);
  return callback.href;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", base);
  const body = await readBody(req);

  if (req.method === "GET" && url.pathname === "/" && url.searchParams.get("action") === "enable") {
    res.setHeader("set-cookie", [
      "__Secure-next-auth.session-token=mock-session; Path=/",
    ]);
    return sendText(res, 200, '<html><script>window.__INITIAL_STATE__={"accessToken":"mock-chatgpt-access-token-1234567890"}</script></html>', "text/html");
  }
  if (req.method === "GET" && url.pathname === "/") {
    res.setHeader("set-cookie", [
      "__Host-next-auth.csrf-token=mock-csrf; Path=/",
      "__Secure-next-auth.session-token=mock-session; Path=/",
    ]);
    return sendText(res, 200, "ok");
  }
  if (req.method === "GET" && url.pathname === "/api/auth/providers") {
    webBootstrapRequestCount += 1;
    return sendJson(res, 200, {});
  }
  if (req.method === "GET" && url.pathname === "/api/auth/csrf") {
    webBootstrapRequestCount += 1;
    return sendJson(res, 200, { csrfToken: "mock-csrf" });
  }
  if (req.method === "GET" && url.pathname === "/__test/state") {
    return sendJson(res, 200, {
      chatgptLoginComplete,
      chatgptWorkspaceSelected,
      workspaceSelectionCount,
      selectedWorkspaceId,
      passwordVerifySentinelCount,
      webBootstrapRequestCount,
      requestEvents: requestEvents.slice(),
    });
  }
  if (req.method === "POST" && url.pathname === "/api/auth/signin/openai") {
    webBootstrapRequestCount += 1;
    initializeLogin({
      email: url.searchParams.get("login_hint") || selectedEmail,
      flow: "web",
      connection: url.searchParams.get("connection") || "",
      reauth: url.searchParams.get("reauth") || "",
      deviceId: url.searchParams.get("ext-oai-did") || "",
    });
    res.setHeader("set-cookie", [
      `fixture-login-session=${loginSession}; Path=/`,
      `oai-did=${url.searchParams.get("ext-oai-did")}; Path=/`,
    ]);
    let mode = "password";
    if (selectedEmail === "password-first@example.com") {
      mode = url.searchParams.get("connection") === "password" ? "password" : "email";
    } else if (selectedEmail === "email-mfa@example.com"
      || selectedEmail === "email-only@example.com"
      || selectedEmail === "forced-email@example.com"
      || selectedEmail === "password-not-supported@example.com"
      || selectedEmail === "password-route-404@example.com"
      || selectedEmail === "password-route-405@example.com"
      || selectedEmail === "password-unavailable-with-factor@example.com"
      || selectedEmail === "identify-callback@example.com") {
      mode = "email";
    } else if (selectedEmail === "password-link@example.com") {
      mode = "email-with-password-link";
    }
    return sendJson(res, 200, { url: `${base}/api/accounts/authorize?mode=${mode}` });
  }
  if (req.method === "GET" && url.pathname === "/api/accounts/authorize") {
    const mode = url.searchParams.get("mode");
    if (mode === "email" || mode === "email-with-password-link") {
      const suffix = mode === "email-with-password-link" ? "?password_link=1" : "";
      return redirect(res, `${base}/email-verification${suffix}`);
    }
    return redirect(res, `${base}/log-in/password`);
  }
  if (req.method === "GET" && url.pathname === "/log-in/password") {
    const link = selectedEmail === "password-page-alternative@example.com"
      ? '<a href="/email-verification">Use email code</a>' : "";
    return sendText(res, 200, `<html><title>Enter password</title>${link}</html>`, "text/html");
  }
  if (req.method === "GET" && url.pathname === "/email-verification") {
    const passwordLink = url.searchParams.get("password_link") === "1";
    const link = passwordLink
      ? `<a href="${base}/log-in/password?from=email">Use password</a>`
      : "";
    return sendText(res, 200, `<html><title>Check inbox</title>${link}</html>`, "text/html");
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/authorize/continue") {
    const payload = parseJson(body);
    const username = payload.username;
    const accepted = hasSentinelFlow(req, "authorize_continue")
      && Object.keys(payload).length === 1
      && username?.kind === "email"
      && username?.value === selectedEmail;
    recordFlowEvent(req, "identify", { accepted });
    if (!accepted) {
      return sendJson(res, 400, { error: { message: "invalid identify payload" } });
    }
    if (selectedEmail === "identify-callback@example.com") {
      if (authorizationFlow === "oauth") {
        return sendJson(res, 200, {
          continue_url: codexCallback(),
          page: { type: "external_url" },
        });
      }
      return sendJson(res, 200, {
        continue_url: `${base}/api/auth/callback/openai?code=identify-code&state=identify-state`,
        page: { type: "external_url" },
      });
    }
    if (authorizationFlow === "oauth" && selectedEmail === "direct-codex-callback@example.com") {
      return sendJson(res, 200, {
        continue_url: codexCallback(),
        page: { type: "external_url" },
      });
    }
    if (authorizationFlow === "oauth"
      && ["email-mfa@example.com", "email-only@example.com"].includes(selectedEmail)) {
      return sendJson(res, 200, {
        continue_url: `${base}/email-verification`,
        page: { type: "email_verification" },
      });
    }
    if (selectedEmail === "password-unavailable-with-factor@example.com") {
      if (authorizationFlow === "oauth") {
        return sendJson(res, 200, {
          continue_url: `${base}/log-in/password`,
          page: { type: "password" },
        });
      }
      return sendJson(res, 200, {
        continue_url: `${base}/email-verification`,
        page: { type: "email_verification" },
        "oai-client-auth-session": mfaSession(),
      });
    }
    return sendJson(res, 200, {
      continue_url: `${base}/log-in/password`,
      page: { type: "password" },
    });
  }
  if (req.method === "POST" && url.pathname === "/backend-api/sentinel/req") {
    const payload = parseJson(body);
    if (!["password_verify", "authorize_continue"].includes(payload.flow)
      || typeof payload.id !== "string" || !payload.id) {
      return sendJson(res, 400, { error: { message: "invalid sentinel request" } });
    }
    passwordVerifySentinelCount += 1;
    return sendJson(res, 200, {
      token: "mock-password-verify-challenge",
      proofofwork: { required: false },
      turnstile: { required: false },
    });
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/password/verify") {
    const payload = parseJson(body);
    const accepted = hasPasswordVerifySentinel(req) && payload.password === password
      && Object.keys(payload).length === 1;
    recordVerification(req, "password_verify", accepted
      && !/^password-(?:fallback|not-supported|unavailable-with-factor|route-|status-|security-check|cross-origin|structured-error|page-alternative|invalid-credentials|passwordless-required)/.test(selectedEmail));
    const statusFailure = /^password-status-(409|429|503)-([a-z_]+)@/.exec(selectedEmail);
    if (statusFailure) {
      return sendJson(res, Number(statusFailure[1]), {
        error: {
          message: "authentication step failed",
          code: statusFailure[2],
        },
        continue_url: `${base}/email-verification`,
      });
    }
    if (selectedEmail === "password-security-check@example.com") {
      res.setHeader("cf-mitigated", "challenge");
      return sendText(res, 403, "<html>Just a moment</html>", "text/html");
    }
    if (selectedEmail === "password-cross-origin@example.com") {
      return sendJson(res, 401, {
        error: { message: "invalid password" },
        continue_url: "http://127.0.0.1:1/email-verification",
      });
    }
    if (selectedEmail === "password-structured-error@example.com") {
      return sendJson(res, 400, {
        error: { message: "fixture ".repeat(80), code: "password_not_supported" },
        continue_url: `${base}/email-verification`,
      });
    }
    if (selectedEmail === "password-page-alternative@example.com") {
      return sendJson(res, 400, {
        error: { message: "password route is unavailable", code: "password_not_supported" },
        continue_url: `${base}/email-verification`,
      });
    }
    if (["password-fallback@example.com", "password-not-supported@example.com"].includes(selectedEmail)) {
      return sendJson(res, 400, {
        error: { message: "password route is unavailable", code: "password_not_supported" },
        continue_url: `${base}/email-verification`,
        page: { type: "email_verification" },
      });
    }
    if (selectedEmail === "password-unavailable-with-factor@example.com") {
      if (authorizationFlow === "oauth") {
        return sendJson(res, 400, {
          error: { code: "password_not_supported" },
          continue_url: `${base}/mfa-challenge/${factorId}`,
          page: { type: "mfa_challenge" },
          "oai-client-auth-session": mfaSession(),
        });
      }
      return sendJson(res, 400, {
        error: { code: "password_not_supported" },
      });
    }
    if (selectedEmail === "password-route-404@example.com") {
      return sendJson(res, 404, {
        error: { message: "password route not found", code: "password_not_supported" },
        continue_url: `${base}/email-verification`,
      });
    }
    if (selectedEmail === "password-route-405@example.com") {
      return sendJson(res, 405, {
        error: { message: "password route not allowed", code: "password_not_supported" },
        continue_url: `${base}/email-verification`,
      });
    }
    if (selectedEmail === "password-invalid-credentials@example.com") {
      return sendJson(res, 401, {
        error: { message: "invalid credentials", code: "invalid_credentials" },
        continue_url: `${base}/email-verification`,
      });
    }
    if (selectedEmail === "passwordless-required@example.com") {
      return sendJson(res, 200, {
        error: { message: "passwordless route required", code: "passwordless_required" },
        continue_url: `${base}/email-verification`,
        page: { type: "email_verification" },
      });
    }
    if (!accepted) {
      return sendJson(res, 401, { error: { message: "invalid password" } });
    }
    if (selectedEmail === "password-external-mfa@example.com") {
      return sendJson(res, 200, {
        ...mfaPayload(),
        continue_url: `http://127.0.0.1:1/mfa-challenge/${factorId}`,
      });
    }
    if (selectedEmail === "password-email-after-success@example.com") {
      return sendJson(res, 200, {
        continue_url: `${base}/email-verification`,
        page: { type: "email_verification" },
      });
    }
    if (selectedEmail === "password-email-with-factor@example.com") {
      return sendJson(res, 200, {
        page: {
          type: "email_verification",
          payload: { factors: [{ factor_type: "totp", id: factorId }] },
        },
      });
    }
    if (selectedEmail === "password-email-cookie-factor@example.com"
      || selectedEmail === "password-email-minimized-factor@example.com") {
      const cookieName = selectedEmail === "password-email-cookie-factor@example.com"
        ? "oai-client-auth-session" : "auth-session-minimized";
      const encoded = Buffer.from(JSON.stringify(mfaSession())).toString("base64url");
      res.setHeader("set-cookie", `${cookieName}=${encoded}.fixture-signature; Path=/`);
      return sendJson(res, 200, {
        continue_url: `${base}/email-verification`,
        page: { type: "email_verification" },
      });
    }
    if (selectedEmail === "totp-optional-then-mandatory@example.com") {
      return sendJson(res, 200, {
        continue_url: `${base}/email-verification`,
        page: { type: "email_verification" },
        "oai-client-auth-session": mfaSession(),
      });
    }
    if (/^password-email-dump-/.test(selectedEmail)) {
      return sendJson(res, 200, {
        continue_url: `${base}/email-verification`,
        page: { type: "email_verification" },
      });
    }
    if (["totp-email-fallback@example.com", "totp-issue-alternative@example.com",
      "totp-issue-rejected@example.com"].includes(selectedEmail)) {
      return sendJson(res, 200, {
        continue_url: `${base}/email-verification`,
        page: { type: "email_verification" },
        "oai-client-auth-session": mfaSession(),
      });
    }
    if (selectedEmail === "mfa-state-verified@example.com") {
      return sendJson(res, 200, {
        ...mfaPayload(),
        mfa_verified: true,
      });
    }
    if (selectedEmail === "totp-state-verified@example.com") {
      return sendJson(res, 200, {
        ...mfaPayload(),
        totp_verified: true,
      });
    }
    if (selectedEmail === "setup-totp@example.com") return sendJson(res, 200, { continue_url: `${base}/web-callback`, page: { type: "external_url" } });
    return sendJson(res, 200, mfaPayload());
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/email-otp/validate") {
    const payload = parseJson(body);
    recordVerification(req, "email_otp", payload.code === "123456" && Object.keys(payload).length === 1);
    if (payload.code !== "123456" || Object.keys(payload).length !== 1) {
      return sendJson(res, 400, { error: { message: "invalid email code" } });
    }
    if (["totp-email-fallback@example.com", "totp-issue-alternative@example.com",
      "totp-issue-rejected@example.com",
      "password-email-dump-no-factor@example.com",
      "password-email-dump-recovery-only@example.com",
      "password-email-dump-404@example.com",
      "password-email-dump-405@example.com"].includes(selectedEmail)) {
      return sendJson(res, 200, {
        continue_url: `${base}/workspace`,
        page: { type: "workspace" },
        "oai-client-auth-session": mfaSession(),
      });
    }
    return sendJson(res, 200, mfaPayload());
  }
  if (req.method === "GET" && url.pathname === "/api/accounts/client_auth_session_dump") {
    recordFlowEvent(req, "session_dump", { profile: selectedEmail });
    if (selectedEmail === "password-email-dump-404@example.com") {
      return sendJson(res, 404, { error: { message: "dump endpoint unavailable" } });
    }
    if (selectedEmail === "password-email-dump-405@example.com") {
      return sendJson(res, 405, { error: { message: "dump endpoint unavailable" } });
    }
    if (selectedEmail === "password-email-dump-429@example.com") {
      return sendJson(res, 429, { error: { message: "dump rate limited" } });
    }
    if (selectedEmail === "password-email-dump-503@example.com") {
      return sendJson(res, 503, { error: { message: "dump unavailable" } });
    }
    if (selectedEmail === "password-email-dump-non-json@example.com") {
      return sendText(res, 200, "not json", "text/plain");
    }
    if (selectedEmail === "password-email-dump-error@example.com") {
      return sendJson(res, 200, { error: { message: "dump failed", code: "dump_failed" } });
    }
    if (selectedEmail === "password-email-dump-empty@example.com") {
      return sendJson(res, 200, {});
    }
    if (selectedEmail === "password-email-dump-null-wrapper@example.com") {
      return sendJson(res, 200, { client_auth_session: null, mfa_factors: [] });
    }
    if (selectedEmail === "password-email-dump-recovery-only@example.com") {
      return sendJson(res, 200, {
        factors: [
          { factor_type: "totp", id: factorId, is_recovery: true },
          { factor_type: "passkey", id: factorId },
        ],
      });
    }
    if ([
      "password-email-after-success@example.com", "password-email-dump-no-factor@example.com",
      "password-fallback@example.com", "password-not-supported@example.com",
      "password-route-404@example.com", "password-route-405@example.com",
      "password-structured-error@example.com", "password-page-alternative@example.com",
      "passwordless-required@example.com",
    ].includes(selectedEmail)) {
      return sendJson(res, 200, { mfa_factors: [], mfa_challenge_factors: [] });
    }
    const session = mfaSession();
    if (selectedEmail === "password-email-dump-client-auth@example.com") {
      return sendJson(res, 200, { client_auth_session: session });
    }
    if (selectedEmail === "password-email-dump-oai-client@example.com") {
      return sendJson(res, 200, { "oai-client-auth-session": session });
    }
    if (selectedEmail === "password-email-dump-minimized@example.com") {
      return sendJson(res, 200, { "auth-session-minimized": session });
    }
    return sendJson(res, 200, {
      mfa_factors: session.mfa_factors,
      mfa_challenge_factors: session.mfa_challenge_factors,
    });
  }
  if (req.method === "GET" && url.pathname === "/backend-api/accounts/mfa_info") {
    if (selectedEmail === "setup-totp@example.com" && totpEnabled) {
      return sendJson(res, 503, { error: { message: "simulated confirmation failure" } });
    }
    return sendJson(res, 200, {
      mfa_enabled: totpEnabled,
      mfa_enabled_v2: totpEnabled,
      factors: { totp: totpEnabled ? [{ id: "setup-factor", factor_type: "totp" }] : [], push_auth: null, passkeys: [], sms: [] },
    });
  }
  if (req.method === "POST" && url.pathname === "/backend-api/accounts/mfa/enroll") {
    if (selectedEmail !== "setup-totp@example.com" || totpEnabled) return sendJson(res, 409, { error: { message: "already enabled" } });
    return sendJson(res, 200, {
      secret: "NB2W45DFOIZAQWER",
      session_id: "mock-enroll-session",
      factor: { id: "setup-factor", factor_type: "totp", is_recovery: false },
    });
  }
  if (req.method === "POST" && url.pathname === "/backend-api/accounts/mfa/user/activate_enrollment") {
    const payload = parseJson(body);
    const acceptedCodes = [-1, 0, 1].map((offset) => generateTotp("NB2W45DFOIZAQWER", Date.now() + offset * 30_000));
    if (!acceptedCodes.includes(payload.code) || payload.factor_type !== "totp" || payload.session_id !== "mock-enroll-session") {
      return sendJson(res, 400, { error: { message: "invalid setup code" } });
    }
    totpEnabled = true;
    return sendJson(res, 200, { success: true });
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/mfa/issue_challenge") {
    const payload = parseJson(body);
    if (payload.type !== "totp" || payload.id !== factorId || payload.force_fresh_challenge !== false) {
      return sendJson(res, 400, { error: { message: "invalid challenge request" } });
    }
    recordFlowEvent(req, "mfa_issue", { accepted: true });
    mfaIssueCount += 1;
    if (selectedEmail === "totp-optional-then-mandatory@example.com" && mfaIssueCount === 1) {
      return sendJson(res, 400, {
        error: { message: "TOTP route unavailable", code: "unsupported_auth_method" },
        continue_url: `${base}/email-verification`,
      });
    }
    if (selectedEmail === "totp-issue-alternative@example.com") {
      return sendJson(res, 200, {
        continue_url: `${base}/email-verification`,
        page: { type: "email_verification" },
      });
    }
    if (selectedEmail === "totp-issue-rejected@example.com"
      || selectedEmail === "totp-required-unavailable@example.com") {
      return sendJson(res, 400, {
        error: { message: "TOTP route unavailable", code: "unsupported_auth_method" },
        continue_url: `${base}/email-verification`,
      });
    }
    return sendJson(res, 200, { "oai-client-auth-session": mfaSession() });
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/mfa/verify") {
    const payload = parseJson(body);
    const acceptedCodes = selectedEmail === "totp-no-fallback@example.com"
      ? requestEvents.some((event) => event.type === "mfa_verify") ? ["654321"] : []
      : [-1, 0, 1].map((offset) => generateTotp(totpSecret, Date.now() + offset * 30_000));
    const accepted = hasPasswordVerifySentinel(req) && payload.type === "totp"
      && payload.id === factorId && acceptedCodes.includes(payload.code);
    recordVerification(req, "mfa_verify", accepted && !/^totp-(?:email-fallback|status-)/.test(selectedEmail));
    const statusFailure = /^totp-status-(429|503)-[a-z_]+@/.exec(selectedEmail);
    if (statusFailure) {
      return sendJson(res, Number(statusFailure[1]), {
        error: { message: "invalid totp" },
        continue_url: `${base}/email-verification`,
      });
    }
    if (selectedEmail === "totp-email-fallback@example.com") {
      return sendJson(res, 400, {
        error: { message: "TOTP route unavailable", code: "unsupported_auth_method" },
        continue_url: `${base}/email-verification`,
        page: { type: "email_verification" },
      });
    }
    if (!accepted) {
      return sendJson(res, 400, { error: { message: "invalid totp" } });
    }
    if (selectedEmail === "skip-workspace@example.com") {
      if (authorizationFlow === "oauth") {
        return sendJson(res, 200, {
          continue_url: codexCallback(),
          page: { type: "external_url" },
        });
      }
      return sendJson(res, 200, { continue_url: `${base}/web-callback`, page: { type: "workspace" } });
    }
    return sendJson(res, 200, {
      continue_url: `${base}/workspace`,
      page: { type: "workspace" },
      "oai-client-auth-session": {
        workspaces: workspaceListForCurrentLogin(),
      },
    });
  }
  if (req.method === "GET" && url.pathname === "/workspace") {
    return sendText(res, 200, "<html><title>Select workspace</title></html>", "text/html");
  }
  if (req.method === "GET" && url.pathname === "/web-callback") {
    chatgptLoginComplete = true;
    return redirect(res, `${base}/`);
  }
  if (req.method === "GET" && url.pathname === "/api/auth/callback/openai") {
    chatgptLoginComplete = true;
    chatgptWorkspaceSelected = true;
    res.setHeader("set-cookie", "__Secure-next-auth.session-token=mock-session; Path=/");
    return redirect(res, `${base}/`);
  }
  if (req.method === "GET" && url.pathname === "/oauth/authorize") {
    const email = url.searchParams.get("login_hint") || selectedEmail;
    initializeLogin({
      email,
      flow: "oauth",
      connection: url.searchParams.get("connection") || "",
      deviceId: url.searchParams.get("device_id") || url.searchParams.get("ext-oai-did") || "",
    });
    codexState = url.searchParams.get("state") || "";
    res.setHeader("set-cookie", [
      `fixture-login-session=${loginSession}; Path=/`,
      `oai-did=${url.searchParams.get("device_id") || url.searchParams.get("ext-oai-did") || ""}; Path=/`,
    ]);
    return redirect(res, `${base}${chatgptLoginComplete ? "/choose-an-account" : "/log-in"}`);
  }
  if (req.method === "GET" && url.pathname === "/log-in") {
    return sendText(res, 200, "<html><title>Log in</title></html>", "text/html");
  }
  if (req.method === "GET" && url.pathname === "/choose-an-account") {
    return sendText(res, 200, '<html><input name="session_id" value="us_1234567890abcdef"></html>', "text/html");
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/session/select") {
    if (selectedEmail === "direct-codex-callback@example.com"
      || selectedEmail === "workspace-switch-direct@example.test") {
      return sendJson(res, 200, {
        continue_url: codexCallback(),
        page: { type: "external_url" },
      });
    }
    return sendJson(res, 200, {
      "oai-client-auth-session": {
        workspaces: sessionWorkspaceListForCurrentLogin(),
      },
    });
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/workspace/select") {
    const payload = parseJson(body);
    if (authorizationFlow === "oauth") {
      if (isWorkspaceSwitchEmail(selectedEmail)) {
        const selected = workspaceSwitchWorkspaces.find((workspace) => workspace.id === payload.workspace_id);
        if (!selected) {
          return sendJson(res, 400, { error: { message: "unexpected workspace-switch workspace" } });
        }
        selectedWorkspaceId = selected.id;
      } else if (payload.workspace_id !== organizationWorkspaceId) {
        return sendJson(res, 400, { error: { message: "unexpected workspace" } });
      }
      workspaceSelectionCount += 1;
      chatgptWorkspaceSelected = true;
      return sendJson(res, 200, { continue_url: codexCallback() });
    }
    if (isWorkspaceSwitchEmail(selectedEmail)) {
      const selected = workspaceSwitchWorkspaces.find((workspace) => workspace.id === payload.workspace_id);
      if (!selected) {
        return sendJson(res, 400, { error: { message: "unexpected workspace-switch workspace" } });
      }
      selectedWorkspaceId = selected.id;
      workspaceSelectionCount += 1;
      if (!chatgptWorkspaceSelected && selectedEmail !== "skip-workspace@example.com") {
        chatgptWorkspaceSelected = true;
        return sendJson(res, 200, { continue_url: `${base}/web-callback`, page: { type: "external_url" } });
      }
      return sendJson(res, 200, {
        continue_url: codexCallback(),
      });
    }
    if (!chatgptWorkspaceSelected && selectedEmail !== "skip-workspace@example.com") {
      if (payload.workspace_id !== organizationWorkspaceId) {
        return sendJson(res, 400, { error: { message: "unexpected ChatGPT workspace" } });
      }
      chatgptWorkspaceSelected = true;
      workspaceSelectionCount += 1;
      return sendJson(res, 200, { continue_url: `${base}/web-callback`, page: { type: "external_url" } });
    }
    if (payload.workspace_id !== organizationWorkspaceId) {
      return sendJson(res, 400, { error: { message: "unexpected Codex workspace" } });
    }
    workspaceSelectionCount += 1;
    return sendJson(res, 200, { continue_url: codexCallback() });
  }
  if (req.method === "POST" && url.pathname === "/oauth/token") {
    oauthTokenIssueCount += 1;
    const accountId = workspaceSwitchAccountId();
    const idTokenPayload = Buffer.from(JSON.stringify({
      email: selectedEmail,
      sid: `authsess-password-mfa-${oauthTokenIssueCount}`,
      sub: "mock-user-id",
      "https://api.openai.com/auth": {
        user_id: "mock-user-id",
        chatgpt_account_id: accountId,
      },
    })).toString("base64url");
    return sendJson(res, 200, {
      access_token: "mock-access-token",
      refresh_token: "mock-refresh-token",
      id_token: `e30.${idTokenPayload}.signature`,
    });
  }
  return sendJson(res, 404, { error: "not found" });
});

server.listen(port, "127.0.0.1", () => console.log(`[ok] Mock password/MFA server: ${base}`));

function mfaPayload() {
  return {
    continue_url: `${base}/mfa-challenge/${factorId}`,
    page: { type: "mfa_challenge" },
    "oai-client-auth-session": mfaSession(),
  };
}

function recordVerification(req, type, accepted) {
  recordFlowEvent(req, type, { accepted });
}

function recordFlowEvent(req, type, extra = {}) {
  const signin = requestEvents.find((event) => event.type === "signin");
  const cookie = String(req.headers.cookie || "");
  const deviceIds = [
    req.headers["oai-device-id"],
    parseJson(req.headers["openai-sentinel-token"]).id,
    /(?:^|;\s*)oai-did=([^;]*)/.exec(cookie)?.[1],
  ].filter(Boolean);
  requestEvents.push({
    type,
    ...extra,
    deviceId: deviceIds[0] || "",
    sameDevice: deviceIds.length > 0 && deviceIds.every((value) => value === signin?.deviceId),
    sameSession: cookie.includes(`fixture-login-session=${loginSession}`),
  });
}

function initializeLogin({ email, flow, connection = "", reauth = "", deviceId = "" }) {
  chatgptWorkspaceSelected = false;
  chatgptLoginComplete = false;
  selectedWorkspaceId = "";
  selectedEmail = email || selectedEmail;
  authorizationFlow = flow;
  if (isWorkspaceSwitchEmail(selectedEmail)) workspaceSelectionCount = 0;
  requestEvents.length = 0;
  mfaIssueCount = 0;
  loginSession = crypto.randomUUID();
  requestEvents.push({
    type: "signin",
    flow,
    email: selectedEmail,
    connection,
    reauth,
    deviceId,
  });
}

function mfaSession() {
  if (selectedEmail === "skip-workspace@example.com") {
    return {
      mfa_factors: [{ factor_type: "totp", id: factorId, metadata: {} }],
      mfa_challenge_factors: [{ factor_type: "totp", id: factorId, metadata: {} }],
    };
  }
  return {
    mfa_factors: [{ factor_type: "totp", id: factorId, metadata: {} }],
    mfa_challenge_factors: [{ factor_type: "totp", id: factorId, metadata: {} }],
    workspaces: workspaceListForCurrentLogin(),
  };
}

function isWorkspaceSwitchEmail(email) {
  return workspaceSwitchEmails.has(email);
}

function workspaceListForCurrentLogin() {
  if (isWorkspaceSwitchEmail(selectedEmail)) {
    return workspaceSwitchWorkspaces
      .slice()
      .reverse()
      .map((workspace) => ({ ...workspace }));
  }
  return [
    { id: organizationWorkspaceId, kind: "organization" },
    { id: personalWorkspaceId, kind: "personal" },
  ];
}

function sessionWorkspaceListForCurrentLogin() {
  if (isWorkspaceSwitchEmail(selectedEmail)) {
    return workspaceSwitchWorkspaces
      .slice()
      .reverse()
      .map((workspace) => ({ ...workspace }));
  }
  return [
    { id: personalWorkspaceId, kind: "personal" },
    { id: organizationWorkspaceId, kind: "organization" },
  ];
}

function workspaceSwitchAccountId() {
  if (!isWorkspaceSwitchEmail(selectedEmail)) return "mock-account-id";
  if (selectedEmail === "workspace-switch-token-mismatch@example.test") {
    return "workspace-switch-organization";
  }
  if (selectedEmail === "workspace-switch-direct@example.test") {
    return "workspace-switch-team";
  }
  return selectedWorkspaceId || "workspace-switch-organization";
}

function generateTotp(secret, timestamp) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secret) bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 30_000)));
  const digest = crypto.createHmac("sha1", key).update(counter).digest();
  const offset = digest.at(-1) & 0x0f;
  const number = ((digest[offset] & 0x7f) << 24)
    | (digest[offset + 1] << 16)
    | (digest[offset + 2] << 8)
    | digest[offset + 3];
  return String(number % 1_000_000).padStart(6, "0");
}

function parseJson(value) {
  try { return JSON.parse(value || "{}"); } catch { return {}; }
}

function hasPasswordVerifySentinel(req) {
  return hasSentinelFlow(req, "password_verify");
}

function hasSentinelFlow(req, flow) {
  const sentinel = parseJson(req.headers["openai-sentinel-token"]);
  return sentinel.flow === flow
    && sentinel.c === "mock-password-verify-challenge"
    && typeof sentinel.id === "string"
    && Boolean(sentinel.id);
}

function redirect(res, location) {
  res.writeHead(302, { location });
  res.end();
}

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

function sendText(res, status, text, contentType = "text/plain") {
  res.writeHead(status, { "content-type": contentType });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}
