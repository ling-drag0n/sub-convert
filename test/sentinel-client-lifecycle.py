import importlib
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
SENTINEL_DIR = ROOT / "src" / "cloudflare-ctf"
sys.path.insert(0, str(SENTINEL_DIR))
sys.path.insert(0, str(ROOT / "src"))

import tls_transport
import sentinel_client
import sentinel_dynamic


IDENTITY = {
    "profile": "chrome145",
    "browserMajorVersion": 145,
    "userAgent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36"
    ),
    "secChUa": '"Not:A-Brand";v="99", "Google Chrome";v="145", "Chromium";v="145"',
    "secChUaMobile": "?0",
    "secChUaPlatform": '"macOS"',
    "locale": "zh-CN",
    "languages": ["zh-CN", "zh", "en"],
    "acceptLanguage": "zh-CN,zh;q=0.9,en;q=0.8",
    "timezoneId": "Asia/Shanghai",
    "platform": "MacIntel",
    "userAgentData": {
        "brands": [
            {"brand": "Not:A-Brand", "version": "99"},
            {"brand": "Google Chrome", "version": "145"},
            {"brand": "Chromium", "version": "145"},
        ],
        "mobile": False,
        "platform": "macOS",
    },
    "screen": {"width": 1440, "height": 900, "devicePixelRatio": 2},
    "hardwareConcurrency": 10,
    "deviceMemory": 16,
    "colorDepth": 30,
    "pixelDepth": 30,
}


class FakeSentinelClient:
    instances = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.closed = False
        self.token_calls = []
        self.so_token_calls = []
        type(self).instances.append(self)

    def token(self, flow):
        self.token_calls.append(flow)
        return '{"p":"p","t":"t","c":"c","id":"device","flow":"%s"}' % flow

    def session_observer_token(self, flow):
        self.so_token_calls.append(flow)
        return '{"so":"so","c":"c","id":"device","flow":"%s"}' % flow

    def close(self):
        self.closed = True


class FakeSession:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.closed = False

    def close(self):
        self.closed = True


class FakeRequests:
    Session = FakeSession


class FakeCookies:
    def __init__(self):
        self.values = {}

    def set(self, name, value, **_kwargs):
        self.values[name] = value


class FakeClient:
    def __init__(self):
        self.cookies = FakeCookies()
        self.closed = False

    def close(self):
        self.closed = True


class FakeProcess:
    def poll(self):
        return 0


class FakeInputFile:
    def close(self):
        pass


class SentinelClientLifecycleTest(unittest.TestCase):
    def setUp(self):
        FakeSentinelClient.instances.clear()
        self.original_worker_client = tls_transport.SentinelClient
        tls_transport.SentinelClient = FakeSentinelClient

    def tearDown(self):
        tls_transport.SentinelClient = self.original_worker_client

    def test_worker_reuses_one_runtime_for_one_identity(self):
        worker = tls_transport.Worker()
        worker.session = object()
        message = {
            "browserIdentity": IDENTITY,
            "userAgent": IDENTITY["userAgent"],
            "deviceID": "attempt-device-1",
            "pageUrl": "https://auth.openai.com/create-account/password",
            "flow": "password",
        }

        first = worker.generate_sentinel_tokens(message)
        second = worker.generate_sentinel_tokens({**message, "flow": "otp"})

        self.assertEqual(len(FakeSentinelClient.instances), 1)
        self.assertEqual(first["soToken"] is not None, True)
        self.assertEqual(second["soToken"] is not None, True)
        self.assertEqual(FakeSentinelClient.instances[0].token_calls, ["password", "otp"])
        self.assertFalse(FakeSentinelClient.instances[0].closed)

    def test_identity_change_closes_old_runtime(self):
        worker = tls_transport.Worker()
        worker.session = object()
        base = {
            "browserIdentity": IDENTITY,
            "userAgent": IDENTITY["userAgent"],
            "deviceID": "attempt-device-1",
            "pageUrl": "https://auth.openai.com/create-account/password",
        }

        worker.generate_sentinel_tokens(base)
        old = FakeSentinelClient.instances[0]
        worker.generate_sentinel_tokens({**base, "deviceID": "attempt-device-2"})

        self.assertTrue(old.closed)
        self.assertEqual(len(FakeSentinelClient.instances), 2)

    def test_same_origin_page_change_reuses_runtime(self):
        worker = tls_transport.Worker()
        worker.session = object()
        base = {
            "browserIdentity": IDENTITY,
            "userAgent": IDENTITY["userAgent"],
            "deviceID": "attempt-device-1",
            "pageUrl": "https://auth.openai.com/create-account/password",
        }

        worker.generate_sentinel_tokens(base)
        worker.generate_sentinel_tokens({
            **base,
            "pageUrl": "https://auth.openai.com/email-verification",
        })

        self.assertEqual(len(FakeSentinelClient.instances), 1)
        self.assertFalse(FakeSentinelClient.instances[0].closed)

    def test_missing_device_id_is_explicit_error(self):
        worker = tls_transport.Worker()
        worker.session = object()
        with self.assertRaisesRegex(RuntimeError, "SENTINEL_DEVICE_ID_REQUIRED"):
            worker.generate_sentinel_tokens({
                "browserIdentity": IDENTITY,
                "userAgent": IDENTITY["userAgent"],
            })

    def test_worker_rejects_missing_identity_or_user_agent(self):
        worker = tls_transport.Worker()
        worker.session = object()
        with self.assertRaisesRegex(RuntimeError, "TLS_PROFILE_MISMATCH"):
            worker.generate_sentinel_tokens({
                "browserIdentity": {},
                "userAgent": IDENTITY["userAgent"],
                "deviceID": "attempt-device-1",
            })
        with self.assertRaisesRegex(RuntimeError, "TLS_PROFILE_MISMATCH"):
            worker.generate_sentinel_tokens({
                "browserIdentity": IDENTITY,
                "userAgent": "",
                "deviceID": "attempt-device-1",
            })

    def test_configure_releases_runtime_and_session(self):
        original_requests = tls_transport.requests
        tls_transport.requests = FakeRequests
        try:
            worker = tls_transport.Worker()
            old_session = FakeSession()
            old_runtime = FakeSentinelClient()
            worker.session = old_session
            worker.sentinel_client = old_runtime
            worker.sentinel_client_key = "old"
            worker.configure(None, "chrome145")
            self.assertTrue(old_runtime.closed)
            self.assertTrue(old_session.closed)
            self.assertIsNot(worker.session, old_session)
            self.assertIsNone(worker.sentinel_client)
            self.assertIsNone(worker.sentinel_client_key)
        finally:
            tls_transport.requests = original_requests


