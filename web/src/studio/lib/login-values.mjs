// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
function loginText(...e) {
  for (const t of e) if (typeof t == "string" && t.trim()) return t.trim();
  return "";
}
function firstLoginValue(...e) {
  for (const t of e) if (t != null && !(typeof t == "string" && !t.trim())) return t;
}
function isLoginObject(value) {
  return !!value && typeof value == "object" && !Array.isArray(value);
}
function normalizeDiagnosticCode(value, fallback = "") {
  const n = loginText(value).toLowerCase();
  return /^[a-z0-9_-]{1,80}$/.test(n) ? n : fallback;
}
function diagnosticText(...e) {
  for (const t of e) {
    if (typeof t == "string" && t.trim()) return t.trim();
    if (isLoginObject(t)) {
      const n = loginText(t.message, t.reason, t.summary, t.description);
      if (n) return n;
    }
  }
  return "";
}
export { diagnosticText, firstLoginValue, isLoginObject, loginText, normalizeDiagnosticCode };
