function defineValue(target, name, value) {
  try {
    Object.defineProperty(target, name, {
      configurable: true,
      enumerable: false,
      writable: true,
      value,
    });
  } catch (_) {}
}

function numberOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function brandsFromClientHints(value) {
  const brands = [];
  const pattern = /"([^"]+)";v="([^"]+)"/g;
  for (const match of String(value || "").matchAll(pattern)) {
    brands.push({ brand: match[1], version: match[2] });
  }
  return brands;
}

function installRuntimeEnvironment(win, source = {}) {
  const nested = source.browserIdentity && typeof source.browserIdentity === "object"
    ? source.browserIdentity
    : {};
  const identity = { ...nested, ...source };
  const userAgent = String(identity.userAgent || "");
  const locale = String(identity.locale || identity.language || "zh-CN");
  const languages = Array.isArray(identity.languages) && identity.languages.length
    ? identity.languages.map((value) => String(value))
    : [locale, "zh"];
  const userAgentData = identity.userAgentData && typeof identity.userAgentData === "object"
    ? identity.userAgentData
    : {};
  const brands = Array.isArray(userAgentData.brands) && userAgentData.brands.length
    ? userAgentData.brands
    : brandsFromClientHints(identity.secChUa);
  const platform = String(identity.platform || "MacIntel");
  const platformName = String(
    userAgentData.platform
      || String(identity.secChUaPlatform || "").replace(/^"|"$/g, "")
      || (platform === "Win32" ? "Windows" : "macOS"),
  );
  const screen = identity.screen && typeof identity.screen === "object" ? identity.screen : {};
  const width = numberOr(identity.screenWidth ?? screen.width, 1920);
  const height = numberOr(identity.screenHeight ?? screen.height, 1080);
  const devicePixelRatio = numberOr(identity.devicePixelRatio ?? screen.devicePixelRatio, 1);
  const hardwareConcurrency = numberOr(identity.hardwareConcurrency, 8);
  const deviceMemory = numberOr(identity.deviceMemory, 8);
  const timezoneId = String(identity.timezoneId || "UTC");

  defineValue(win.navigator, "userAgent", userAgent);
  defineValue(win.navigator, "appVersion", userAgent.replace(/^Mozilla\//, ""));
  defineValue(win.navigator, "platform", platform);
  defineValue(win.navigator, "language", locale);
  defineValue(win.navigator, "languages", languages);
  defineValue(win.navigator, "userAgentData", Object.freeze({
    brands,
    mobile: Boolean(userAgentData.mobile ?? identity.secChUaMobile === "?1"),
    platform: platformName,
    getHighEntropyValues: async () => ({
      brands,
      mobile: Boolean(userAgentData.mobile ?? identity.secChUaMobile === "?1"),
      platform: platformName,
      architecture: String(userAgentData.architecture || ""),
      bitness: String(userAgentData.bitness || ""),
      model: String(userAgentData.model || ""),
      platformVersion: String(userAgentData.platformVersion || identity.osVersion || ""),
      uaFullVersion: String(userAgentData.uaFullVersion || ""),
    }),
  }));
  defineValue(win.navigator, "hardwareConcurrency", hardwareConcurrency);
  defineValue(win.navigator, "deviceMemory", deviceMemory);
  defineValue(win.navigator, "webdriver", undefined);
  defineValue(win.screen, "width", width);
  defineValue(win.screen, "height", height);
  defineValue(win.screen, "availWidth", numberOr(identity.screenAvailWidth ?? screen.availWidth, width));
  defineValue(win.screen, "availHeight", numberOr(identity.screenAvailHeight ?? screen.availHeight, height));
  defineValue(win.screen, "colorDepth", numberOr(identity.colorDepth ?? screen.colorDepth, 24));
  defineValue(win.screen, "pixelDepth", numberOr(identity.pixelDepth ?? screen.pixelDepth, 24));
  defineValue(win, "devicePixelRatio", devicePixelRatio);

  const NativeDateTimeFormat = win.Intl?.DateTimeFormat;
  if (NativeDateTimeFormat && !NativeDateTimeFormat.__subConvertTimezonePatched) {
    const DateTimeFormat = function DateTimeFormat(locales, options) {
      const resolvedOptions = { ...(options || {}) };
      if (!Object.hasOwn(resolvedOptions, "timeZone")) {
        resolvedOptions.timeZone = timezoneId;
      }
      return new NativeDateTimeFormat(locales, resolvedOptions);
    };
    Object.setPrototypeOf(DateTimeFormat, NativeDateTimeFormat);
    DateTimeFormat.prototype = NativeDateTimeFormat.prototype;
    Object.defineProperty(DateTimeFormat, "__subConvertTimezonePatched", { value: true });
    defineValue(win.Intl, "DateTimeFormat", DateTimeFormat);
  }
}

module.exports = { installRuntimeEnvironment };