class SentinelClientContractTest(unittest.TestCase):
    def test_sentinel_client_requires_explicit_device_id(self):
        client = FakeClient()
        with self.assertRaisesRegex(RuntimeError, "SENTINEL_DEVICE_ID_REQUIRED"):
            sentinel_client.SentinelClient(
                page_url="https://auth.openai.com/create-account/password",
                client=client,
                user_agent=IDENTITY["userAgent"],
                browser_identity=IDENTITY,
                device_id="",
            )

    def test_sentinel_client_requires_active_tls_session(self):
        with self.assertRaisesRegex(RuntimeError, "SENTINEL_CLIENT_REQUIRED"):
            sentinel_client.SentinelClient(
                page_url="https://auth.openai.com/create-account/password",
                client=None,
                user_agent=IDENTITY["userAgent"],
                browser_identity=IDENTITY,
                device_id="attempt-device-1",
            )

    def test_sentinel_client_requires_explicit_identity_and_user_agent(self):
        client = FakeClient()
        with self.assertRaisesRegex(RuntimeError, "TLS_PROFILE_MISMATCH"):
            sentinel_client.SentinelClient(
                page_url="https://auth.openai.com/create-account/password",
                client=client,
                user_agent="",
                browser_identity=IDENTITY,
                device_id="attempt-device-1",
            )
        with self.assertRaisesRegex(RuntimeError, "TLS_PROFILE_MISMATCH"):
            sentinel_client.SentinelClient(
                page_url="https://auth.openai.com/create-account/password",
                client=client,
                user_agent=IDENTITY["userAgent"],
                browser_identity={},
                device_id="attempt-device-1",
            )

    def test_request_headers_rejects_missing_identity(self):
        with self.assertRaisesRegex(RuntimeError, "TLS_PROFILE_MISMATCH"):
            sentinel_dynamic.request_headers(
                "https://auth.openai.com/create-account/password",
                "https://sentinel.openai.com/backend-api/sentinel/req",
                {},
                IDENTITY["userAgent"],
                {},
            )

    def test_runtime_receives_identity_values(self):
        client = FakeClient()
        original_fetch_assets = sentinel_client.fetch_assets
        original_start_runtime = sentinel_client.start_runtime
        captured = {}

        sentinel_client.fetch_assets = lambda *_args, **_kwargs: {}

        def fake_start_runtime(*args, **kwargs):
            captured.update(kwargs)
            return FakeProcess(), FakeInputFile()

        sentinel_client.start_runtime = fake_start_runtime
        try:
            instance = sentinel_client.SentinelClient(
                page_url="https://auth.openai.com/create-account/password",
                client=client,
                user_agent=IDENTITY["userAgent"],
                browser_identity=IDENTITY,
                device_id="attempt-device-1",
            )
            self.assertEqual(captured["user_agent"], IDENTITY["userAgent"])
            self.assertEqual(captured["browser_identity"], IDENTITY)
            self.assertEqual(captured["cookies"], {"oai-did": "attempt-device-1"})
            instance.close()
        finally:
            sentinel_client.fetch_assets = original_fetch_assets
            sentinel_client.start_runtime = original_start_runtime

    def test_windows_tree_termination_rejects_taskkill_failure(self):
        process = mock.Mock()
        process.pid = 4321
        process.poll.return_value = None
        result = subprocess.CompletedProcess(["taskkill"], 1)

        with mock.patch.object(sentinel_dynamic.os, "name", "nt"), mock.patch.object(
            sentinel_dynamic.subprocess,
            "run",
            return_value=result,
        ):
            with self.assertRaisesRegex(
                RuntimeError,
                "SENTINEL_RUNTIME_TERMINATE_FAILED",
            ):
                sentinel_dynamic.terminate_process_tree(process)

        process.wait.assert_not_called()

    def test_windows_tree_termination_waits_with_a_bound(self):
        process = mock.Mock()
        process.pid = 4322
        process.poll.return_value = None
        result = subprocess.CompletedProcess(["taskkill"], 0)

        with mock.patch.object(sentinel_dynamic.os, "name", "nt"), mock.patch.object(
            sentinel_dynamic.subprocess,
            "run",
            return_value=result,
        ) as taskkill:
            sentinel_dynamic.terminate_process_tree(process, timeout_seconds=3)

        self.assertEqual(taskkill.call_args.kwargs["timeout"], 3)
        process.wait.assert_called_once_with(timeout=3)


if __name__ == "__main__":
    unittest.main()
