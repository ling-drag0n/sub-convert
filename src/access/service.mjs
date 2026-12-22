import crypto from "node:crypto";
import { promisify } from "node:util";
import { normalizeMailRequestConfig } from "../console/domain/mail-config.mjs";
import { normalizeProxyPoolText } from "../../shared/proxy-pool.mjs";
import { normalizeSub2ApiTarget, sameSub2ApiTarget } from "../../shared/sub2api-target.mjs";
import { normalizeSub2ApiConfig } from "../console/domain/sub2api-config.mjs";
import { createSmsProvider } from "../sms-providers.mjs";
import {
  buildFingerprintProfileRows,
  normalizeFingerprintSettings,
  validateFingerprintSettings,
  selectFingerprintProfile as chooseFingerprintProfile,
} from "../fingerprint-profiles.mjs";
import { isConcreteBrowserProfile } from "../browser-profile.mjs";

import {
  MODULE_IDS,
  MODULES,
  POLICY_VALUES,
  SESSION_TTL_HOURS,
  defaultSettings,
} from "../../shared/access-contract.mjs";
import { normalizeAdminAuditQuery } from "../../shared/admin-query.mjs";

const scryptAsync = promisify(crypto.scrypt);
const SESSION_COOKIE = "sub_convert_session";
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_KEY_DAYS = 30;

export class AccessError extends Error {
  constructor(status, message, code = "access_error", detail = {}) {
    super(message);
    this.name = "AccessError";
    this.status = status;
    this.code = code;
    Object.assign(this, detail);
  }
}

