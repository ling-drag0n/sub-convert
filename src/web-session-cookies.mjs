const SESSION_COOKIE = "__Secure-next-auth.session-token";
const SESSION_CHUNK = /^__Secure-next-auth\.session-token\.(0|[1-9]\d*)$/;

export function hasWebSessionCookie(jar, url) {
  const names = new Set(jar.namesFor(url));
  if (names.has(SESSION_COOKIE) && jar.value(SESSION_COOKIE, url)) return true;

  const chunks = [];
  for (const name of names) {
    const match = SESSION_CHUNK.exec(name);
    if (!match) continue;
    if (!jar.value(name, url)) return false;
    const index = Number(match[1]);
    if (!Number.isSafeInteger(index)) return false;
    chunks.push(index);
  }
  chunks.sort((a, b) => a - b);
  // 分片必须从 0 连续存在；单独残留的 .1 不是完整 Session。
  return chunks.length > 0 && chunks.every((value, index) => value === index);
}
