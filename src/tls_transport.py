#!/usr/bin/env python3
"""Small NDJSON bridge around curl_cffi for browser-like TLS requests."""

import base64
import errno
import importlib.util
import json
from pathlib import Path
import re
import sys
import traceback
from typing import get_args
from urllib.parse import urlparse

try:
    from curl_cffi import CurlOpt, requests
    from curl_cffi.requests.impersonate import BrowserTypeLiteral
    IMPORT_ERROR = None
except Exception as error:  # pragma: no cover - exercised on missing local dependency
    requests = None
    BrowserTypeLiteral = None
    IMPORT_ERROR = f"{type(error).__name__}: {error}"


SOLVER_PATH = Path(__file__).resolve().parent / "cloudflare-ctf" / "cloudflare_solver.py"
SENTINEL_DIR = Path(__file__).resolve().parent / "cloudflare-ctf"
if str(SENTINEL_DIR) not in sys.path:
    sys.path.insert(0, str(SENTINEL_DIR))
from sentinel_client import SentinelClient
from sentinel_dynamic import validate_browser_identity
SOLVER_SPEC = importlib.util.spec_from_file_location("tosub2_cloudflare_solver", SOLVER_PATH)
if SOLVER_SPEC is not None and SOLVER_SPEC.loader is not None:
    CLOUDFLARE_SOLVER = importlib.util.module_from_spec(SOLVER_SPEC)
    SOLVER_SPEC.loader.exec_module(CLOUDFLARE_SOLVER)
else:  # pragma: no cover - installation corruption
    CLOUDFLARE_SOLVER = None


class TlsProfileUnsupportedError(RuntimeError):
    code = "TLS_PROFILE_UNSUPPORTED"

    def __init__(self, profile, supported):
        self.profile = str(profile or "")
        self.supported = list(supported or ())
        available = ", ".join(self.supported) or "<none>"
        super().__init__(
            f"TLS profile {self.profile or '<empty>'} is not supported; "
            f"available profiles: {available}"
        )


RESOURCE_UNAVAILABLE_ERRNOS = frozenset({
    errno.EAGAIN,
    errno.ENOMEM,
    errno.EMFILE,
    errno.ENFILE,
})
MAX_ERROR_MESSAGE_LENGTH = 512
SENSITIVE_FIELD_RE = re.compile(
    r"(?:token|password|passwd|secret|authorization|cookie|proxy|device.?id|body)",
    re.IGNORECASE,
)
SENSITIVE_QUERY_RE = re.compile(
    r"(?P<prefix>[?&\s](?:token|password|passwd|secret|authorization|cookie|key|code)=)"
    r"(?P<value>[^&\s]+)",
    re.IGNORECASE,
)
SENSITIVE_ASSIGNMENT_RE = re.compile(
    r"(?P<prefix>\b(?:token|password|passwd|secret|authorization|cookie|proxy)"
    r"\s*[:=]\s*)(?P<value>\S+)",
    re.IGNORECASE,
)
PROXY_CREDENTIAL_RE = re.compile(
    r"(?P<scheme>https?|socks(?:4|5h?)?)://"
    r"(?P<credentials>[^/\s@]+:[^/\s@]+)@",
    re.IGNORECASE,
)


PROFILE_RE = re.compile(
    r"^(?P<family>edge|chrome|safari|firefox|tor)"
    r"(?P<version>\d+)(?P<suffix>[a-z]?)"
    r"(?:_(?P<platform>android|ios|macos))?$",
    re.IGNORECASE,
)


def canonical_profile(value):
    profile = str(value or "").strip().lower()
    return re.sub(r"^safari(\d+)_(\d+)(_ios)?$", r"safari\1\2\3", profile)


def profile_sort_key(profile):
    match = PROFILE_RE.fullmatch(str(profile or "").lower())
    if not match:
        return (99, (0,), "")
    family_order = {"chrome": 0, "edge": 1, "safari": 2, "firefox": 3, "tor": 4}
    version_text = match.group("version")
    version = (
        (int(version_text[:2]), *(int(part) for part in version_text[2:]))
        if match.group("family") == "safari"
        else (int(version_text),)
    )
    return (
        family_order.get(match.group("family").lower(), 99),
        tuple(-part for part in version),
        match.group("platform") or "",
    )