export function createAccessService({
  store,
  secrets,
  env = process.env,
  features = {},
  now = () => Date.now(),
  randomBytes = crypto.randomBytes,
  hashToken = (value) => crypto.createHash("sha256").update(value).digest("hex"),
  fingerprintProfiles = async () => [],
} = {}) {
  if (!store || typeof store.settings !== "function") {
    throw new TypeError("createAccessService requires access store");
  }
  if (!secrets?.seal || !secrets?.open) throw new TypeError("createAccessService requires a secret box");

  const configuredOrigin = String(env.SUB_CONVERT_ORIGIN || "").trim();
  const configuredOrigins = new Set(
    (configuredOrigin
      ? [configuredOrigin]
      : String(env.SUB_CONVERT_ALLOWED_ORIGINS || "").split(","))
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const cookieOrigin = configuredOrigin || [...configuredOrigins][0] || "";
  const secure = boolEnv(
    env.SUB_CONVERT_COOKIE_SECURE,
    /^https:\/\//i.test(cookieOrigin),
  );
  const sameSite = normalizeSameSite(env.SUB_CONVERT_COOKIE_SAMESITE || "Lax");
  const sessionCookie = String(env.SUB_CONVERT_SESSION_COOKIE || SESSION_COOKIE);
  const settings = defaultSettings();
  const makeId = (bytes = 32) => randomBytes(bytes).toString("base64url");
  let secretSettings = { integrations: clone(settings.integrations) };
  let settingsVersion = 1;
  let initialized = false;
  let closed = false;
  let activePasswordChecks = 0;
  let settingsWrite = Promise.resolve();
  const loginAttempts = new Map();
  const listeners = new Set();

  function requireOpen() {
    if (closed) throw new AccessError(503, "访问服务正在关闭", "service_closed");
  }

  async function listFingerprintProfiles() {
    const profiles = typeof fingerprintProfiles === "function"
      ? await fingerprintProfiles()
      : fingerprintProfiles;
    return Array.isArray(profiles) ? profiles : [];
  }

  async function selectFingerprintProfile({ random = Math.random, excludeProfile = null } = {}) {
    requireOpen();
    if (!initialized) await initialize();
    const supportedProfiles = await listFingerprintProfiles();
    return chooseFingerprintProfile({
      settings: settings.fingerprint,
      supportedProfiles,
      random,
      excludeProfile,
    });
  }

  async function assertFingerprintConfiguration() {
    requireOpen();
    if (!initialized) await initialize();
    return validateFingerprintSettings(
      settings.fingerprint,
      await listFingerprintProfiles(),
    );
  }

  async function initialize() {
    requireOpen();
    if (initialized) return getSettings();
    const row = await store.settings();
    if (row) {
      mergeSettings(settings, row.data);
      settingsVersion = Number(row.version || settings.version || 1);
      if (row.secret) {
        secretSettings = await openSecret(row.secret);
        settings.integrations = clone(secretSettings.integrations || {});
      }
    }
    initialized = true;
    return getSettings();
  }

  function getSettings() {
    return clone({
      ...settings,
      integrations: secretSettings.integrations || {},
      version: settingsVersion,
    });
  }

  function subscribe(listener) {
    if (typeof listener !== "function") throw new TypeError("access listener must be a function");
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  async function notifyChange(reason = "access_changed", { bumpVersion = true, requireSuccess = false } = {}) {
    if (bumpVersion) settingsVersion += 1;
    const work = [...listeners].map((listener) => Promise.resolve().then(() => listener(reason)));
    const results = await Promise.allSettled(work);
    if (requireSuccess && results.some((result) => result.status === "rejected")) {
      // 配置已提交，运行侧应用失败必须如实反馈；已生效的权限策略仍保持为权威。
      throw new AccessError(503, "设置已保存，但后台运行配置应用失败，请重试保存", "settings_apply_failed");
    }
  }

  function sessionToken(req) {
    return parseCookies(req?.headers?.cookie)[sessionCookie];
  }

  async function authenticate(req) {
    requireOpen();
    const token = sessionToken(req);
    if (!token) return null;
    const tokenHash = hashToken(token);
    const currentTime = now();
    let row;
    try {
      row = await store.sessionByTokenHash(tokenHash);
    } catch (error) {
      throw new AccessError(503, "访问权限存储暂不可用", "access_store_unavailable", { cause: error });
    }
    if (!row) throw new AccessError(401, "登录会话已失效，请重新登录", "session_invalid");
    if (new Date(row.expires_at).getTime() <= currentTime) {
      await store.deleteExpiredSession(tokenHash, currentTime);
      throw new AccessError(401, "登录会话已过期，请重新登录", "session_expired");
    }
    if (row.kind === "key") {
      const keyExpiry = row.key_expires_at ? new Date(row.key_expires_at).getTime() : Infinity;
      if (!row.key_enabled || row.key_revoked || keyExpiry <= currentTime
        || Number(row.key_revision) !== Number(row.current_revision)) {
        await store.deleteSession(tokenHash);
        throw new AccessError(401, "Key 已失效，请重新输入 Key", "key_session_invalid");
      }
    }
    const csrf = String(row.csrf || "");
    return principalFromRow(row, csrf, settings.limits);
  }

  async function authenticateMachine(req) {
    requireOpen();
    const raw = String(req?.headers?.["x-authorization-service-key"] || "").trim();
    if (!raw || raw.length > 512) return null;
    let row;
    try {
      row = await store.keyByTokenHash(hashToken(raw));
    } catch (error) {
      throw new AccessError(503, "访问权限存储暂不可用", "access_store_unavailable", { cause: error });
    }
    if (!row || !row.enabled || row.revoked || (row.expires_at && new Date(row.expires_at).getTime() <= now())) {
      return null;
    }
    return {
      kind: "key",
      id: String(row.id),
      scope: `key:${row.id}`,
      csrf: null,
      expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
      keyExpiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
      maxConcurrency: Number(row.max_concurrency || DEFAULT_MAX_CONCURRENCY),
      modules: normalizeModules(row.modules),
      name: row.name || null,
    };
  }

  function require(principal, moduleId) {
    if (!principal) throw new AccessError(401, "需要登录会话", "authentication_required");
    if (!MODULE_IDS.includes(moduleId)) throw new AccessError(403, "模块不存在", "module_forbidden");
    const policy = settings.policies[moduleId] || "off";
    if (policy === "off") {
      throw new AccessError(403, "当前模块已关闭", "module_forbidden", { module: moduleId });
    }
    if (principal.kind === "admin") return principal;
    const allowed = policy === "public"
      || (policy === "key" && principal.kind === "key" && principal.modules.includes(moduleId));
    if (!allowed) throw new AccessError(403, "当前 Key 未授权此模块", "module_forbidden", { module: moduleId });
    return principal;
  }

  function requireAdmin(principal) {
    if (!principal || principal.kind !== "admin") {
      throw new AccessError(403, "仅管理员可执行此操作", "admin_required");
    }
    return principal;
  }

  function assertWrite(req, principal) {
    if (!principal) throw new AccessError(401, "需要登录会话", "authentication_required");
    if (!sameOrigin(req)) throw new AccessError(403, "请求来源不受信任", "origin_forbidden");
    const expected = String(principal.csrf || "");
    const actual = String(req?.headers?.["x-csrf-token"] || "");
    if (!expected || !actual || !safeEqual(expected, actual)) {
      throw new AccessError(403, "CSRF 校验失败", "csrf_failed");
    }
    return principal;
  }

  async function checkScope(scope, moduleId = null) {
    const [kind, id] = String(scope || "").split(":", 2);
    if (!id || !["guest", "key", "admin"].includes(kind)) {
      throw new AccessError(401, "工作区会话无效", "scope_invalid");
    }
    try {
      if (kind === "admin") {
        const row = await store.admin(id);
        if (!row) throw new AccessError(401, "管理员会话已失效", "scope_invalid");
        const principal = {
          kind: "admin", id, scope: `admin:${id}`, csrf: null,
          expiresAt: null, maxConcurrency: Number(settings.limits.protocol || 20),
          modules: MODULE_IDS, name: row.username || null,
        };
        if (moduleId) require(principal, moduleId);
        return principal;
      }
      if (kind === "guest") {
        const row = await store.guestSession(id);
        if (row && new Date(row.expires_at).getTime() <= now()) {
          await store.deleteSessionBySubject("guest", id);
          throw new AccessError(401, "访客会话已失效", "scope_invalid");
        }
        if (!row) throw new AccessError(401, "访客会话已失效", "scope_invalid");
        const principal = {
          kind, id, scope: row.scope, csrf: row.csrf,
          expiresAt: new Date(row.expires_at).toISOString(),
          maxConcurrency: Number(settings.limits.guestConcurrency || 1),
          modules: MODULE_IDS, name: null,
        };
        if (moduleId) require(principal, moduleId);
        return principal;
      }
      const row = await store.key(id);
      if (!row || !row.enabled || row.revoked || (row.expires_at && new Date(row.expires_at).getTime() <= now())) {
        throw new AccessError(401, "Key 已失效", "scope_invalid");
      }
      const principal = {
        kind, id, scope: `key:${id}`, csrf: null,
        expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
        maxConcurrency: Number(row.max_concurrency || DEFAULT_MAX_CONCURRENCY),
        modules: normalizeModules(row.modules), name: row.name || null,
      };
      if (moduleId) require(principal, moduleId);
      return principal;
    } catch (error) {
      if (error instanceof AccessError) throw error;
      throw new AccessError(503, "访问权限存储暂不可用", "access_store_unavailable", { cause: error });
    }
  }

  function bootstrap(principal = null) {
    const identity = principal
      ? publicPrincipal(principal)
      : { kind: "visitor" };
    const modules = Object.fromEntries(MODULE_IDS.map((id) => [
      id,
      principal
        ? Boolean(canUse(principal, id, settings.policies))
        : settings.policies[id] === "public",
    ]));
    return {
      identity,
      modules,
      limits: publicLimits(principal, settings.limits),
      csrf: principal?.csrf || null,
      policyVersion: settingsVersion,
      features: {
        ...featureView(principal, features, settings.policies),
        mailConfigured: principal?.kind === "admin" && Boolean(secretSettings.integrations.mail?.url),
        mailMethod: principal?.kind === "admin" ? secretSettings.integrations.mail?.method || "GET" : "GET",
        sub2apiConfigured: principal?.kind === "admin" && Boolean(secretSettings.integrations.sub2api?.baseUrl
          && secretSettings.integrations.sub2api?.adminApiKey),
        smsConfigured: principal?.kind === "admin" && Boolean(secretSettings.integrations.sms?.providerId
          && (secretSettings.integrations.sms?.config?.apiKey || secretSettings.integrations.sms?.config?.entries)),
        smsProviderId: principal?.kind === "admin" ? secretSettings.integrations.sms?.providerId || null : null,
        proxyConfigured: Boolean(secretSettings.integrations.proxyUrl),
        proxyEnabled: secretSettings.integrations.proxyEnabled === true,
        proxyAvailable: secretSettings.integrations.proxyEnabled === true
          && Boolean(secretSettings.integrations.proxyUrl),
        proxyRequired: true,
      },
    };
  }

  async function createGuestSession() {
    return createSession("guest", makeId(), null);
  }

  async function createKeySession(keyValue) {
    const value = String(keyValue || "").trim();
    if (!value || value.length > 512) throw new AccessError(401, "Key 无效", "invalid_key");
    const row = await store.keyByTokenHash(hashToken(value));
    if (!row || !row.enabled || row.revoked || (row.expires_at && new Date(row.expires_at).getTime() <= now())) {
      throw new AccessError(401, "Key 无效或已过期", "invalid_key");
    }
    return createSession("key", row.id, row);
  }

  async function createAdminSession(username, password, req = null) {
    checkLoginRate(req);
    if (activePasswordChecks >= 4) {
      throw new AccessError(429, "管理员登录校验繁忙，请稍后重试", "login_busy", { retryAfter: 2 });
    }
    activePasswordChecks += 1;
    const name = String(username || "").trim();
    const value = typeof password === "string" ? password : "";
    try {
      if (!name || !value) throw new AccessError(401, "管理员账号或密码错误", "invalid_admin_credentials");
      const row = await store.adminByUsername(name);
      const valid = Boolean(row && await verifyPassword(value, row.password_hash));
      if (!valid) throw new AccessError(401, "管理员账号或密码错误", "invalid_admin_credentials");
      return createSession("admin", row.id, row);
    } finally {
      activePasswordChecks -= 1;
    }
  }

  async function createSession(kind, subjectId, subjectRow) {
    const raw = makeId(32);
    const csrf = makeId(24);
    const expiresAt = new Date(Math.min(now() + SESSION_TTL_HOURS[kind] * HOUR_MS, subjectRow?.expires_at
      ? new Date(subjectRow.expires_at).getTime() : Infinity));
    const scope = `${kind}:${subjectId}`;
    await store.insertSession({
      tokenHash: hashToken(raw), kind, subjectId, scope, csrf,
      expiresAt: expiresAt.toISOString(),
      keyRevision: kind === "key" ? Number(subjectRow?.revision || 1) : null,
    });
    const principal = {
      kind,
      id: String(subjectId),
      scope,
      csrf,
      expiresAt: expiresAt.toISOString(),
      keyExpiresAt: kind === "key" ? subjectRow.expires_at : null,
      maxConcurrency: kind === "key"
        ? Number(subjectRow?.max_concurrency || DEFAULT_MAX_CONCURRENCY)
        : kind === "guest" ? Number(settings.limits.guestConcurrency || 1)
          : Number(settings.limits.protocol || 20),
      modules: kind === "key" ? normalizeModules(subjectRow?.modules) : MODULE_IDS,
      name: subjectRow?.name || subjectRow?.username || null,
    };
    return { principal, raw };
  }

  async function renewSession(req, res, principal) {
    assertWrite(req, principal);
    if (principal.kind !== "admin" && principal.kind !== "key") {
      throw new AccessError(403, "仅管理员和 Key 工作区可续期", "session_not_renewable");
    }
    const token = sessionToken(req);
    const currentTime = now();
    let expiresAt;
    try {
      expiresAt = await store.renewSession(
        hashToken(token), principal.kind, currentTime, currentTime + SESSION_TTL_HOURS[principal.kind] * HOUR_MS,
      );
    } catch (error) {
      throw new AccessError(503, "访问权限存储暂不可用", "access_store_unavailable", { cause: error });
    }
    if (!expiresAt) throw new AccessError(401, "登录会话已失效，请重新登录", "session_invalid");
    setSessionCookie(res, token, expiresAt);
    sendJson(res, 200, { expiresAt });
  }

  async function logout(req) {
    const token = sessionToken(req);
    if (token) await store.deleteSession(hashToken(token));
  }

  async function logoutWithOptionalCsrf(req) {
    try {
      const principal = await authenticate(req);
      if (principal) assertWrite(req, principal);
    } catch (error) {
      if (!(error instanceof AccessError) || error.status !== 401) throw error;
    }
    await logout(req);
  }

  async function listKeys() {
    return (await store.listKeys()).map(publicKey);
  }

  async function createKey(input = {}) {
    const name = normalizeName(input.name);
    const modules = normalizeModules(input.modules);
    const maxConcurrency = positiveInt(input.maxConcurrency, DEFAULT_MAX_CONCURRENCY);
    const expiresAt = Object.hasOwn(input, "expiresAt")
      ? expiry(input.expiresAt, now)
      : expiry(undefined, now);
    const raw = makeId(32);
    const id = makeId(12);
    const row = await store.createKey({
      id, name, modules, tokenHash: hashToken(raw), prefix: raw.slice(0, 8),
      expiresAt, maxConcurrency,
    });
    await notifyChange({ type: "key_created", scope: `key:${id}`, rotate: false });
    return { ...publicKey(row), secret: raw };
  }

  async function updateKey(id, input = {}) {
    const keyId = String(id || "");
    if (!keyId) throw new AccessError(400, "Key ID 无效", "invalid_key_id");
    if (Object.hasOwn(input, "revoked")) {
      throw new AccessError(400, "Key 撤销状态不可修改，请使用撤销操作", "revoked_immutable");
    }
    const updateInput = {};
    for (const [key, value] of Object.entries(input)) {
      if (["name", "modules", "enabled", "expiresAt", "maxConcurrency"].includes(key)) {
        updateInput[key] = key === "name" ? normalizeName(value)
          : key === "modules" ? normalizeModules(value)
            : key === "enabled" ? Boolean(value)
              : key === "expiresAt" ? expiry(value, now)
                : positiveInt(value, DEFAULT_MAX_CONCURRENCY);
      }
    }
    if (!Object.keys(updateInput).length) throw new AccessError(400, "没有可更新字段", "empty_update");
    const row = await store.updateKey(keyId, updateInput);
    if (!row) throw new AccessError(404, "Key 不存在", "key_not_found");
    await notifyChange({
      type: "key_updated",
      scope: `key:${keyId}`,
      rotate: false,
      revoked: input.enabled === false,
    });
    return publicKey(row);
  }

  async function revokeKey(id) {
    const keyId = String(id || "");
    if (!keyId) throw new AccessError(400, "Key ID 无效", "invalid_key_id");
    const row = await store.revokeKey(keyId);
    if (!row) throw new AccessError(404, "Key 不存在或已撤销", "key_not_found");
    await notifyChange({
      type: "key_updated",
      scope: `key:${keyId}`,
      rotate: false,
      revoked: true,
    });
    return publicKey(row);
  }

  async function deleteKey(id) {
    const keyId = String(id || "");
    if (!keyId) throw new AccessError(400, "Key ID 无效", "invalid_key_id");
    const row = await store.deleteKey(keyId);
    if (!row) throw new AccessError(404, "Key 不存在", "key_not_found");
    await notifyChange({
      type: "key_deleted",
      scope: `key:${keyId}`,
      revoked: true,
    });
    return publicKey(row);
  }

  async function rotateKey(id) {
    const keyId = String(id || "");
    const raw = makeId(32);
    const row = await store.rotateKey(keyId, {
      tokenHash: hashToken(raw), prefix: raw.slice(0, 8),
    });
    if (!row) throw new AccessError(404, "Key 不存在", "key_not_found");
    await notifyChange({ type: "key_rotated", scope: `key:${keyId}`, rotate: true });
    return { ...publicKey(row), secret: raw };
  }

  async function saveSettings(input = {}) {
    requireOpen();
    if (!initialized) await initialize();
    const run = settingsWrite.then(() => saveSettingsInternal(input));
    settingsWrite = run.catch(() => {});
    return run;
  }

  async function saveSettingsInternal(input = {}) {
    const next = clone(settings);
    const nextSecrets = clone(secretSettings);
    if (input.policies !== undefined) {
      if (!input.policies || typeof input.policies !== "object") {
        throw new AccessError(400, "模块策略格式错误", "invalid_policies");
      }
      for (const id of MODULE_IDS) {
        if (input.policies[id] !== undefined) {
          if (!POLICY_VALUES.includes(input.policies[id])) throw new AccessError(400, "模块策略值无效", "invalid_policy");
          next.policies[id] = input.policies[id];
        }
      }
    }
    if (input.limits !== undefined) next.limits = normalizeLimits({ ...settings.limits, ...input.limits });
    if (input.fingerprint !== undefined) {
      const supportedProfiles = await listFingerprintProfiles();
      const requested = fingerprintSettingsPatch(input.fingerprint);
      next.fingerprint = validateFingerprintSettings(
        normalizeFingerprintSettings({ ...settings.fingerprint, ...requested }),
        supportedProfiles,
      );
    }
    if (input.integrations !== undefined) {
      if (!input.integrations || typeof input.integrations !== "object" || Array.isArray(input.integrations)) {
        throw new AccessError(400, "集成配置必须是对象", "INVALID_INTEGRATIONS");
      }
      if (Object.hasOwn(input.integrations, "proxyEnabled")
        && typeof input.integrations.proxyEnabled !== "boolean") {
        throw new AccessError(400, "默认代理池启用状态必须是布尔值", "INVALID_PROXY_SETTINGS");
      }
      const patch = input.integrations.sub2api;
      if (patch != null) {
        if (typeof patch !== "object" || Array.isArray(patch)
          || (patch.adminApiKey != null && typeof patch.adminApiKey !== "string")
          || (patch.baseUrl != null && typeof patch.baseUrl !== "string")) {
          throw new AccessError(400, "Sub2API 配置格式错误", "invalid_sub2api_config");
        }
        const previous = nextSecrets.integrations?.sub2api;
        if (previous && Object.hasOwn(patch, "baseUrl") && !sameSub2ApiTarget(previous.baseUrl, patch.baseUrl)) {
          if (previous.adminApiKey && !Object.hasOwn(patch, "adminApiKey")) {
            throw new AccessError(400, "Sub2API 地址已更改，请重新填写管理密钥或明确清除原密钥", "invalid_sub2api_config");
          }
          // 切换部署后，密钥、资源 ID 和巡检状态都从新配置开始。
          delete nextSecrets.integrations.sub2api;
        }
      }
      nextSecrets.integrations = mergeIntegrations(nextSecrets.integrations, input.integrations);
    }
    const integrations = nextSecrets.integrations || {};
    if (integrations.mail) integrations.mail = normalizeMailRequestConfig(integrations.mail);
    if (Object.hasOwn(integrations, "proxyUrl")) {
      integrations.proxyUrl = normalizeProxyPoolText(integrations.proxyUrl);
    }
    if (integrations.sub2api?.adminApiKey && !integrations.sub2api.baseUrl) {
      throw new AccessError(400, "保存 Sub2API 管理密钥前请填写目标地址", "invalid_sub2api_config");
    }
    if (integrations.sub2api?.baseUrl && integrations.sub2api?.adminApiKey) {
      integrations.sub2api = {
        ...normalizeSub2ApiConfig(integrations.sub2api),
        monitorEnabled: integrations.sub2api.monitorEnabled === true,
      };
    } else if (integrations.sub2api?.monitorEnabled) {
      throw new AccessError(400, "启用巡检前请完整配置 Sub2API 地址和管理密钥", "invalid_sub2api_config");
    } else if (integrations.sub2api?.baseUrl) {
      integrations.sub2api.baseUrl = normalizeSub2ApiTarget(integrations.sub2api.baseUrl);
    }
    if (integrations.sms?.providerId) {
      if (!["luban", "smsbower", "custom"].includes(integrations.sms.providerId)) {
        throw new AccessError(400, "短信平台无效", "invalid_sms_config");
      }
      try {
        if (integrations.sms.config?.apiKey || integrations.sms.config?.entries) {
          createSmsProvider(integrations.sms.providerId, integrations.sms.config);
        }
      }
      catch (error) { throw new AccessError(400, error.message, "invalid_sms_config"); }
    }
    next.integrations = clone(nextSecrets.integrations);
    const sealed = await sealSecret(nextSecrets);
    const nextVersion = settingsVersion + 1;
    const persistedData = {
      policies: next.policies,
      limits: next.limits,
      fingerprint: next.fingerprint,
      version: 1,
    };
    await store.saveSettings({
      data: persistedData,
      secret: sealed,
      version: nextVersion,
      auditDetail: {
        policies: next.policies,
        limits: next.limits,
        fingerprint: next.fingerprint,
      },
    });
    Object.assign(settings, next);
    settings.integrations = clone(nextSecrets.integrations || {});
    secretSettings = nextSecrets;
    settingsVersion = nextVersion;
    await notifyChange("settings_updated", { bumpVersion: false, requireSuccess: true });
    return adminSettings();
  }

  async function adminSettings() {
    return {
      ...clone(settings),
      version: settingsVersion,
      integrations: redactSecrets(secretSettings.integrations || {}),
    };
  }

  async function getFingerprintProfiles() {
    requireOpen();
    if (!initialized) await initialize();
    const supportedProfiles = await listFingerprintProfiles();
    const normalized = normalizeFingerprintSettings(settings.fingerprint);
    return {
      mode: normalized.mode,
      fixedProfile: normalized.fixedProfile,
      profiles: buildFingerprintProfileRows({
        settings: normalized,
        supportedProfiles,
      }),
    };
  }

  async function handle(req, res, url) {
    const pathname = url?.pathname || "/";
    if (!pathname.startsWith("/api/")) return false;
    if (!["GET", "POST", "PATCH", "DELETE"].includes(req.method)) return false;
    const knownRoute = pathname === "/api/bootstrap"
      || pathname === "/api/auth/session/renew"
      || pathname === "/api/auth/guest-session"
      || pathname === "/api/auth/key-session"
      || pathname === "/api/admin/session"
      || pathname === "/api/admin/keys"
      || /^\/api\/admin\/keys\/[^/]+(?:\/(?:rotate|revoke))?$/.test(pathname)
      || pathname === "/api/admin/settings"
      || pathname === "/api/admin/fingerprint-profiles"
      || pathname === "/api/admin/audit";
    if (!knownRoute) return false;
    try {
      await initialize();
      if (pathname === "/api/auth/guest-session" && req.method === "POST") {
        assertOrigin(req);
        const current = await authenticate(req);
        if (current && current.kind !== "guest") throw new AccessError(409, "请先退出当前身份", "logout_required");
        if (current) {
          sendJson(res, 200, { identity: publicPrincipal(current), csrf: current.csrf });
          return true;
        }
        const session = await createGuestSession();
        setSessionCookie(res, session.raw, session.principal.expiresAt);
        sendJson(res, 201, { identity: publicPrincipal(session.principal), csrf: session.principal.csrf });
        return true;
      }
      if (pathname === "/api/auth/key-session" && req.method === "POST") {
        assertOrigin(req);
        await assertSessionChange(req);
        const body = await readBody(req);
        const session = await createKeySession(body.key);
        setSessionCookie(res, session.raw, session.principal.expiresAt);
        sendJson(res, 200, { identity: publicPrincipal(session.principal), csrf: session.principal.csrf });
        return true;
      }
      if (pathname === "/api/auth/key-session" && req.method === "DELETE") {
        assertOrigin(req);
        await logoutWithOptionalCsrf(req);
        clearSessionCookie(res);
        sendJson(res, 204, null);
        return true;
      }
      if (pathname === "/api/admin/session" && req.method === "POST") {
        assertOrigin(req);
        await assertSessionChange(req);
        const body = await readBody(req);
        const session = await createAdminSession(body.username, body.password, req);
        setSessionCookie(res, session.raw, session.principal.expiresAt);
        sendJson(res, 200, { identity: publicPrincipal(session.principal), csrf: session.principal.csrf });
        return true;
      }
      if (pathname === "/api/admin/session" && req.method === "DELETE") {
        assertOrigin(req);
        await logoutWithOptionalCsrf(req);
        clearSessionCookie(res);
        sendJson(res, 204, null);
        return true;
      }
      const principal = await authenticate(req);
      if (req.method === "POST" && pathname === "/api/auth/session/renew") {
        await renewSession(req, res, principal);
        return true;
      }
      if (req.method === "GET" && pathname === "/api/bootstrap") {
        sendJson(res, 200, bootstrap(principal));
        return true;
      }
      if (pathname.startsWith("/api/admin/")) {
        requireAdmin(principal);
        if (req.method !== "GET") assertWrite(req, principal);
        if (pathname === "/api/admin/keys" && req.method === "GET") {
          sendJson(res, 200, { keys: await listKeys() });
          return true;
        }
        if (pathname === "/api/admin/keys" && req.method === "POST") {
          sendJson(res, 201, await createKey(await readBody(req)));
          return true;
        }
        const keyMatch = /^\/api\/admin\/keys\/([^/]+)(?:\/(rotate|revoke))?$/.exec(pathname);
        if (keyMatch) {
          if (keyMatch[2] === "rotate" && req.method === "POST") {
            sendJson(res, 200, await rotateKey(keyMatch[1]));
            return true;
          }
          if (keyMatch[2] === "revoke" && req.method === "POST") {
            sendJson(res, 200, await revokeKey(keyMatch[1]));
            return true;
          }
          if (!keyMatch[2] && req.method === "DELETE") {
            sendJson(res, 200, await deleteKey(keyMatch[1]));
            return true;
          }
          if (!keyMatch[2] && req.method === "PATCH") {
            sendJson(res, 200, await updateKey(keyMatch[1], await readBody(req)));
            return true;
          }
        }
        if (pathname === "/api/admin/settings" && req.method === "GET") {
          sendJson(res, 200, await adminSettings());
          return true;
        }
        if (pathname === "/api/admin/settings" && req.method === "PATCH") {
          sendJson(res, 200, await saveSettings(await readBody(req)));
          return true;
        }
        if (pathname === "/api/admin/fingerprint-profiles" && req.method === "GET") {
          sendJson(res, 200, await getFingerprintProfiles());
          return true;
        }
        if (pathname === "/api/admin/audit" && req.method === "GET") {
          const query = Object.fromEntries(url.searchParams.entries());
          sendJson(res, 200, await store.listAudit(normalizeAdminAuditQuery(query)));
          return true;
        }
      }
      return false;
    } catch (error) {
      if (error.retryAfter) res.setHeader?.("Retry-After", String(error.retryAfter));
      sendJson(res, error.status || 500, { error: error.message || "访问服务处理失败", code: error.code || "internal_error" });
      return true;
    }
  }

  return Object.freeze({
    initialize,
    handle,
    authenticate,
    authenticateMachine,
    assertWrite,
    require,
    requireAdmin,
    bootstrap,
    getSettings,
    checkScope,
    subscribe,
    close: async () => { closed = true; listeners.clear(); },
    createGuestSession,
    createKeySession,
    createAdminSession,
    listKeys,
    createKey,
    updateKey,
    revokeKey,
    deleteKey,
    rotateKey,
    saveSettings,
    getFingerprintProfiles,
    assertFingerprintConfiguration,
    selectFingerprintProfile,
  });

  async function assertSessionChange(req) {
    let current;
    try { current = await authenticate(req); }
    catch (error) {
      if (error.status !== 401) throw error;
    }
    if (current) assertWrite(req, current);
  }

  async function openSecret(value) {
    if (!value) return {};
    const sealed = typeof value === "string" ? JSON.parse(value) : value;
    const opened = await secrets.open(sealed, "app-settings");
    return opened && typeof opened === "object" && !Array.isArray(opened) ? opened : {};
  }

  async function sealSecret(value) {
    return secrets.seal(value, "app-settings");
  }

  function sameOrigin(req) {
    const origin = String(req?.headers?.origin || "");
    if (!origin) return true;
    if (configuredOrigins.size) return configuredOrigins.has(origin);
    const host = String(req?.headers?.host || "");
    return origin === `http://${host}` || origin === `https://${host}`;
  }

  function checkLoginRate(req) {
    const address = String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || "unknown");
    const current = now();
    if (loginAttempts.size >= 1_000) {
      for (const [key, attempts] of loginAttempts) {
        if (!attempts.some((at) => current - at < 60_000)) loginAttempts.delete(key);
      }
      if (!loginAttempts.has(address) && loginAttempts.size >= 1_000) {
        throw new AccessError(429, "登录入口繁忙，请稍后重试", "login_busy", { retryAfter: 60 });
      }
    }
    const recent = (loginAttempts.get(address) || []).filter((at) => current - at < 60_000);
    if (recent.length >= 10) {
      loginAttempts.set(address, recent);
      throw new AccessError(429, "管理员登录尝试过于频繁，请稍后重试", "login_rate_limited", { retryAfter: 60 });
    }
    recent.push(current);
    loginAttempts.set(address, recent);
  }

  function assertOrigin(req) {
    if (!sameOrigin(req)) throw new AccessError(403, "请求来源不受信任", "origin_forbidden");
  }

  function setSessionCookie(res, value, expiresAt) {
    const parts = [
      `${sessionCookie}=${encodeURIComponent(value)}`,
      "Path=/",
      "HttpOnly",
      `SameSite=${sameSite}`,
      `Expires=${new Date(expiresAt).toUTCString()}`,
    ];
    if (secure) parts.push("Secure");
    res.setHeader?.("Set-Cookie", parts.join("; "));
  }

  function clearSessionCookie(res) {
    const parts = [
      `${sessionCookie}=`,
      "Path=/",
      "HttpOnly",
      `SameSite=${sameSite}`,
      "Max-Age=0",
    ];
    if (secure) parts.push("Secure");
    res.setHeader?.("Set-Cookie", parts.join("; "));
  }
}

function principalFromRow(row, csrf, limits = defaultSettings().limits) {
  const kind = String(row.kind);
  return {
    kind,
    id: String(row.subject_id),
    scope: String(row.scope),
    csrf,
    expiresAt: new Date(row.expires_at).toISOString(),
    keyExpiresAt: row.key_expires_at || null,
    maxConcurrency: kind === "key"
      ? Number(row.max_concurrency || DEFAULT_MAX_CONCURRENCY)
      : kind === "guest" ? Number(limits.guestConcurrency || 1) : Number(limits.protocol || 20),
    modules: kind === "key" ? normalizeModules(row.modules) : MODULE_IDS,
    name: row.key_name || row.username || null,
  };
}

function publicPrincipal(principal) {
  return {
    kind: principal.kind,
    id: principal.id,
    scope: principal.scope,
    name: principal.name || null,
    expiresAt: principal.expiresAt,
    ...(principal.kind === "key" ? { keyExpiresAt: principal.keyExpiresAt } : {}),
    maxConcurrency: principal.maxConcurrency,
    modules: [...(principal.modules || [])],
  };
}

function publicKey(row) {
  return {
    id: String(row.id),
    name: String(row.name || ""),
    prefix: String(row.prefix || ""),
    modules: normalizeModules(row.modules),
    enabled: row.enabled !== false,
    revoked: row.revoked === true,
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    maxConcurrency: Number(row.max_concurrency || DEFAULT_MAX_CONCURRENCY),
    revision: Number(row.revision || 1),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}

function mergeSettings(target, value) {
  if (!value || typeof value !== "object") return target;
  if (value.policies && typeof value.policies === "object") {
    for (const id of MODULE_IDS) if (POLICY_VALUES.includes(value.policies[id])) target.policies[id] = value.policies[id];
  }
  if (value.limits && typeof value.limits === "object") target.limits = normalizeLimits({ ...target.limits, ...value.limits });
  if (value.fingerprint !== undefined) {
    target.fingerprint = normalizeFingerprintSettings({
      ...target.fingerprint,
      ...(value.fingerprint && typeof value.fingerprint === "object" && !Array.isArray(value.fingerprint)
        ? value.fingerprint
        : {}),
    });
  }
  return target;
}

function normalizeLimits(input) {
  const values = { ...input };
  for (const key of ["protocol", "network", "queue", "keyQueue", "guestQueue", "guestConcurrency"]) {
    values[key] = positiveInt(values[key], defaultSettings().limits[key]);
  }
  return values;
}

function fingerprintSettingsPatch(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AccessError(400, "浏览器指纹配置必须是对象", "FINGERPRINT_CONFIG_INVALID");
  }
  const allowed = new Set(["mode", "fixedProfile", "disabledProfiles"]);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) {
    throw new AccessError(
      400,
      `浏览器指纹配置包含未知字段：${unknown.join(", ")}`,
      "FINGERPRINT_CONFIG_INVALID",
    );
  }
  if (Object.hasOwn(value, "mode")
    && (typeof value.mode !== "string" || !value.mode.trim())) {
    throw new AccessError(400, "浏览器指纹模式必须是字符串", "FINGERPRINT_CONFIG_INVALID");
  }
  if (Object.hasOwn(value, "fixedProfile") && typeof value.fixedProfile !== "string") {
    throw new AccessError(400, "固定浏览器指纹必须是字符串", "FINGERPRINT_CONFIG_INVALID");
  }
  if (Object.hasOwn(value, "disabledProfiles")) {
    if (!Array.isArray(value.disabledProfiles)
      || value.disabledProfiles.some((profile) => typeof profile !== "string"
        || !isConcreteBrowserProfile(profile.trim()))) {
      throw new AccessError(
        400,
        "停用指纹必须是 curl_cffi 具体 Profile 数组",
        "FINGERPRINT_CONFIG_INVALID",
      );
    }
  }
  return value;
}

