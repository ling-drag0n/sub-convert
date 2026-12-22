import path from "node:path";
import { redactSensitive } from "./redact.mjs";

export function runtimeErrorText(error, { sensitiveValues = [] } = {}) {
  const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(String(error?.code || "")) ? error.code : "";
  const message = diagnosticText(error?.message || error || "Unknown runtime error", sensitiveValues, 800);
  return code && !message.includes(code) ? `${code}: ${message}` : message;
}

export function runtimeDiagnosticText(error, { sensitiveValues = [] } = {}) {
  const source = error?.diagnostics;
  if (!source || typeof source !== "object") return "";
  const safe = diagnosticFields(source, sensitiveValues);
  if (!Object.keys(safe).length) return "";
  let encoded = JSON.stringify(safe);
  for (const field of ["stdout", "stderr", "stderrTail", "candidates", "frames"]) {
    if (encoded.length <= 2_000) break;
    delete safe[field];
    safe.truncated = true;
    encoded = JSON.stringify(safe);
  }
  return encoded;
}

function diagnosticFields(source, sensitiveValues) {
  const safe = {};
  for (const key of ["operation", "exceptionType", "systemCode", "signal", "reason", "candidate"]) {
    if (typeof source[key] === "string") safe[key] = diagnosticText(source[key], sensitiveValues, 100);
  }
  for (const key of ["errno", "exitCode", "status", "timeoutMs"]) {
    if (Number.isInteger(source[key])) safe[key] = source[key];
  }
  for (const key of ["retryable", "cleanupVerified", "descendantsVerified"]) {
    if (typeof source[key] === "boolean") safe[key] = source[key];
  }
  for (const key of ["stderrTail", "stderr", "stdout"]) {
    if (typeof source[key] === "string") safe[key] = diagnosticText(source[key], sensitiveValues, 500);
  }
  if (Array.isArray(source.frames)) {
    safe.frames = source.frames.slice(-5).map((frame) => ({
      file: path.posix.basename(String(frame?.file || "").replaceAll("\\", "/")).slice(0, 100),
      line: Number.isInteger(frame?.line) ? frame.line : 0,
      function: String(frame?.function || "").replace(/[^A-Za-z0-9_<>]/g, "").slice(0, 80),
    }));
  }
  if (Array.isArray(source.candidates)) {
    safe.candidates = source.candidates.slice(0, 2).map((item) => diagnosticFields({
      candidate: item?.candidate, reason: item?.reason, systemCode: item?.errorCode,
      status: item?.status, signal: item?.signal, timeoutMs: item?.timeoutMs,
      stderr: item?.stderr, stdout: item?.stdout,
      cleanupVerified: item?.cleanupVerified,
    }, sensitiveValues));
  }
  return safe;
}

function diagnosticText(value, sensitiveValues, limit) {
  return redactSensitive(String(value || ""), { sensitiveValues })
    .replace(/(?:https?|socks5h?):\/\/[^\s"'<>]+/gi, "<url>")
    .replace(/[\r\n\x00-\x08\x0b\x0c\x0e-\x1f]/g, " ")
    .slice(0, limit);
}
