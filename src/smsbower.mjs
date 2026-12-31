const DEFAULT_API_BASE = "https://smsbower.page/stubs/handler_api.php";
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 1_000_000;

export class SmsBowerError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "SmsBowerError";
    this.code = options.code ?? null;
    this.terminal = Boolean(options.terminal);
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

export function createSmsBowerClient(options = {}) {
  const apiKey = String(options.apiKey || "").trim();
  const apiBase = new URL(options.apiBase || DEFAULT_API_BASE);
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;

  if (!apiKey) return null;
  if (!/^https?:$/.test(apiBase.protocol)) throw new Error("SMSBower API 地址必须使用 HTTP 或 HTTPS");

  async function request(action, params = {}, options = {}) {
    const url = new URL(apiBase);
    url.searchParams.set("api_key", apiKey);
    url.searchParams.set("action", action);
    Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, String(value)));

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const signal = combineSignals(options.signal, controller.signal);
    try {
      signal.throwIfAborted();
      const response = await fetchImpl(url, {
        method: "GET",
        headers: { accept: "text/plain,application/json" },
        redirect: "error",
        signal,
      });
      const contentLength = Number(response.headers?.get?.("content-length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
        throw new SmsBowerError("接码平台响应过大", { terminal: true });
      }
      const text = (await response.text()).trim();
      signal.throwIfAborted();
      if (!response.ok) {
        const retryable = [408, 425, 429].includes(response.status) || response.status >= 500;
        throw new SmsBowerError(`接码平台返回 HTTP ${response.status}`, {
          terminal: !retryable,
          retryAfterMs: retryAfterMs(response.headers?.get?.("retry-after")),
        });
      }
      if (!text) throw new SmsBowerError("接码平台返回了空响应");
      if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
        throw new SmsBowerError("接码平台响应过大", { terminal: true });
      }
      return text;
    } catch (error) {
      if (options.signal?.aborted) throw abortError(options.signal);
      if (error?.name === "AbortError") throw new SmsBowerError("接码平台请求超时");
      if (error instanceof SmsBowerError) throw error;
      throw new SmsBowerError(`接码平台请求失败：${safeMessage(error?.message)}`);
    } finally {
      clearTimeout(timeout);
    }
  }

  async function setStatus(activationId, status, options = {}) {
    const text = await request("setStatus", { id: activationId, status }, options);
    if (["ACCESS_READY", "ACCESS_RETRY_GET", "ACCESS_ACTIVATION", "ACCESS_CANCEL"].includes(text)) return true;
    throw responseError(text, "更新号码状态失败");
  }

  async function getNumberLegacy(service, country, maxPrice = "", options = {}) {
    const params = { service, country };
    if (maxPrice !== "") params.maxPrice = maxPrice;
    const text = await request("getNumber", params, options);
    const match = /^ACCESS_NUMBER:([^:]+):(\+?\d+)$/.exec(text);
    if (!match) throw responseError(text, "获取手机号失败");
    let number;
    try {
      number = normalizePhoneNumber(match[2]);
    } catch (error) {
      error.requestId = match[1];
      throw error;
    }
    return { number, requestId: match[1] };
  }

  return {
    getNumber: getNumberLegacy,

    async getNumberV2(service, country, minPrice = "", maxPrice = "", options = {}) {
      const params = { service, country };
      if (minPrice !== "") params.minPrice = minPrice;
      if (maxPrice !== "") params.maxPrice = maxPrice;
      let payload;
      try {
        payload = parseJsonResponse(
          await request("getNumberV2", params, options),
          "V2 获取手机号返回格式不正确",
        );
      } catch (error) {
        if (error.code !== "BAD_ACTION" && !String(error.code || "").startsWith("ACCESS_")) throw error;
        const legacy = await getNumberLegacy(service, country, maxPrice, options);
        return { ...legacy, activationCost: null, canGetAnotherSms: null, activationTime: null, activationOperator: null };
      }
      const requestId = payload?.activationId ?? payload?.activation_id;
      const rawNumber = payload?.phoneNumber ?? payload?.phone_number;
      if (requestId == null || rawNumber == null) {
        const code = payload?.error || payload?.code || payload?.message || payload;
        if (String(code || "") === "BAD_ACTION") {
          const legacy = await getNumberLegacy(service, country, maxPrice, options);
          return { ...legacy, activationCost: null, canGetAnotherSms: null, activationTime: null, activationOperator: null };
        }
        throw responseError(code, "获取手机号失败");
      }
      let number;
      try {
        number = normalizePhoneNumber(rawNumber);
      } catch (error) {
        error.requestId = String(requestId);
        throw error;
      }
      return {
        requestId: String(requestId),
        number,
        activationCost: optionalNumber(payload.activationCost ?? payload.activation_cost),
        canGetAnotherSms: toBoolean(payload.canGetAnotherSms ?? payload.can_get_another_sms),
        activationTime: payload.activationTime ?? payload.activation_time ?? null,
        activationOperator: payload.activationOperator ?? payload.activation_operator ?? null,
      };
    },

    async getPriceOptions(service, options = {}) {
      const [pricesText, countriesText] = await Promise.all([
        request("getPrices", { service }, options),
        request("getCountries", {}, options),
      ]);
      return normalizePriceOptions(
        parseJsonResponse(pricesText, "价格接口返回格式不正确"),
        parseJsonResponse(countriesText, "国家接口返回格式不正确"),
        service,
      );
    },

    async getPriceTiers(service, options = {}) {
      try {
        const [pricesText, countriesText] = await Promise.all([
          request("getPricesV2", { service }, options),
          request("getCountries", {}, options),
        ]);
        return normalizePriceTiers(
          parseJsonResponse(pricesText, "V2 价格接口返回格式不正确"),
          parseJsonResponse(countriesText, "国家接口返回格式不正确"),
          service,
        );
      } catch (error) {
        if (error.code !== "BAD_ACTION") throw error;
        return this.getPriceOptions(service, options);
      }
    },

    async getSms(activationId, options = {}) {
      const text = await request("getStatus", { id: activationId }, options);
      if (text === "STATUS_WAIT_CODE") return { status: "waiting" };
      if (text.startsWith("STATUS_WAIT_RETRY")) {
        const lastCode = text.slice("STATUS_WAIT_RETRY".length).replace(/^:/, "").trim();
        return lastCode ? { status: "waiting", lastCode } : { status: "waiting" };
      }
      if (text === "STATUS_WAIT_RESEND") return { status: "waiting", canRequestAnother: true };
      if (text === "STATUS_CANCEL") throw new SmsBowerError("号码激活已被平台取消", { code: text, terminal: true });
      if (text.startsWith("STATUS_OK:")) {
        const code = findSixDigitCode(text.slice("STATUS_OK:".length));
        if (!code) throw new SmsBowerError("接码平台返回内容中没有找到独立的 6 位数字验证码", { terminal: true });
        return { status: "received", code };
      }
      throw responseError(text, "获取短信失败");
    },

    markReady(activationId, options = {}) {
      return setStatus(activationId, 1, options);
    },

    requestAnother(activationId, options = {}) {
      return setStatus(activationId, 3, options);
    },

    complete(activationId, options = {}) {
      return setStatus(activationId, 6, options);
    },

    release(activationId, options = {}) {
      return setStatus(activationId, 8, options);
    },
  };
}