function mergeIntegrations(current, next) {
  const output = clone(current || {}) || {};
  for (const [key, value] of Object.entries(next || {})) {
    if (value === null || value === "") {
      delete output[key];
      continue;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      output[key] = Object.keys(value).length ? mergeIntegrations(output[key], value) : {};
      continue;
    }
    output[key] = value;
  }
  return output;
}

function redactSecrets(value, key = "") {
  if (isSecretKey(key)) return {
    configured: Boolean(value && (typeof value !== "object" || Object.keys(value).length)),
  };
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [
      name, redactSecrets(item, name),
    ]));
  }
  return value;
}

function isSecretKey(key) {
  return /(?:api[_-]?key|token|password|secret|authorization|headers?|proxyUrl|entries)/i.test(String(key));
}

function canUse(principal, moduleId, policies) {
  const policy = policies[moduleId] || "off";
  if (policy === "off") return false;
  if (principal.kind === "admin") return true;
  return policy === "public"
    || (policy === "key" && principal.kind === "key" && principal.modules.includes(moduleId));
}

function publicLimits(principal, configured = defaultSettings().limits) {
  if (principal?.kind === "key") return { ...configured, concurrency: principal.maxConcurrency };
  if (principal?.kind === "guest") return { ...configured, concurrency: configured.guestConcurrency };
  return { ...configured };
}

