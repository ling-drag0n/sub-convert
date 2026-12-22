import http from "node:http";

const port = Number(process.argv[2] || 0);
const scenario = String(process.argv[3] || "success");
const email = "web@example.test";
const accountId = "acct-web";
const accessToken = "web-access-token-fixture";
const requests = [];
let callbackCompleted = false;

function sendJson(res, value, status = 200, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function sendChallenge(res) {
  const body = "<!doctype html><html><head><title>Just a moment</title></head>" +
    "<body><form id=\"challenge-form\">security challenge</form></body></html>";
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cf-mitigated": "challenge",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sessionDocument() {
  if (scenario === "missing-token") {
    return {
      user: { email },
      expires: "2099-01-01T00:00:00.000Z",
      provider_specific_unknown: { keep: true },
    };
  }
  if (scenario === "email-mismatch") {
    return {
      user: { email: "other@example.test" },
      accessToken,
      account_id: accountId,
      unknown_nested: { preserved: ["yes"] },
    };
  }
  if (scenario === "workspace-mismatch") {
    return {
      user: { email },
      accessToken,
      workspace_id: "acct-other",
      account_id: "acct-other",
    };
  }
  return {
    user: { email },
    expires: "2099-01-01T00:00:00.000Z",
    accessToken,
    account_id: accountId,
    unknown_nested: { preserved: ["yes", { value: 1 }] },
  };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host}`);
  if (url.pathname === "/__test/state") {
    sendJson(res, { requests, callbackCompleted, session: sessionDocument() });
    return;
  }
  requests.push(`${req.method} ${url.pathname}`);
  if (scenario === "initial-challenge" && url.pathname === "/") {
    sendChallenge(res);
    return;
  }
  if (url.pathname === "/") {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "set-cookie": ["landing=fixture; Path=/"],
    });
    res.end("<!doctype html><html><body>ChatGPT fixture</body></html>");
    return;
  }
  if (url.pathname === "/api/auth/providers") {
    sendJson(res, { openai: { id: "openai" } });
    return;
  }
  if (url.pathname === "/api/auth/csrf") {
    const sessionCookies = scenario === "chunked-session"
      ? [
        "__Secure-next-auth.session-token.0=web-part-zero; Path=/",
        "__Secure-next-auth.session-token.1=web-part-one; Path=/",
      ]
      : ["__Secure-next-auth.session-token=web-session-fixture; Path=/"];
    sendJson(res, { csrfToken: "csrf-fixture" }, 200, {
      "set-cookie": [
        "__Host-next-auth.csrf-token=csrf-fixture; Path=/; Secure",
        ...sessionCookies,
        "session-token.1=part-one; Path=/; Secure",
        "session-token.2=part-two; Path=/; Secure",
      ],
    });
    return;
  }
  if (url.pathname === "/api/auth/signin/openai" && req.method === "POST") {
    sendJson(res, { url: `http://${req.headers.host}/auth/authorize` });
    return;
  }
  if (url.pathname === "/auth/authorize") {
    res.writeHead(302, {
      location: `/api/auth/callback/openai?code=fixture-code&state=fixture-state`,
    });
    res.end();
    return;
  }
  if (url.pathname === "/api/auth/callback/openai") {
    if (scenario === "callback-challenge") {
      sendChallenge(res);
      return;
    }
    callbackCompleted = true;
    res.writeHead(302, { location: "/" });
    res.end();
    return;
  }
  if (url.pathname === "/api/auth/session") {
    if (!callbackCompleted) {
      sendJson(res, { error: "callback_required" }, 401);
      return;
    }
    if (scenario === "session-failure") {
      sendJson(res, { error: "session_unavailable", private_value: "SESSION_ERROR_BODY_PRIVATE" }, 503);
      return;
    }
    if (scenario === "invalid-session-json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"accessToken":"SESSION_ERROR_BODY_PRIVATE"');
      return;
    }
    if (scenario === "empty-session") {
      sendJson(res, {});
      return;
    }
    sendJson(res, sessionDocument(), 200, {
      "set-cookie": [
        "session-token.3=part-three; Path=/; Secure",
      ],
    });
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`READY ${server.address().port}\n`);
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
