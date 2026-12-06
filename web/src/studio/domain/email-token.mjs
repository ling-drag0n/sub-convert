// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
function firstTokenString(...e) {
  for (const t of e) if (typeof t == "string" && t.trim()) return t.trim();
  return "";
}
function collectEmailTokens(records) {
  const t = [],
    n = new Set();
  for (const [o, i] of (Array.isArray(records) ? records : []).entries()) {
    const a = firstTokenString(i?.email, i?.name, `account_${o + 1}`),
      s = [["rt", firstTokenString(i?.refreshToken, i?.refresh_token)], ["at", firstTokenString(i?.accessToken, i?.access_token)]];
    for (const [c, u] of s) {
      if (!u) continue;
      const d = `${a.toLowerCase()}\0${c}\0${u}`;
      n.has(d) || (n.add(d), t.push({
        email: a,
        type: c,
        value: u
      }));
    }
  }
  return t;
}
function filterEmailTokens(rows, options = {}) {
  const n = options.includeRefresh !== false,
    o = options.includeAccess !== false;
  return (Array.isArray(rows) ? rows : []).filter(i => i.type === "rt" && n || i.type === "at" && o);
}
function maskEmailToken(value) {
  return String(value || "") ? "****************" : "";
}
function serializeEmailTokens(rows, options = {}) {
  const n = !!options.masked;
  return filterEmailTokens(rows, options).map(o => `${o.email}---${o.type}---${n ? maskEmailToken(o.value) : o.value}`).join(`
`);
}
function emailTokenStatistics(rows) {
  const t = Array.isArray(rows) ? rows : [];
  return {
    accounts: new Set(t.map(n => n.email.toLowerCase())).size,
    refreshTokens: t.filter(n => n.type === "rt").length,
    accessTokens: t.filter(n => n.type === "at").length,
    rows: t.length
  };
}
export { collectEmailTokens, emailTokenStatistics, serializeEmailTokens };