function featureView(principal, base, policies) {
  const output = clone(base) || {};
  const moduleByFeature = {
    retry: "authorization",
    forceRelogin: "authorization",
    regenerate: "token_refresh",
    smsProviders: "sms",
    totpSetup: "account_setup",
    passwordAdd: "account_setup",
    sub2apiUpload: "sub2api_upload",
    sub2apiMonitor: "sub2api_upload",
  };
  for (const [feature, moduleId] of Object.entries(moduleByFeature)) {
    if (!Object.hasOwn(output, feature)) continue;
    const allowed = principal
      ? canUse(principal, moduleId, policies)
      : policies[moduleId] === "public";
    output[feature] = feature === "smsProviders"
      ? allowed ? clone(output[feature]) || [] : []
      : Boolean(allowed);
  }
  // 历史导出和停止任务属于管理/收尾，不因禁止新操作而被关闭。
  if (Object.hasOwn(output, "sourceExport")) output.sourceExport = principal?.kind === "admin";
  if (Object.hasOwn(output, "cancelAll")) output.cancelAll = principal?.kind === "admin";
  if (Object.hasOwn(output, "sub2apiMonitor")) {
    output.sub2apiMonitor = principal?.kind === "admin" && output.sub2apiMonitor;
  }
  if (Object.hasOwn(output, "bulkActions")) output.bulkActions = Boolean(principal);
  return output;
}