def write_message(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=True, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def _sanitize_error_text(value, sensitive_values=()):
    text = str(value or "")
    for secret in sorted(
        {str(item) for item in sensitive_values if item is not None and str(item)},
        key=len,
        reverse=True,
    ):
        text = text.replace(secret, "<redacted>")
    text = PROXY_CREDENTIAL_RE.sub(
        lambda match: f"{match.group('scheme')}://<redacted>@",
        text,
    )
    text = SENSITIVE_QUERY_RE.sub(
        lambda match: f"{match.group('prefix')}<redacted>",
        text,
    )
    text = SENSITIVE_ASSIGNMENT_RE.sub(
        lambda match: f"{match.group('prefix')}<redacted>",
        text,
    )
    return text[:MAX_ERROR_MESSAGE_LENGTH]


def _sensitive_values(message):
    values = []
    if not isinstance(message, dict):
        return values
    for key, value in message.items():
        if not SENSITIVE_FIELD_RE.search(str(key)):
            continue
        if isinstance(value, str):
            values.append(value)
        elif isinstance(value, (int, float)):
            values.append(str(value))
        elif isinstance(value, dict):
            for nested_key, nested_value in value.items():
                if SENSITIVE_FIELD_RE.search(str(nested_key)) and isinstance(nested_value, str):
                    values.append(nested_value)
    headers = message.get("headers")
    if isinstance(headers, list):
        for pair in headers:
            if not isinstance(pair, (list, tuple)) or len(pair) != 2:
                continue
            if SENSITIVE_FIELD_RE.search(str(pair[0])) and isinstance(pair[1], str):
                values.append(pair[1])
    return values


def _diagnostic_frames(error):
    try:
        extracted = traceback.extract_tb(error.__traceback__) if error.__traceback__ else []
        return [
            {
                "file": Path(frame.filename).name,
                "line": int(frame.lineno),
                "function": str(frame.name),
            }
            for frame in extracted[-5:]
        ]
    except Exception:
        return []


def _serialize_error(error, operation, message=None):
    sensitive_values = _sensitive_values(message)
    error_text = _sanitize_error_text(
        f"{type(error).__name__}: {error}",
        sensitive_values,
    )
    diagnostics = {
        "operation": _sanitize_error_text(str(operation or "unknown"), ())[:80],
        "exceptionType": type(error).__name__,
        "frames": _diagnostic_frames(error),
    }
    error_errno = getattr(error, "errno", None)
    if isinstance(error_errno, int) and not isinstance(error_errno, bool):
        diagnostics["errno"] = error_errno
    code = getattr(error, "code", "")
    if code is not None and str(code).strip():
        code = str(code).strip()[:120]
    elif isinstance(error, OSError) and error_errno in RESOURCE_UNAVAILABLE_ERRNOS:
        code = "PYTHON_RESOURCE_UNAVAILABLE"
    if isinstance(error, OSError) and error_errno in RESOURCE_UNAVAILABLE_ERRNOS:
        diagnostics["retryable"] = False
    if not code:
        code = ""
    return error_text, code, diagnostics


def _curl_cffi_unavailable_error():
    error = RuntimeError(
        "Python curl_cffi is unavailable. Run: python -m pip install -r requirements.txt "
        f"({_sanitize_error_text(IMPORT_ERROR)})"
    )
    error.code = "PYTHON_CURL_CFFI_UNAVAILABLE"
    return error


class Worker:
    def __init__(self):
        self.session = None
        self.proxy = None
        self.impersonate = None
        self.verify_tls = True
        self.sentinel_client = None
        self.sentinel_client_key = None

    def configure(self, proxy, impersonate, verify_tls=True):
        if IMPORT_ERROR:
            raise _curl_cffi_unavailable_error()
        requested_profile = canonical_profile(impersonate)
        if not requested_profile:
            error = RuntimeError("TLS profile must be explicitly selected")
            error.code = "TLS_PROFILE_REQUIRED"
            raise error
        supported = self._supported_profiles()
        if requested_profile not in supported:
            raise TlsProfileUnsupportedError(requested_profile, supported)
        self.close()
        self.proxy = proxy or None
        self.verify_tls = bool(verify_tls)
        session_options = {
            "impersonate": requested_profile,
            "proxy": self.proxy,
            "trust_env": False,
        }
        if self.proxy:
            # 显式任务代理不受宿主 NO_PROXY 影响，连接失败也不回退直连。
            session_options["curl_options"] = {CurlOpt.NOPROXY: ""}
        if not self.verify_tls:
            session_options["verify"] = False
        try:
            self.session = requests.Session(**session_options)
        except Exception as error:
            self.session = None
            if self._is_unsupported_impersonate(error):
                raise TlsProfileUnsupportedError(requested_profile, supported) from error
            raise
        self.impersonate = requested_profile

    def list_profiles(self):
        if IMPORT_ERROR:
            raise _curl_cffi_unavailable_error()
        return list(self._supported_profiles())

    @staticmethod
    def _supported_profiles():
        values = get_args(BrowserTypeLiteral) if BrowserTypeLiteral is not None else ()
        profiles = {
            canonical_profile(value) for value in values
            if isinstance(value, str) and PROFILE_RE.fullmatch(canonical_profile(value))
        }
        return sorted(profiles, key=profile_sort_key)

    @staticmethod
    def _is_unsupported_impersonate(error):
        message = str(error or "")
        return "impersonat" in message.lower() and "not supported" in message.lower()

    def request(self, message):
        if self.session is None:
            self.configure(message.get("proxy"), message.get("impersonate"))

        method = str(message.get("method") or "GET").upper()
        url = str(message.get("url") or "")
        headers = {}
        for pair in message.get("headers") or []:
            if isinstance(pair, list) and len(pair) == 2:
                headers[str(pair[0])] = str(pair[1])

        body = message.get("body")
        body_bytes = base64.b64decode(body) if body else None
        timeout_ms = max(1, int(message.get("timeoutMs") or 30000))
        response = self.session.request(
            method,
            url,
            headers=headers,
            data=body_bytes,
            timeout=timeout_ms / 1000,
            allow_redirects=False,
        )
        header_items = list(response.headers.multi_items()) if hasattr(response.headers, "multi_items") else list(response.headers.items())
        cookies = []
        cookie_jar = getattr(self.session.cookies, "jar", None)
        if cookie_jar is not None:
            for cookie in cookie_jar:
                cookies.append({
                    "name": cookie.name,
                    "value": cookie.value,
                    "domain": cookie.domain.lstrip("."),
                    "path": cookie.path or "/",
                    "secure": bool(cookie.secure),
                    # JavaScript Date.now() and the Node cookie jar use milliseconds.
                    "expires": cookie.expires * 1000 if cookie.expires else None,
                })
        return {
            "status": int(response.status_code),
            "headers": [[str(name), str(value)] for name, value in header_items],
            "body": "" if message.get("discardBody") else base64.b64encode(response.content).decode("ascii"),
            "cookies": cookies,
        }

    def solve_cloudflare(self, message):
        if self.session is None:
            raise RuntimeError("TLS session must be configured before solving Cloudflare")
        if CLOUDFLARE_SOLVER is None:
            raise RuntimeError("Cloudflare solver module could not be loaded")
        challenge_body = message.get("challengeBody") or ""
        challenge_html = base64.b64decode(challenge_body).decode("utf-8", errors="ignore")
        challenge_url = str(message.get("url") or "")
        parsed = urlparse(challenge_url)
        verification_url = f"{parsed.scheme}://{parsed.netloc}/"
        identity = validate_browser_identity(
            message.get("browserIdentity"),
            str(message.get("userAgent") or ""),
        )
        return CLOUDFLARE_SOLVER.solve_challenge(
            self.session,
            challenge_url=challenge_url,
            challenge_html=challenge_html,
            challenge_size=len(challenge_html.encode("utf-8")),
            user_agent=identity["userAgent"],
            browser_identity=identity,
            verification_url=verification_url,
            node_command=str(message.get("nodeCommand") or "node"),
            timeout_seconds=max(10, int(message.get("solverTimeoutMs") or 70000) // 1000),
        )

    def generate_sentinel_tokens(self, message):
        if self.session is None:
            raise RuntimeError("TLS session must be configured before generating Sentinel tokens")
        user_agent = str(message.get("userAgent") or "")
        identity = validate_browser_identity(message.get("browserIdentity"), user_agent)
        page_url = str(message.get("pageUrl") or "https://auth.openai.com/create-account/password")
        device_id = str(message.get("deviceID") or "").strip()
        if not device_id:
            error = RuntimeError("SENTINEL_DEVICE_ID_REQUIRED: Sentinel token generation requires an explicit deviceID")
            error.code = "SENTINEL_DEVICE_ID_REQUIRED"
            raise error
        identity["deviceId"] = device_id
        node_command = str(message.get("nodeCommand") or "node")
        parsed_page_url = urlparse(page_url)
        page_origin = f"{parsed_page_url.scheme}://{parsed_page_url.netloc}"
        sentinel_key = json.dumps(
            {
                "pageOrigin": page_origin,
                "userAgent": user_agent,
                "profile": identity.get("profile"),
                "deviceId": device_id,
                "browserIdentity": identity,
            },
            sort_keys=True,
            separators=(",", ":"),
        )
        if self.sentinel_client is None or self.sentinel_client_key != sentinel_key:
            self.close_sentinel()
            self.sentinel_client = SentinelClient(
                page_url=page_url,
                client=self.session,
                user_agent=user_agent,
                browser_identity=identity,
                node_command=node_command,
                device_id=device_id,
            )
            self.sentinel_client_key = sentinel_key
        sentinel = self.sentinel_client
        flow = str(message.get("flow") or "default")
        token = sentinel.token(flow)
        so_token = None
        if message.get("includeSessionObserver", True):
            try:
                so_token = sentinel.session_observer_token(flow)
            except RuntimeError as error:
                if "returned no value" not in str(error):
                    raise
        return {"token": token, "soToken": so_token}

    def close_sentinel(self):
        if self.sentinel_client is None:
            self.sentinel_client_key = None
            return
        self.sentinel_client.close()
        self.sentinel_client = None
        self.sentinel_client_key = None

    def close(self):
        self.close_sentinel()
        if self.session is not None:
            self.session.close()
            self.session = None


def main():
    worker = Worker()
    try:
        for raw_line in sys.stdin:
            request_id = None
            operation = "parse"
            message = None
            try:
                message = json.loads(raw_line)
                if not isinstance(message, dict):
                    raise ValueError("NDJSON message must be an object")
                request_id = message.get("id")
                operation = message.get("operation", "request")
                if operation == "configure":
                    worker.configure(
                        message.get("proxy"),
                        message.get("impersonate"),
                        verify_tls=message.get("verifyTls", True),
                    )
                    result = {
                        "configured": True,
                        "profile": worker.impersonate,
                        "identityProfile": worker.impersonate,
                    }
                elif operation == "list_profiles":
                    result = {"profiles": worker.list_profiles()}
                elif operation == "solve_cloudflare":
                    result = worker.solve_cloudflare(message)
                elif operation == "generate_sentinel_tokens":
                    result = worker.generate_sentinel_tokens(message)
                elif operation == "close":
                    worker.close()
                    write_message({"id": request_id, "ok": True, "result": {"closed": True}})
                    return
                else:
                    result = worker.request(message)
                write_message({"id": request_id, "ok": True, "result": result})
            except Exception as error:
                error_text, code, diagnostics = _serialize_error(error, operation, message)
                payload = {
                    "id": request_id,
                    "ok": False,
                    "error": error_text,
                    "diagnostics": diagnostics,
                }
                if code:
                    payload["code"] = code
                write_message(payload)
    finally:
        try:
            worker.close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
