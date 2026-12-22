#!/usr/bin/env python3
"""Run the current Sentinel SDK in the local JavaScript runtime.

This probe intentionally handles only token generation. It does not submit
account credentials or automate account creation.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import selectors
import signal
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from curl_cffi import requests

BASE_DIR = Path(__file__).resolve().parent
RUNTIME = BASE_DIR / "sentinel_runtime.cjs"
SENTINEL_LOADER = "https://sentinel.openai.com/backend-api/sentinel/sdk.js"


class TlsProfileMismatchError(RuntimeError):
    """The TLS profile and the JavaScript runtime identity disagree."""

    code = "TLS_PROFILE_MISMATCH"


def validate_browser_identity(
    browser_identity: dict[str, Any] | None,
    user_agent: str,
) -> dict[str, Any]:
    """Validate the small identity contract shared by TLS and Sentinel runtime."""

    identity = dict(browser_identity or {})
    profile = str(identity.get("profile") or "").strip().lower()
    identity["profile"] = profile
    match = re.fullmatch(
        r"(?P<family>edge|chrome|safari|firefox|tor)"
        r"(?P<version>\d+[a-z]?)"
        r"(?:_(?P<platform>android|ios|macos))?",
        profile,
        re.IGNORECASE,
    )
    if not match:
        raise TlsProfileMismatchError(
            "TLS_PROFILE_MISMATCH: Sentinel runtime requires a concrete curl_cffi profile"
        )

    family = match.group("family").lower()
    version_token = match.group("version")
    expected_major = int(re.match(r"\d+", version_token).group(0))
    expected_version = safari_version(version_token) if family == "safari" else str(expected_major)
    supplied_user_agent = str(user_agent or "").strip()
    identity_user_agent = str(identity.get("userAgent") or "").strip()
    if not supplied_user_agent or not identity_user_agent:
        raise TlsProfileMismatchError(
            "TLS_PROFILE_MISMATCH: Sentinel runtime requires an explicit user-agent"
        )
    if identity_user_agent != supplied_user_agent:
        raise TlsProfileMismatchError(
            "TLS_PROFILE_MISMATCH: TLS user-agent and Sentinel user-agent differ"
        )
    browser_pattern = {
        "chrome": rf"\bChrome/{expected_major}(?:\.\d+)*(?=[\s;)]|$)",
        "edge": rf"\bEdg/{expected_major}(?:\.\d+)*(?=[\s;)]|$)",
        "safari": (
            rf"\bVersion/{re.escape(expected_version)}(?:\.\d+)?\s+"
            r"(?:Mobile/[A-Za-z0-9]+\s+)?Safari/\d"
        ),
        "firefox": rf"\bFirefox/{expected_major}(?:\.\d+)*(?=[\s;)]|$)",
        "tor": rf"\bFirefox/{expected_major}(?:\.\d+)*(?=[\s;)]|$)",
    }[family]
    if not re.search(browser_pattern, supplied_user_agent):
        raise TlsProfileMismatchError(
            "TLS_PROFILE_MISMATCH: browser version differs between profile and user-agent"
        )

    platform = str(identity.get("platform") or "")
    valid_platforms = (
        {"iPhone"} if match.group("platform") == "ios"
        else {"Linux armv8l"} if match.group("platform") == "android"
        else {"MacIntel"} if match.group("platform") == "macos"
        else {"MacIntel", "Win32"}
    )
    if platform not in valid_platforms:
        raise TlsProfileMismatchError(
            "TLS_PROFILE_MISMATCH: TLS platform is inconsistent with the selected profile"
        )
    if family in {"chrome", "edge"}:
        expected_ch_ua_platform = (
            '"Android"' if match.group("platform") == "android"
            else '"macOS"' if platform == "MacIntel" else '"Windows"'
        )
        if str(identity.get("secChUaPlatform") or "") != expected_ch_ua_platform:
            raise TlsProfileMismatchError(
                "TLS_PROFILE_MISMATCH: Client-Hints platform does not match the profile"
            )

    locale = str(identity.get("locale") or "").strip()
    languages = identity.get("languages")
    if not locale or not isinstance(languages, list) or not languages or str(languages[0]) != locale:
        raise TlsProfileMismatchError(
            "TLS_PROFILE_MISMATCH: Sentinel locale and language list are inconsistent"
        )
    timezone_id = str(identity.get("timezoneId") or "").strip()
    if not timezone_id:
        raise TlsProfileMismatchError(
            "TLS_PROFILE_MISMATCH: Sentinel timezone is missing"
        )
    accept_language = str(identity.get("acceptLanguage") or "").strip()
    if not accept_language:
        raise TlsProfileMismatchError(
            "TLS_PROFILE_MISMATCH: Sentinel accept-language is missing"
        )

    screen = identity.get("screen")
    if not isinstance(screen, dict):
        raise TlsProfileMismatchError(
            "TLS_PROFILE_MISMATCH: Sentinel screen identity is missing"
        )
    runtime_numbers = {
        "screen width": screen.get("width"),
        "screen height": screen.get("height"),
        "device pixel ratio": identity.get("devicePixelRatio", screen.get("devicePixelRatio")),
        "hardware concurrency": identity.get("hardwareConcurrency"),
        "device memory": identity.get("deviceMemory"),
        "color depth": identity.get("colorDepth"),
        "pixel depth": identity.get("pixelDepth"),
    }
    if any(
        not isinstance(value, (int, float)) or isinstance(value, bool) or value <= 0
        for value in runtime_numbers.values()
    ):
        raise TlsProfileMismatchError(
            "TLS_PROFILE_MISMATCH: Sentinel runtime dimensions are incomplete"
        )

    identity["userAgent"] = supplied_user_agent
    identity["languages"] = [str(value) for value in languages]
    identity["timezoneId"] = timezone_id
    identity["acceptLanguage"] = accept_language
    return identity


def runtime_user_agent_data(identity: dict[str, Any]) -> dict[str, Any] | None:
    configured = identity.get("userAgentData")
    return dict(configured) if isinstance(configured, dict) else None


def safari_version(version_token: str) -> str:
    """Convert canonical numeric curl_cffi Safari names to dotted versions."""

    digits = re.sub(r"\D", "", version_token)
    if len(digits) < 3:
        raise TlsProfileMismatchError(
            "TLS_PROFILE_MISMATCH: Safari profile version is not concrete"
        )
    return ".".join((digits[:2], digits[2], digits[3:]) if len(digits) > 3 else (digits[:2], digits[2]))


def session(profile: str, proxy: str | None) -> requests.Session:
    if proxy:
        return requests.Session(
            impersonate=profile,
            proxies={"http": proxy, "https": proxy},
            verify=False,
        )
    return requests.Session(
        impersonate=profile,
        verify=False,
    )


def request_headers(
    source_url: str,
    target_url: str,
    supplied: dict[str, Any] | None,
    user_agent: str,
    browser_identity: dict[str, Any],
) -> dict[str, str]:
    identity = validate_browser_identity(browser_identity, user_agent)
    source = urlparse(source_url)
    target = urlparse(target_url)
    source_origin = f"{source.scheme}://{source.netloc}"
    target_origin = f"{target.scheme}://{target.netloc}"
    headers = {str(k): str(v) for k, v in (supplied or {}).items()}
    headers.setdefault("user-agent", user_agent)
    headers.setdefault("accept-language", identity["acceptLanguage"])
    if identity.get("secChUa"):
        headers.setdefault("sec-ch-ua", str(identity["secChUa"]))
    if identity.get("secChUaMobile"):
        headers.setdefault("sec-ch-ua-mobile", str(identity["secChUaMobile"]))
    if identity.get("secChUaPlatform"):
        headers.setdefault("sec-ch-ua-platform", str(identity["secChUaPlatform"]))
    headers.setdefault("referer", source_url)
    headers.setdefault("accept", "*/*")
    headers.setdefault("sec-fetch-site", "same-origin" if source_origin == target_origin else "cross-site")
    headers.setdefault("sec-fetch-mode", "cors")
    headers.setdefault("sec-fetch-dest", "empty")
    if source_origin == target_origin and target.path.endswith("/req"):
        headers.setdefault("origin", target_origin)
        headers.setdefault("content-type", "text/plain;charset=UTF-8")
    return headers


def fetch_assets(client: requests.Session, page_url: str, user_agent: str) -> dict[str, str]:
    loader_response = client.get(
        SENTINEL_LOADER,
        headers={
            "user-agent": user_agent,
            "accept": "*/*",
            "referer": page_url,
            "sec-fetch-dest": "script",
            "sec-fetch-mode": "no-cors",
            "sec-fetch-site": "cross-site",
        },
        timeout=30,
    )
    loader_source = loader_response.text
    if loader_response.status_code != 200:
        raise RuntimeError(f"Sentinel loader HTTP {loader_response.status_code}")
    match = re.search(r"https://sentinel\.openai\.com/sentinel/[^\"']+/sdk\.js", loader_source)
    if not match:
        raise RuntimeError("Sentinel loader did not expose a versioned SDK URL")
    sdk_url = match.group(0)
    sdk_response = client.get(
        sdk_url,
        headers={
            "user-agent": user_agent,
            "accept": "*/*",
            "referer": SENTINEL_LOADER,
            "sec-fetch-dest": "script",
            "sec-fetch-mode": "no-cors",
            "sec-fetch-site": "same-origin",
        },
        timeout=30,
    )
    if sdk_response.status_code != 200:
        raise RuntimeError(f"Sentinel SDK HTTP {sdk_response.status_code}")
    return {
        "loaderUrl": SENTINEL_LOADER,
        "loaderSource": loader_source,
        "sdkUrl": sdk_url,
        "sdkSource": sdk_response.text,
    }


def cookie_from_header(header: str, name: str) -> str | None:
    for item in header.split(";"):
        key, separator, value = item.strip().partition("=")
        if separator and key == name:
            return value
    return None


def assets_from_har(path: Path) -> tuple[dict[str, str], dict[str, Any], dict[str, str]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    entries = data["log"]["entries"]
    loader = next(
        entry for entry in entries
        if entry["request"]["url"] == SENTINEL_LOADER and entry["response"]["status"] == 200
    )
    sdk = next(
        entry for entry in entries
        if re.search(r"https://sentinel\.openai\.com/sentinel/[^/]+/sdk\.js$", entry["request"]["url"])
        and entry["response"]["status"] == 200
        and entry["response"]["content"].get("text")
    )
    response = next(
        entry for entry in entries
        if entry["request"]["url"] == "https://sentinel.openai.com/backend-api/sentinel/req"
        and entry["response"]["status"] == 200
        and entry["response"]["content"].get("text")
    )
    page_entry = next(
        entry for entry in entries
        if entry["request"]["url"] == "https://auth.openai.com/create-account/password"
    )
    page_cookie_header = ";".join(
        header["value"] for header in page_entry["request"].get("headers", [])
        if header["name"].lower() == "cookie"
    )
    device_id = cookie_from_header(page_cookie_header, "oai-did")
    return (
        {
            "loaderUrl": SENTINEL_LOADER,
            "loaderSource": loader["response"]["content"]["text"],
            "sdkUrl": sdk["request"]["url"],
            "sdkSource": sdk["response"]["content"]["text"],
        },
        {
            "body": response["response"]["content"]["text"],
            "headers": {
                header["name"]: header["value"]
                for header in response["response"].get("headers", [])
                if not header["name"].startswith(":")
            },
            "url": response["request"]["url"],
            "status": response["response"]["status"],
        },
        {"oai-did": device_id} if device_id else {},
    )


def start_runtime(
    assets: dict[str, str],
    page_url: str,
    *,
    user_agent: str,
    browser_identity: dict[str, Any],
    cookies: dict[str, str] | None = None,
    debug: bool = False,
    node_command: str = "node",
    isolated_process_group: bool = False,
) -> tuple[subprocess.Popen[str], tempfile.NamedTemporaryFile[str]]:
    identity = validate_browser_identity(browser_identity, user_agent)
    screen = identity["screen"]
    user_agent_data = runtime_user_agent_data(identity)
    runtime_input = {
        "url": page_url,
        "html": "<!doctype html><html><head></head><body></body></html>",
        "browserIdentity": identity,
        "userAgent": user_agent,
        "platform": identity["platform"],
        "language": identity["locale"],
        "languages": identity["languages"],
        "timezoneId": identity["timezoneId"],
        "cookies": cookies or {},
        "debug": debug,
        "screenWidth": screen["width"],
        "screenHeight": screen["height"],
        "devicePixelRatio": identity.get("devicePixelRatio", screen.get("devicePixelRatio")),
        "hardwareConcurrency": identity["hardwareConcurrency"],
        "deviceMemory": identity["deviceMemory"],
        "colorDepth": identity["colorDepth"],
        "pixelDepth": identity["pixelDepth"],
        **assets,
    }
    if user_agent_data is not None:
        runtime_input["userAgentData"] = user_agent_data
    input_file = tempfile.NamedTemporaryFile(mode="w", suffix=".json")
    json.dump(runtime_input, input_file)
    input_file.flush()
    process_options = {
        "stdin": subprocess.PIPE,
        "stdout": subprocess.PIPE,
        "stderr": None,
        "text": True,
        "bufsize": 1,
    }
    if os.name == "nt":
        process_options["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    # The TLS worker owns the Unix process group. Inheriting it lets the
    # worker's group termination include this runtime without killing its
    # Python parent when the runtime is closed independently.
    elif isolated_process_group:
        process_options["start_new_session"] = True
    process = subprocess.Popen([node_command, str(RUNTIME), input_file.name], **process_options)
    return process, input_file


def send(process: subprocess.Popen[str], message: dict[str, Any]) -> None:
    assert process.stdin is not None
    process.stdin.write(json.dumps(message) + "\n")
    process.stdin.flush()


def run_call(
    process: subprocess.Popen[str],
    client: requests.Session | None,
    replay_response: dict[str, Any] | None,
    page_url: str,
    method: str,
    flow: str,
    user_agent: str,
    browser_identity: dict[str, Any],
) -> dict[str, Any]:
    send(process, {"type": "call", "method": method, "flow": flow})
    assert process.stdout is not None
    network_responses: list[dict[str, Any]] = []
    while True:
        line = process.stdout.readline()
        if not line:
            stderr = process.stderr.read() if process.stderr else ""
            raise RuntimeError(f"Sentinel runtime exited unexpectedly: {stderr[-1000:]}")
        message = json.loads(line)
        if message.get("type") == "request":
            request = message["request"]
            is_req = urlparse(request["url"]).path.endswith("/backend-api/sentinel/req")
            if replay_response is not None and is_req:
                reply = replay_response
            elif replay_response is not None:
                reply = {
                    "status": 200,
                    "url": request["url"],
                    "headers": {"content-type": "text/plain"},
                    "body": "",
                }
            else:
                assert client is not None
                response = client.request(
                    request["method"],
                    request["url"],
                    headers=request_headers(
                        request.get("sourceUrl", page_url),
                        request["url"],
                        request.get("headers"),
                        user_agent,
                        browser_identity,
                    ),
                    data=request.get("body") if request["method"] != "GET" else None,
                    timeout=45,
                    allow_redirects=False,
                )
                reply = {
                    "status": response.status_code,
                    "url": response.url,
                    "headers": dict(response.headers),
                    "body": response.text,
                }
            send(process, {
                "id": request["id"],
                "status": reply["status"],
                "url": reply.get("url", request["url"]),
                "headers": reply.get("headers", {}),
                "body": reply.get("body", ""),
            })
            network_responses.append({
                "method": request["method"],
                "url": request["url"],
                "status": reply["status"],
                "responseBodyLength": len(reply.get("body", "")),
            })
            continue
        if message.get("type") == "result":
            message["networkResponses"] = network_responses
            return message


def safe_value_summary(value: str | None) -> dict[str, Any]:
    if not value:
        return {"present": False}
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError:
        return {"present": True, "length": len(value), "json": False}
    return {
        "present": True,
        "length": len(value),
        "json": True,
        "keys": sorted(parsed) if isinstance(parsed, dict) else [],
        "flow": parsed.get("flow") if isinstance(parsed, dict) else None,
        "id_present": bool(parsed.get("id")) if isinstance(parsed, dict) else False,
        "error": (parsed.get("e") or "")[:240] if isinstance(parsed, dict) else "",
        "error_present": bool(parsed.get("e")) if isinstance(parsed, dict) else False,
    }


def terminate_process_tree(
    process: subprocess.Popen[str],
    timeout_seconds: float = 5,
) -> None:
    """Terminate the runtime and any descendants created by the SDK."""

    if process.poll() is not None:
        return
    pid = int(process.pid)
    if os.name == "nt":
        try:
            result = subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                timeout=timeout_seconds,
            )
        except subprocess.TimeoutExpired as error:
            raise RuntimeError(
                f"SENTINEL_RUNTIME_TERMINATE_TIMEOUT: taskkill timed out for PID {pid}"
            ) from error
        if result.returncode != 0 and process.poll() is None:
            raise RuntimeError(
                f"SENTINEL_RUNTIME_TERMINATE_FAILED: taskkill exited "
                f"{result.returncode} for PID {pid}"
            )
    else:
        try:
            process_group_id = os.getpgid(pid)
            if process_group_id == pid:
                os.killpg(process_group_id, signal.SIGKILL)
            else:
                for descendant_pid in descendant_pids(pid):
                    try:
                        os.kill(descendant_pid, signal.SIGKILL)
                    except ProcessLookupError:
                        continue
                os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    try:
        process.wait(timeout=timeout_seconds)
    except subprocess.TimeoutExpired as error:
        raise RuntimeError(
            f"SENTINEL_RUNTIME_STOP_TIMEOUT: PID {pid} did not exit"
        ) from error


def descendant_pids(root_pid: int) -> list[int]:
    """Return descendants deepest-first without crossing the process tree."""

    result = subprocess.run(
        ["ps", "-eo", "pid=,ppid="],
        check=False,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        return []
    children_by_parent: dict[int, list[int]] = {}
    for line in result.stdout.splitlines():
        fields = line.split()
        if len(fields) != 2:
            continue
        try:
            pid, parent_pid = (int(value) for value in fields)
        except ValueError:
            continue
        children_by_parent.setdefault(parent_pid, []).append(pid)

    descendants: list[int] = []

    def visit(parent_pid: int) -> None:
        for child_pid in children_by_parent.get(parent_pid, []):
            visit(child_pid)
            descendants.append(child_pid)

    visit(root_pid)
    return descendants


def main() -> int:
    parser = argparse.ArgumentParser(description="Run dynamic Sentinel SDK locally")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--har", type=Path, help="use Sentinel scripts and response from a HAR")
    source.add_argument("--online", action="store_true", help="download the current Sentinel SDK")
    parser.add_argument("--page-url", default="https://auth.openai.com/create-account/password")
    parser.add_argument("--flow", default="username_password_create")
    parser.add_argument("--method", choices=["token", "sessionObserverToken"], default="token")
    parser.add_argument("--debug", action="store_true")
    parser.add_argument("--browser-identity", type=Path, required=True)
    parser.add_argument("--device-id", required=True)
    parser.add_argument("--proxy")
    args = parser.parse_args()

    browser_identity = json.loads(args.browser_identity.read_text(encoding="utf-8"))
    user_agent = str(browser_identity.get("userAgent") or "").strip()
    browser_identity = validate_browser_identity(browser_identity, user_agent)
    client: requests.Session | None = None
    process: subprocess.Popen[str] | None = None
    input_file: tempfile.NamedTemporaryFile[str] | None = None
    try:
        replay_response = None
        if args.har:
            assets, replay_response, cookies = assets_from_har(args.har)
        else:
            client = session(browser_identity["profile"], args.proxy)
            assets = fetch_assets(client, args.page_url, user_agent)
        device_id = str(args.device_id).strip()
        if not device_id:
            raise RuntimeError("SENTINEL_DEVICE_ID_REQUIRED: provide --device-id")
        if client is not None:
            client.cookies.set("oai-did", device_id, domain=".openai.com", path="/")
        cookies = {**cookies, "oai-did": device_id}
        process, input_file = start_runtime(
            assets,
            args.page_url,
            user_agent=user_agent,
            browser_identity=browser_identity,
            cookies=cookies,
            debug=args.debug,
            isolated_process_group=True,
        )
        result = run_call(
            process,
            client,
            replay_response,
            args.page_url,
            args.method,
            args.flow,
            user_agent,
            browser_identity,
        )
        output = {
            "ok": bool(result.get("value"))
            and not result.get("errors")
            and not safe_value_summary(result.get("value")).get("error_present"),
            "sdk_url": assets["sdkUrl"],
            "method": args.method,
            "flow": args.flow,
            "value": safe_value_summary(result.get("value")),
            "request_count": result.get("requests"),
            "request_summaries": result.get("requestSummaries", []),
            "network_responses": result.get("networkResponses", []),
            "frame_created": result.get("frameCreated"),
            "environment": result.get("environment", {}),
            "runtime_errors": len(result.get("errors") or []),
            "runtime_error_messages": (result.get("errors") or [])[-3:],
        }
        print(json.dumps(output, ensure_ascii=False, indent=2))
        return 0 if output["ok"] else 1
    finally:
        try:
            if process is not None and process.poll() is None:
                try:
                    send(process, {"type": "shutdown"})
                    process.wait(timeout=2)
                except Exception:
                    terminate_process_tree(process)
        finally:
            if input_file is not None:
                input_file.close()
            if client is not None:
                client.close()


if __name__ == "__main__":
    raise SystemExit(main())