function combineSignals(externalSignal, timeoutSignal) {
  if (!externalSignal) return timeoutSignal;
  if (externalSignal.aborted) return externalSignal;
  return AbortSignal.any([externalSignal, timeoutSignal]);
}

function abortError(signal) {
  if (signal?.reason) return signal.reason;
  const error = new Error("接码平台请求已取消");
  error.name = "AbortError";
  return error;
}

function responseError(value, fallback) {
  const code = safeMessage(value) || "UNKNOWN_ERROR";
  const descriptions = {
    BAD_KEY: "API Key 不正确",
    BAD_ACTION: "接口动作不正确",
    BAD_SERVICE: "服务代码不正确",
    NO_NUMBERS: "当前国家和服务暂无可用号码",
    NO_BALANCE: "账户余额不足",
    NO_ACTIVATION: "激活订单不存在",
    BAD_STATUS: "号码状态不正确",
    EARLY_CANCEL_DENIED: "当前订单暂时不允许取消",
    WRONG_MAX_PRICE: "最高价格低于当前可用价格",
  };
  const terminal = /^(?:BAD_KEY|BAD_ACTION|BAD_SERVICE|NO_BALANCE|NO_ACTIVATION|BAD_STATUS|BANNED|WRONG_MAX_PRICE)/.test(code);
  return new SmsBowerError(`${fallback}：${descriptions[code] || code}`, { code, terminal });
}

function retryAfterMs(value) {
  const seconds = Number(String(value || "").trim());
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1_000, 120_000) : null;
}

function findSixDigitCode(value) {
  return /(?:^|\D)(\d{6})(?!\d)/.exec(String(value || ""))?.[1] || null;
}

function parseJsonResponse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    throw responseError(value, fallback);
  }
}

function optionalNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toBoolean(value) {
  if (value === undefined || value === null || value === "") return null;
  if (value === true || value === 1 || value === "1" || String(value).toLowerCase() === "true") return true;
  if (value === false || value === 0 || value === "0" || String(value).toLowerCase() === "false") return false;
  return null;
}