function normalizeModules(value) {
  return [...new Set((Array.isArray(value) ? value : []).map(String).filter((id) => MODULE_IDS.includes(id)))];
}

function normalizeName(value) {
  const name = String(value || "").trim();
  if (!name || name.length > 120) throw new AccessError(400, "Key 名称无效", "invalid_key_name");
  return name;
}

function positiveInt(value, fallback) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 10_000) {
    throw new AccessError(400, "并发或队列上限必须是 1–10000 的整数", "invalid_limit");
  }
  return number;
}

function expiry(value, clock = () => Date.now()) {
  if (value === null) return null;
  if (value === "" || value === undefined) {
    return new Date(clock() + DEFAULT_KEY_DAYS * 24 * 60 * 60 * 1000).toISOString();
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.getTime() <= clock()) {
    throw new AccessError(400, "Key 有效期无效", "invalid_expiry");
  }
  return date.toISOString();
}

function parseCookies(value) {
  const result = {};
  for (const part of String(value || "").split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return result;
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > 1_048_576) throw new AccessError(413, "请求体过大", "body_too_large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("body");
    return value;
  } catch {
    throw new AccessError(400, "请求 JSON 格式错误", "invalid_body");
  }
}

function sendJson(res, status, payload) {
  if (status === 204) {
    res.writeHead?.(204);
    res.end?.();
    return;
  }
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader?.("Cache-Control", "no-store");
  res.setHeader?.("Content-Type", "application/json; charset=utf-8");
  res.end?.(body);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function safeEqual(left, right) {
  const a = Buffer.isBuffer(left) ? left : Buffer.from(String(left));
  const b = Buffer.isBuffer(right) ? right : Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function boolEnv(value, fallback) {
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

function normalizeSameSite(value) {
  const normalized = String(value).toLowerCase();
  return normalized === "strict" ? "Strict" : normalized === "none" ? "None" : "Lax";
}

async function verifyPassword(password, encoded) {
  const parts = String(encoded || "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, nText, rText, pText, saltText, digestText] = parts;
  const N = Number(nText);
  const r = Number(rText);
  const p = Number(pText);
  if (![N, r, p].every((value) => Number.isInteger(value) && value >= 1)) return false;
  try {
    const derived = await scryptAsync(password, Buffer.from(saltText, "base64url"), 64, {
      N, r, p, maxmem: Math.max(32 * 1024 * 1024, 128 * N * r * 2),
    });
    return safeEqual(derived, Buffer.from(digestText, "base64url"));
  } catch {
    return false;
  }
}
