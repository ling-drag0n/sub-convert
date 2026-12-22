import errno
import importlib.util
import io
import json
from pathlib import Path
import sys
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
WORKER_PATH = ROOT / "src" / "tls_transport.py"


def load_worker_module():
    spec = importlib.util.spec_from_file_location("tls_transport_worker_errors_test", WORKER_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


class BlockingWorker:
    close_calls = 0

    def __init__(self):
        self.close_calls = 0

    def configure(self, *_args, **_kwargs):
        raise BlockingIOError(
            errno.EAGAIN,
            "connect http://user:fixture-password@proxy.test/?token=fixture-token "
            "password=fixture-password",
        )

    def close(self):
        self.close_calls += 1


class CodedWorker:
    def __init__(self):
        self.close_calls = 0

    def request(self, _message):
        error = RuntimeError(
            "request failed with token=fixture-token password=fixture-password"
        )
        error.code = "EXISTING_CODE"
        raise error

    def close(self):
        self.close_calls += 1


class CloseFailureWorker:
    def __init__(self):
        self.close_calls = 0

    def configure(self, *_args, **_kwargs):
        raise RuntimeError("primary fixture failure")

    def close(self):
        self.close_calls += 1
        raise RuntimeError("close fixture secret")


class TlsWorkerErrorTests(unittest.TestCase):
    def run_main(self, module, worker_class, input_text):
        stdout = io.StringIO()
        with (
            mock.patch.object(module, "Worker", worker_class),
            mock.patch.object(sys, "stdin", io.StringIO(input_text)),
            mock.patch.object(sys, "stdout", stdout),
        ):
            module.main()
        return [json.loads(line) for line in stdout.getvalue().splitlines()]

    def test_resource_error_is_structured_and_following_requests_survive(self):
        module = load_worker_module()
        lines = self.run_main(
            module,
            BlockingWorker,
            "\n".join([
                json.dumps({
                    "id": "first",
                    "operation": "configure",
                    "proxy": "http://user:fixture-password@proxy.test",
                }),
                "{not-json}",
                json.dumps({"id": "close", "operation": "close"}),
            ]) + "\n",
        )
        self.assertEqual(len(lines), 3)
        self.assertEqual(lines[0]["id"], "first")
        self.assertFalse(lines[0]["ok"])
        self.assertEqual(lines[0]["code"], "PYTHON_RESOURCE_UNAVAILABLE")
        self.assertEqual(lines[0]["diagnostics"]["operation"], "configure")
        self.assertEqual(lines[0]["diagnostics"]["exceptionType"], "BlockingIOError")
        self.assertEqual(lines[0]["diagnostics"]["errno"], errno.EAGAIN)
        self.assertFalse(lines[0]["diagnostics"]["retryable"])
        self.assertTrue(lines[0]["diagnostics"]["frames"])
        self.assertIsNone(lines[1]["id"])
        self.assertEqual(lines[1]["diagnostics"]["operation"], "parse")
        self.assertEqual(lines[2]["id"], "close")
        self.assertTrue(lines[2]["ok"])
        self.assertNotIn("fixture-password", lines[0]["error"])
        self.assertNotIn("fixture-token", lines[0]["error"])

    def test_existing_code_is_preserved_and_sensitive_text_is_redacted(self):
        module = load_worker_module()
        lines = self.run_main(
            module,
            CodedWorker,
            json.dumps({"id": "coded", "operation": "request"}) + "\n",
        )
        self.assertEqual(lines[0]["code"], "EXISTING_CODE")
        self.assertNotIn("fixture-token", lines[0]["error"])
        self.assertNotIn("fixture-password", lines[0]["error"])
        self.assertEqual(lines[0]["diagnostics"]["operation"], "request")
        self.assertLessEqual(len(lines[0]["error"]), module.MAX_ERROR_MESSAGE_LENGTH)

    def test_final_close_failure_does_not_mask_request_error(self):
        module = load_worker_module()
        lines = self.run_main(
            module,
            CloseFailureWorker,
            json.dumps({"id": "primary", "operation": "configure"}) + "\n",
        )
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]["id"], "primary")
        self.assertIn("primary fixture failure", lines[0]["error"])
        self.assertNotIn("close fixture secret", lines[0]["error"])


if __name__ == "__main__":
    unittest.main()
