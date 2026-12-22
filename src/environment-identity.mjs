import { createHash } from "node:crypto";
import {
  canonicalBrowserProfile,
  parseBrowserProfile,
} from "./browser-profile.mjs";
const DEFAULT_LOCALE = "zh-CN";
const DEFAULT_TIMEZONE = "Asia/Shanghai";
const PROFILE_HTTP_IDENTITIES = Object.freeze({
  chrome99: Object.freeze({
    fullVersion: "99.0.4844.51",
    secChUa: '" Not A;Brand";v="99", "Chromium";v="99", "Google Chrome";v="99"',
  }),
  chrome100: Object.freeze({
    fullVersion: "100.0.4896.75",
    secChUa: '" Not A;Brand";v="99", "Chromium";v="100", "Google Chrome";v="100"',
  }),
  chrome101: Object.freeze({
    fullVersion: "101.0.4951.67",
    secChUa: '" Not A;Brand";v="99", "Chromium";v="101", "Google Chrome";v="101"',
  }),
  chrome104: Object.freeze({
    fullVersion: "104.0.0.0",
    secChUa: '"Chromium";v="104", " Not A;Brand";v="99", "Google Chrome";v="104"',
  }),
  chrome107: Object.freeze({
    fullVersion: "107.0.0.0",
    secChUa: '"Google Chrome";v="107", "Chromium";v="107", "Not=A?Brand";v="24"',
  }),
  chrome110: Object.freeze({
    fullVersion: "110.0.0.0",
    secChUa: '"Chromium";v="110", "Not A(Brand";v="24", "Google Chrome";v="110"',
  }),
  chrome116: Object.freeze({
    fullVersion: "116.0.0.0",
    secChUa: '"Chromium";v="116", "Not)A;Brand";v="24", "Google Chrome";v="116"',
  }),
  chrome119: Object.freeze({
    fullVersion: "119.0.0.0",
    secChUa: '"Google Chrome";v="119", "Chromium";v="119", "Not?A_Brand";v="24"',
  }),
  chrome120: Object.freeze({
    fullVersion: "120.0.0.0",
    secChUa: '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
  }),
  chrome123: Object.freeze({
    fullVersion: "123.0.0.0",
    secChUa: '"Google Chrome";v="123", "Not:A-Brand";v="8", "Chromium";v="123"',
  }),
  chrome124: Object.freeze({
    fullVersion: "124.0.0.0",
    secChUa: '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
  }),
  chrome131: Object.freeze({
    fullVersion: "131.0.0.0",
    secChUa: '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
  }),
  chrome133a: Object.freeze({
    fullVersion: "133.0.0.0",
    secChUa: '"Not(A:Brand";v="99", "Google Chrome";v="133", "Chromium";v="133"',
  }),
  chrome136: Object.freeze({
    fullVersion: "136.0.0.0",
    secChUa: '"Chromium";v="136", "Google Chrome";v="136", "Not.A/Brand";v="99"',
  }),
  chrome142: Object.freeze({
    fullVersion: "142.0.0.0",
    secChUa: '"Chromium";v="142", "Google Chrome";v="142", "Not_A Brand";v="99"',
  }),
  chrome145: Object.freeze({
    fullVersion: "145.0.0.0",
    secChUa: '"Not:A-Brand";v="99", "Google Chrome";v="145", "Chromium";v="145"',
  }),
  chrome146: Object.freeze({
    fullVersion: "146.0.0.0",
    secChUa: '"Chromium";v="146", "Not-A.Brand";v="24", "Google Chrome";v="146"',
  }),
});
const DESKTOP_TRAITS = Object.freeze([
  Object.freeze({
    screen: Object.freeze({ width: 1920, height: 1080 }),
    devicePixelRatio: 1,
    hardwareConcurrency: 8,
    deviceMemory: 8,
  }),
  Object.freeze({
    screen: Object.freeze({ width: 2560, height: 1440 }),
    devicePixelRatio: 1,
    hardwareConcurrency: 12,
    deviceMemory: 16,
  }),
  Object.freeze({
    screen: Object.freeze({ width: 1440, height: 900 }),
    devicePixelRatio: 2,
    hardwareConcurrency: 8,
    deviceMemory: 8,
  }),
  Object.freeze({
    screen: Object.freeze({ width: 1680, height: 1050 }),
    devicePixelRatio: 1,
    hardwareConcurrency: 4,
    deviceMemory: 8,
  }),
  Object.freeze({
    screen: Object.freeze({ width: 1920, height: 1200 }),
    devicePixelRatio: 2,
    hardwareConcurrency: 10,
    deviceMemory: 16,
  }),
]);
const MOBILE_TRAITS = Object.freeze({
  ios: Object.freeze({
    screen: Object.freeze({ width: 390, height: 844 }),
    devicePixelRatio: 3,
    hardwareConcurrency: 6,
    deviceMemory: 4,
  }),
  android: Object.freeze({
    screen: Object.freeze({ width: 412, height: 915 }),
    devicePixelRatio: 2.625,
    hardwareConcurrency: 8,
    deviceMemory: 8,
  }),
});

