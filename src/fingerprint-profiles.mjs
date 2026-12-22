import {
  canonicalBrowserProfile,
  compareBrowserProfiles,
  isConcreteBrowserProfile,
  latestProfilesByFamily,
} from "./browser-profile.mjs";

const DEFAULT_MODE = "fixed";
const DEFAULT_PROFILE = "chrome146";

export const DEFAULT_FINGERPRINT_SETTINGS = Object.freeze({
  mode: DEFAULT_MODE,
  fixedProfile: DEFAULT_PROFILE,
  disabledProfiles: Object.freeze([]),
});

export function normalizeFingerprintSettings(value = {}) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const mode = String(source.mode ?? DEFAULT_MODE).trim().toLowerCase() || DEFAULT_MODE;
  const fixedProfile = canonicalBrowserProfile(source.fixedProfile ?? DEFAULT_PROFILE);
  const disabledProfiles = [...new Set(
    (Array.isArray(source.disabledProfiles) ? source.disabledProfiles : [])
      .map(canonicalBrowserProfile)
      .filter(Boolean),
  )].sort(compareBrowserProfiles);
  return { mode, fixedProfile, disabledProfiles };
}

export function validateFingerprintSettings(settings, supportedProfiles) {
  const normalized = normalizeFingerprintSettings(settings);
  if (!["fixed", "random"].includes(normalized.mode)) {
    throw fingerprintConfigError(`指纹模式无效：${normalized.mode}`);
  }

  const supported = normalizeSupportedProfiles(supportedProfiles);
  if (!supported.length) {
    throw fingerprintConfigError("没有可用的 curl_cffi 浏览器指纹");
  }
  if (!isConcreteBrowserProfile(normalized.fixedProfile)) {
    throw fingerprintConfigError(`固定指纹无效：${normalized.fixedProfile}`);
  }

  const supportedSet = new Set(supported);
  if (normalized.disabledProfiles.includes(normalized.fixedProfile)) {
    throw fingerprintConfigError(`固定指纹已禁用：${normalized.fixedProfile}`);
  }
  if (normalized.mode === "fixed" && !supportedSet.has(normalized.fixedProfile)) {
    throw fingerprintConfigError(`固定指纹不受当前运行时支持：${normalized.fixedProfile}`);
  }
  const candidates = supported.filter((profile) => !normalized.disabledProfiles.includes(profile));
  if (!candidates.length) {
    throw fingerprintConfigError("所有 curl_cffi 浏览器指纹都已禁用");
  }
  return normalized;
}

export function buildFingerprintProfileRows({ settings, supportedProfiles } = {}) {
  const normalized = normalizeFingerprintSettings(settings);
  const supported = normalizeSupportedProfiles(supportedProfiles);
  const supportedSet = new Set(supported);
  const disabled = new Set(normalized.disabledProfiles);
  const latestProfiles = latestProfilesByFamily(supported);
  const visibleProfiles = [...new Set([
    ...supported,
    normalized.fixedProfile,
    ...normalized.disabledProfiles,
  ])].filter(isConcreteBrowserProfile).sort(compareBrowserProfiles);
  return visibleProfiles.map((profile) => {
    const isSupported = supportedSet.has(profile);
    return {
      profile,
      supported: isSupported,
      enabled: isSupported && !disabled.has(profile),
      latest: isSupported && latestProfiles.has(profile),
    };
  });
}

export function selectFingerprintProfile({
  settings,
  supportedProfiles,
  random = Math.random,
  excludeProfile = null,
} = {}) {
  const normalized = validateFingerprintSettings(settings, supportedProfiles);
  const excluded = canonicalBrowserProfile(excludeProfile);
  if (normalized.mode === "fixed" && normalized.fixedProfile !== excluded) return normalized.fixedProfile;

  const rows = buildFingerprintProfileRows({ settings: normalized, supportedProfiles })
    .filter((row) => row.supported && row.enabled && row.profile !== excluded);
  if (!rows.length) throw fingerprintConfigError("没有可选择的 curl_cffi 浏览器指纹");
  return rows[Math.floor(unitRandom(random()) * rows.length)].profile;
}

function normalizeSupportedProfiles(value) {
  return [...new Set(
    (Array.isArray(value) ? value : [])
      .map((profile) => canonicalBrowserProfile(typeof profile === "string" ? profile : profile?.target_name))
      .filter(isConcreteBrowserProfile),
  )].sort(compareBrowserProfiles);
}

function unitRandom(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(0.9999999999999999, Math.max(0, number));
}

function fingerprintConfigError(message) {
  const error = new Error(message);
  error.code = "FINGERPRINT_CONFIG_INVALID";
  error.status = 400;
  return error;
}
