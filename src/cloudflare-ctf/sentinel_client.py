"""Reusable dynamic Sentinel client for the authorized CTF environment."""

from __future__ import annotations

import json
from typing import Any

from curl_cffi import requests

from sentinel_dynamic import (
    fetch_assets,
    run_call,
    start_runtime,
    terminate_process_tree,
    validate_browser_identity,
)


class SentinelClient:
    """Load one live Sentinel SDK and keep its state for several flows."""

    def __init__(
        self,
        *,
        page_url: str,
        client: requests.Session,
        user_agent: str,
        browser_identity: dict[str, Any],
        device_id: str,
        node_command: str = "node",
    ) -> None:
        if client is None:
            error = RuntimeError(
                "SENTINEL_CLIENT_REQUIRED: SentinelClient requires the active TLS session"
            )
            error.code = "SENTINEL_CLIENT_REQUIRED"
            raise error
        self.page_url = page_url
        self.user_agent = str(user_agent or "").strip()
        self.browser_identity = validate_browser_identity(browser_identity, self.user_agent)
        resolved_device_id = str(device_id or "").strip()
        if not resolved_device_id:
            error = RuntimeError(
                "SENTINEL_DEVICE_ID_REQUIRED: SentinelClient requires an explicit device_id"
            )
            error.code = "SENTINEL_DEVICE_ID_REQUIRED"
            raise error
        self.client = client
        self.client.cookies.set("oai-did", resolved_device_id, domain=".openai.com", path="/")
        self.cookies = {"oai-did": resolved_device_id}
        self.assets = fetch_assets(self.client, page_url, self.user_agent)
        self.process, self.input_file = start_runtime(
            self.assets,
            page_url,
            user_agent=self.user_agent,
            browser_identity=self.browser_identity,
            cookies=self.cookies,
            node_command=node_command,
        )

    def _call(self, method: str, flow: str) -> str:
        result = run_call(
            self.process,
            self.client,
            None,
            self.page_url,
            method,
            flow,
            self.user_agent,
            self.browser_identity,
        )
        errors = result.get("errors") or []
        value = result.get("value")
        if errors:
            raise RuntimeError(f"Sentinel runtime error: {errors[-1]}")
        if not value:
            raise RuntimeError(f"Sentinel returned no value for flow {flow}")
        return value

    def token(self, flow: str) -> str:
        """Return the exact value for the OpenAI-Sentinel-Token header."""

        value = self._call("token", flow)
        parsed = json.loads(value)
        required = {"p", "t", "c", "id", "flow"}
        if not required.issubset(parsed):
            raise RuntimeError(f"Incomplete Sentinel token keys: {sorted(parsed)}")
        return value

    def session_observer_token(self, flow: str) -> str:
        """Return the exact value for the OpenAI-Sentinel-SO-Token header."""

        value = self._call("sessionObserverToken", flow)
        parsed = json.loads(value)
        required = {"so", "c", "id", "flow"}
        if not required.issubset(parsed):
            raise RuntimeError(f"Incomplete Sentinel SO token keys: {sorted(parsed)}")
        return value

    def headers(self, flow: str, include_session_observer: bool = False) -> dict[str, str]:
        headers = {"OpenAI-Sentinel-Token": self.token(flow)}
        if include_session_observer:
            headers["OpenAI-Sentinel-SO-Token"] = self.session_observer_token(flow)
        return headers

    def close(self) -> None:
        try:
            if self.process.poll() is None:
                try:
                    assert self.process.stdin is not None
                    self.process.stdin.write(json.dumps({"type": "shutdown"}) + "\n")
                    self.process.stdin.flush()
                    self.process.wait(timeout=2)
                except Exception:
                    terminate_process_tree(self.process)
        finally:
            self.input_file.close()

    def __enter__(self) -> "SentinelClient":
        return self

    def __exit__(self, _type: Any, _value: Any, _traceback: Any) -> None:
        self.close()