function normalizePriceOptions(prices, countries, service) {
  if (!prices || typeof prices !== "object" || Array.isArray(prices)) {
    throw new SmsBowerError("价格接口返回格式不正确", { terminal: true });
  }
  const countryList = collectCountryRecords(countries);
  const countryIndex = new Map();
  countryList.forEach((country) => {
    const keys = [country.activate_org_code, country.id, country.slug, country.title, country.eng, country.chn, country.iso, country.__alias];
    keys.filter((key) => key !== undefined && key !== null && key !== "").forEach((key) => {
      countryIndex.set(String(key).toLowerCase(), country);
    });
  });

  const options = new Map();
  Object.entries(prices).forEach(([countryKey, services]) => {
    const details = services?.[service] || services;
    const cost = Number(details?.cost);
    const count = Number(details?.count);
    if (!Number.isFinite(cost) || cost < 0 || !Number.isFinite(count) || count <= 0) return;
    const countryInfo = countryIndex.get(String(countryKey).toLowerCase()) || {};
    const country = String(countryInfo.activate_org_code ?? countryKey);
    if (!/^\d{1,5}$/.test(country)) return;
    const option = {
      country,
      title: safeMessage(countryInfo.chn || countryInfo.title || countryInfo.eng || fallbackCountryName(country)),
      iso: /^[A-Z]{2}$/.test(String(countryInfo.iso || "").toUpperCase())
        ? String(countryInfo.iso).toUpperCase()
        : "",
      prefix: String(countryInfo.prefix || "").replace(/\D/g, "").slice(0, 4),
      price: cost,
      count: Math.floor(count),
    };
    const existing = options.get(country);
    if (!existing || option.price < existing.price) options.set(country, option);
  });

  const result = [...options.values()].sort((left, right) => (
    left.price - right.price
    || right.count - left.count
    || left.title.localeCompare(right.title)
  ));
  if (!result.length) throw new SmsBowerError("OpenAI 当前没有可购买的国家号码", { terminal: true });
  return result;
}

function normalizePriceTiers(prices, countries, service) {
  if (!prices || typeof prices !== "object" || Array.isArray(prices)) {
    throw new SmsBowerError("V2 价格接口返回格式不正确", { terminal: true });
  }
  const countryIndex = new Map();
  collectCountryRecords(countries).forEach((country) => {
    const keys = [country.activate_org_code, country.id, country.slug, country.title,
      country.eng, country.chn, country.iso, country.__alias];
    keys.filter((key) => key !== undefined && key !== null && key !== "")
      .forEach((key) => countryIndex.set(String(key).toLowerCase(), country));
  });

  const result = [];
  for (const [countryKey, services] of Object.entries(prices)) {
    const details = services?.[service] || services;
    const countryInfo = countryIndex.get(String(countryKey).toLowerCase()) || {};
    const country = String(countryInfo.activate_org_code ?? countryKey);
    if (!/^\d{1,5}$/.test(country) || !details || typeof details !== "object") continue;
    const rows = Array.isArray(details)
      ? details.map((item) => ({ price: item?.price ?? item?.cost, count: item?.count }))
      : Object.entries(details).map(([priceKey, value]) => ({
        price: value && typeof value === "object"
          ? value.price ?? value.cost ?? priceKey.replace(/^price/i, "")
          : priceKey.replace(/^price/i, ""),
        count: value && typeof value === "object" ? value.count : value,
      }));
    for (const row of rows) {
      const price = Number(row.price);
      const count = Number(row.count);
      if (!Number.isFinite(price) || price < 0 || !Number.isFinite(count) || count <= 0) continue;
      result.push({
        country,
        title: safeMessage(countryInfo.chn || countryInfo.title || countryInfo.eng || fallbackCountryName(country)),
        iso: /^[A-Z]{2}$/.test(String(countryInfo.iso || "").toUpperCase())
          ? String(countryInfo.iso).toUpperCase() : "",
        prefix: String(countryInfo.prefix || "").replace(/\D/g, "").slice(0, 4),
        service,
        price,
        count: Math.floor(count),
      });
    }
  }
  result.sort((left, right) => left.price - right.price
    || right.count - left.count
    || left.title.localeCompare(right.title));
  if (!result.length) throw new SmsBowerError("OpenAI 当前没有可购买的价格档位", { terminal: true });
  return result;
}

function collectCountryRecords(value) {
  const records = [];
  const visit = (item, alias = "", depth = 0) => {
    if (!item || depth > 5) return;
    if (Array.isArray(item)) {
      item.forEach((entry, index) => visit(entry, String(index), depth + 1));
      return;
    }
    if (typeof item !== "object") return;
    if (item.id !== undefined && (item.chn || item.eng || item.title || item.iso)) {
      records.push({ ...item, __alias: alias });
      return;
    }
    Object.entries(item).forEach(([key, entry]) => visit(entry, key, depth + 1));
  };
  visit(value);
  return records;
}

function fallbackCountryName(country) {
  return {
    7: "马来西亚",
    12: "美国（虚拟号码）",
    16: "英国",
    187: "美国",
    1001: "日本",
  }[country] || `国家 ${country}`;
}

function normalizePhoneNumber(value) {
  let phone = String(value || "").trim().replace(/[\s()-]/g, "");
  if (phone.startsWith("00")) phone = `+${phone.slice(2)}`;
  else if (!phone.startsWith("+")) phone = `+${phone}`;
  if (!/^\+[1-9]\d{6,14}$/.test(phone)) {
    throw new SmsBowerError("接码平台返回的手机号不是有效的国际格式", { terminal: true });
  }
  return phone;
}

function safeMessage(value) {
  return String(value || "").replace(/[\r\n]+/g, " ").trim().slice(0, 240);
}
