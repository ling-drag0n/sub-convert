const PROFILE_PATTERNS = Object.freeze([
  ["chrome", /^chrome(\d+)([a-z]?)(?:_(android|macos))?$/i],
  ["edge", /^edge(\d+)([a-z]?)$/i],
  ["safari", /^safari(\d{3,})(?:_(ios))?$/i],
  ["firefox", /^firefox(\d+)([a-z]?)$/i],
  ["tor", /^tor(\d+)([a-z]?)$/i],
]);

const FAMILY_ORDER = Object.freeze({
  chrome: 0,
  edge: 1,
  safari: 2,
  firefox: 3,
  tor: 4,
});

export function parseBrowserProfile(value) {
  const profile = canonicalBrowserProfile(value);
  if (!profile) return null;
  for (const [family, pattern] of PROFILE_PATTERNS) {
    const match = pattern.exec(profile);
    if (!match) continue;
    const versionParts = family === "safari"
      ? [Number(match[1].slice(0, 2)), ...Array.from(match[1].slice(2), Number)]
      : [Number(match[1])];
    const mobile = family === "chrome"
      ? match[3] === "android"
      : family === "safari" && match[2] === "ios";
    const platform = mobile
      ? family === "safari" ? "ios" : "android"
      : family === "chrome" && match[3] === "macos" ? "macos" : "desktop";
    return Object.freeze({
      profile,
      family,
      version: versionParts,
      major: versionParts[0],
      suffix: family === "chrome" || family === "edge" || family === "firefox" || family === "tor"
        ? String(match[2] || "")
        : "",
      mobile,
      platform,
      chromium: family === "chrome" || family === "edge",
    });
  }
  return null;
}

export function isConcreteBrowserProfile(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  return Boolean(raw && raw === canonicalBrowserProfile(raw) && parseBrowserProfile(raw));
}

export function canonicalBrowserProfile(value) {
  const profile = String(value ?? "").trim().toLowerCase();
  // BrowserTypeLiteral 同时列出带下划线的 Safari 旧拼法，规范化后只占一个候选。
  return profile.replace(/^safari(\d+)_(\d+)(_ios)?$/, "safari$1$2$3");
}

export function compareBrowserProfiles(left, right) {
  const a = parseBrowserProfile(left);
  const b = parseBrowserProfile(right);
  if (!a || !b) return String(left).localeCompare(String(right));
  const familyOrder = FAMILY_ORDER[a.family] - FAMILY_ORDER[b.family];
  if (familyOrder) return familyOrder;
  const length = Math.max(a.version.length, b.version.length);
  for (let index = 0; index < length; index += 1) {
    const versionOrder = (b.version[index] || 0) - (a.version[index] || 0);
    if (versionOrder) return versionOrder;
  }
  return b.suffix.localeCompare(a.suffix) || a.profile.localeCompare(b.profile);
}

export function latestProfilesByFamily(profiles) {
  const latest = new Map();
  for (const profile of profiles || []) {
    const canonical = canonicalBrowserProfile(profile);
    const descriptor = parseBrowserProfile(canonical);
    if (!descriptor) continue;
    const current = latest.get(descriptor.family);
    if (!current || compareBrowserProfiles(canonical, current) < 0) {
      latest.set(descriptor.family, canonical);
    }
  }
  return new Set(latest.values());
}
