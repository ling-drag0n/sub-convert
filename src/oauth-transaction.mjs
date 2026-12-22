export function validateOAuthCallback(callbackUrl, { expectedState, redirectUri } = {}) {
  let callback;
  let expected;
  try {
    callback = new URL(callbackUrl);
    expected = new URL(redirectUri);
  } catch {
    throw transactionError("OAUTH_CALLBACK_INVALID", "OAuth callback or redirect URI is invalid");
  }
  if (!["http:", "https:"].includes(expected.protocol)
    || callback.origin !== expected.origin
    || callback.pathname !== expected.pathname
    || callback.username || callback.password || callback.hash
    || expected.username || expected.password || expected.hash) {
    throw transactionError("OAUTH_CALLBACK_INVALID", "OAuth callback does not match the configured redirect URI");
  }
  for (const key of new Set(expected.searchParams.keys())) {
    if (JSON.stringify(callback.searchParams.getAll(key)) !== JSON.stringify(expected.searchParams.getAll(key))) {
      throw transactionError("OAUTH_CALLBACK_INVALID", "OAuth callback changed the configured redirect query");
    }
  }
  const states = callback.searchParams.getAll("state");
  if (typeof expectedState !== "string" || !expectedState
    || states.length !== 1 || states[0] !== expectedState) {
    throw transactionError("OAUTH_STATE_MISMATCH", "OAuth callback does not belong to the current transaction");
  }
  if (callback.searchParams.has("error")) {
    throw transactionError("OAUTH_AUTHORIZATION_FAILED", "OAuth authorization returned an error");
  }
  const codes = callback.searchParams.getAll("code");
  if (codes.length !== 1 || !codes[0]?.trim()) {
    throw transactionError("OAUTH_CALLBACK_INVALID", "OAuth callback must contain exactly one authorization code");
  }
  return { code: codes[0], state: states[0] };
}

export function validateOAuthCheckpointContext(checkpoint, {
  email, chatgptBase, authBase, requestedWorkspaceId = "",
} = {}) {
  const checkpointEmail = typeof checkpoint?.email === "string" ? checkpoint.email.trim() : "";
  if (!checkpointEmail) {
    throw transactionError("CHECKPOINT_EMAIL_INVALID", "Saved OAuth checkpoint has no account email");
  }
  if (email && checkpointEmail.toLowerCase() !== String(email).trim().toLowerCase()) {
    throw transactionError("CHECKPOINT_EMAIL_MISMATCH", "Saved OAuth checkpoint belongs to another account");
  }
  if (requestedWorkspaceId
    && String(checkpoint?.requested_workspace_id || "").trim() !== String(requestedWorkspaceId).trim()) {
    throw transactionError("CHECKPOINT_WORKSPACE_MISMATCH", "Saved OAuth checkpoint belongs to another requested workspace");
  }
  for (const [key, expected] of [["chatgpt_base", chatgptBase], ["auth_base", authBase]]) {
    if (!sameBase(checkpoint?.[key], expected)) {
      throw transactionError("CHECKPOINT_BASE_MISMATCH", "Saved OAuth checkpoint belongs to another authentication endpoint");
    }
  }
}

function sameBase(left, right) {
  try {
    const a = new URL(left);
    const b = new URL(right);
    return ["http:", "https:"].includes(a.protocol)
      && a.origin === b.origin
      && a.pathname.replace(/\/+$/, "") === b.pathname.replace(/\/+$/, "")
      && !a.username && !a.password && !b.username && !b.password
      && !a.search && !a.hash && !b.search && !b.hash;
  } catch {
    return false;
  }
}

function transactionError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}