export function createAttemptIdentity({
  attemptId,
  profile,
  locale = DEFAULT_LOCALE,
  languages,
  acceptLanguage,
  timezoneId = DEFAULT_TIMEZONE,
} = {}) {
  const normalizedAttemptId = String(attemptId || "").trim();
  if (!normalizedAttemptId) {
    throw identityError(
      "ENVIRONMENT_ATTEMPT_REQUIRED",
      "attemptId must be provided for a temporary authorization environment",
    );
  }

  const normalizedProfile = canonicalBrowserProfile(profile);
  const descriptor = parseBrowserProfile(normalizedProfile);
  if (!descriptor) {
    throw identityError(
      "ENVIRONMENT_PROFILE_REQUIRED",
      "profile must be an explicit concrete curl_cffi browser profile",
    );
  }

  const browserMajorVersion = descriptor.major;
  const normalizedLocale = String(locale || DEFAULT_LOCALE).trim() || DEFAULT_LOCALE;
  const normalizedLanguages = normalizeLanguages(languages, normalizedLocale);
  const normalizedAcceptLanguage =
    String(acceptLanguage || "").trim() || buildAcceptLanguage(normalizedLanguages);
  const normalizedTimezone = String(timezoneId || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE;
  const seed = [
    "sub-convert-attempt-identity-v1",
    normalizedAttemptId,
    normalizedProfile,
    normalizedLocale,
    normalizedLanguages.join(","),
    normalizedTimezone,
  ].join("\x1f");
  const digest = createHash("sha256").update(seed, "utf8").digest("hex");
  const trait = descriptor.mobile
    ? MOBILE_TRAITS[descriptor.platform]
    : DESKTOP_TRAITS[pickIndex(digest, 0, DESKTOP_TRAITS.length)];
  const usesMacOs = !descriptor.mobile && (
    descriptor.platform === "macos" || descriptor.family === "safari" || browserMajorVersion >= 119
  );
  const os = descriptor.platform === "ios"
    ? "ios"
    : descriptor.platform === "android"
      ? "android"
      : usesMacOs ? "macos" : "windows";
  const platformToken = descriptor.platform === "ios"
    ? `iPhone; CPU iPhone OS ${descriptor.version.join("_")} like Mac OS X`
    : descriptor.platform === "android"
      ? "Linux; Android 13; Pixel 7"
      : usesMacOs
        ? "Macintosh; Intel Mac OS X 10_15_7"
        : "Windows NT 10.0; Win64; x64";
  const platform = descriptor.platform === "ios"
    ? "iPhone"
    : descriptor.platform === "android"
      ? "Linux armv8l"
      : usesMacOs ? "MacIntel" : "Win32";
  const osVersion = descriptor.platform === "ios"
    ? [...descriptor.version, ...Array(Math.max(0, 3 - descriptor.version.length)).fill(0)].join(".")
    : descriptor.platform === "android"
      ? "13.0.0"
      : usesMacOs ? "15.7.0" : "10.0";
  const fullVersion = descriptor.family === "safari"
    ? descriptor.version.join(".")
    : `${browserMajorVersion}.0.0.0`;
  const httpIdentity = PROFILE_HTTP_IDENTITIES[normalizedProfile] || {
    fullVersion,
    secChUa: descriptor.family === "edge"
      ? `"Chromium";v="${browserMajorVersion}", "Microsoft Edge";v="${browserMajorVersion}"`
      : `"Chromium";v="${browserMajorVersion}", "Not-A.Brand";v="24", "Google Chrome";v="${browserMajorVersion}"`,
  };
  const chromium = descriptor.chromium;
  const secChUa = chromium ? httpIdentity.secChUa : undefined;
  const secChUaMobile = chromium ? (descriptor.mobile ? "?1" : "?0") : undefined;
  const secChUaPlatform = chromium
    ? `"${descriptor.platform === "android" ? "Android" : usesMacOs ? "macOS" : "Windows"}"`
    : undefined;
  const userAgentData = chromium ? {
    brands: parseBrands(secChUa),
    mobile: descriptor.mobile,
    platform: descriptor.platform === "android" ? "Android" : usesMacOs ? "macOS" : "Windows",
    architecture: descriptor.mobile ? "arm" : "x86",
    bitness: "64",
    model: descriptor.mobile ? "Pixel 7" : "",
    platformVersion: osVersion,
    uaFullVersion: httpIdentity.fullVersion,
  } : null;

  return freezeIdentity({
    attemptId: normalizedAttemptId,
    profile: normalizedProfile,
    browser: descriptor.family,
    browserMajorVersion,
    userAgent: buildUserAgent(descriptor, platformToken, fullVersion),
    secChUa,
    secChUaMobile,
    secChUaPlatform,
    userAgentData,
    acceptLanguage: normalizedAcceptLanguage,
    locale: normalizedLocale,
    languages: normalizedLanguages,
    timezoneId: normalizedTimezone,
    os,
    osVersion,
    platform,
    screen: trait.screen,
    devicePixelRatio: trait.devicePixelRatio,
    hardwareConcurrency: trait.hardwareConcurrency,
    deviceMemory: trait.deviceMemory,
    colorDepth: 24,
    pixelDepth: 24,
    deviceId: uuidFromDigest(digest.slice(32)),
  });
}

export function browserHeadersForIdentity(identity) {
  if (!identity) return {};
  const headers = {
    "user-agent": identity.userAgent,
    "accept-language": identity.acceptLanguage,
  };
  if (identity.secChUa) headers["sec-ch-ua"] = identity.secChUa;
  if (identity.secChUaMobile) headers["sec-ch-ua-mobile"] = identity.secChUaMobile;
  if (identity.secChUaPlatform) headers["sec-ch-ua-platform"] = identity.secChUaPlatform;
  return headers;
}

function parseBrands(secChUa) {
  const brands = [];
  for (const match of String(secChUa || "").matchAll(/"([^"]+)";v="([^"]+)"/g)) {
    brands.push(Object.freeze({ brand: match[1], version: match[2] }));
  }
  return brands;
}

function buildUserAgent(descriptor, platformToken, fullVersion) {
  if (descriptor.family === "safari") {
    const version = descriptor.version.join(".");
    return descriptor.mobile
      ? `Mozilla/5.0 (${platformToken}) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${version} Mobile/15E148 Safari/604.1`
      : `Mozilla/5.0 (${platformToken}) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${version} Safari/605.1.15`;
  }
  if (descriptor.family === "firefox" || descriptor.family === "tor") {
    return `Mozilla/5.0 (${platformToken}; rv:${descriptor.major}.0) Gecko/20100101 Firefox/${descriptor.major}.0`;
  }
  const edge = descriptor.family === "edge" ? ` Edg/${fullVersion}` : "";
  const mobile = descriptor.mobile ? " Mobile" : "";
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${fullVersion}${mobile} Safari/537.36${edge}`;
}

function normalizeLanguages(value, locale) {
  const source = Array.isArray(value) ? value : [locale, ...fallbackLanguages(locale)];
  const result = [...new Set(source.map((item) => String(item || "").trim()).filter(Boolean))];
  if (!result.length || result[0] !== locale) result.unshift(locale);
  return result;
}

function fallbackLanguages(locale) {
  const base = locale.split("-")[0];
  return base === "zh" ? ["zh", "en"] : [base, "en"];
}

function buildAcceptLanguage(languages) {
  return languages
    .map((language, index) => index === 0 ? language : `${language};q=${Math.max(0.5, 1 - index * 0.1).toFixed(1)}`)
    .join(",");
}

function pickIndex(digest, offset, length) {
  return Number(BigInt(`0x${digest.slice(offset, offset + 8)}`) % BigInt(length));
}

function uuidFromDigest(digest) {
  const bytes = digest.slice(0, 32).match(/../g);
  bytes[6] = ((Number.parseInt(bytes[6], 16) & 0x0f) | 0x40).toString(16).padStart(2, "0");
  bytes[8] = ((Number.parseInt(bytes[8], 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return [
    bytes.slice(0, 4).join(""),
    bytes.slice(4, 6).join(""),
    bytes.slice(6, 8).join(""),
    bytes.slice(8, 10).join(""),
    bytes.slice(10, 16).join(""),
  ].join("-");
}

function freezeIdentity(identity) {
  Object.freeze(identity.screen);
  Object.freeze(identity.languages);
  if (identity.userAgentData) {
    Object.freeze(identity.userAgentData.brands);
    Object.freeze(identity.userAgentData);
  }
  return Object.freeze(identity);
}

function identityError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}
