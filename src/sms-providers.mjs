import { createLubanSmsClient } from "./luban-sms.mjs";
import { createSmsBowerClient } from "./smsbower.mjs";
import { createCustomSmsClient } from "./custom-sms.mjs";

export const SMS_PROVIDER_DEFINITIONS = [
  {
    id: "luban",
    name: "LubanSMS",
    description: "使用供应商编号获取手机号",
    fields: [
      { key: "apiKey", label: "API Key", type: "password", placeholder: "输入 LubanSMS API Key" },
      { key: "serviceId", label: "供应商编号", type: "text", placeholder: "例如 121949", summary: true },
    ],
  },
  {
    id: "smsbower",
    name: "SMSBower",
    description: "查询 OpenAI 实时价格和库存后选择国家",
    optionsEndpoint: "/api/sms-providers/smsbower/options",
    fields: [
      { key: "apiKey", label: "API Key", type: "password", placeholder: "输入 SMSBower API Key" },
      { key: "service", label: "服务代码", type: "hidden", defaultValue: "dr" },
      { key: "country", label: "国家与价格", type: "price-select", defaultValue: "1001", summaryKey: "countryLabel" },
      { key: "maxPrice", label: "最高价格", type: "hidden", required: false },
      { key: "countryLabel", label: "国家名称", type: "hidden", required: false },
      { key: "routes", label: "备用国家路线", type: "hidden", required: false },
    ],
  },
  {
    id: "custom",
    name: "自定义接码",
    description: "批量粘贴手机号和对应的接码 API",
    fields: [
      {
        key: "entries",
        label: "手机号与接码 API",
        type: "textarea",
        placeholder: "+861871291167----https://example.com/messages/1871291167",
      },
    ],
  },
];

export function publicSmsProviderDefinitions() {
  return SMS_PROVIDER_DEFINITIONS.map((provider) => ({
    ...provider,
    fields: provider.fields.map((field) => ({ ...field })),
  }));
}

export function createSmsProvider(providerIdValue, configValue = {}, options = {}) {
  const providerId = String(providerIdValue || "").trim().toLowerCase();
  const config = configValue && typeof configValue === "object" ? configValue : {};

  if (providerId === "luban") {
    const apiKey = validateApiKey(config.apiKey, "LubanSMS");
    const serviceId = String(config.serviceId || "").trim();
    if (!/^[a-zA-Z0-9._:-]{1,80}$/.test(serviceId)) throw new Error("请输入有效的 LubanSMS 供应商编号");
    const client = createLubanSmsClient({ apiKey, apiBase: options.lubanApiBase, fetchImpl: options.fetchImpl });
    return {
      id: "luban",
      name: "LubanSMS",
      apiKey,
      serviceLabel: serviceId,
      getNumber: (options) => client.getNumber(serviceId, options),
      getSms: (requestId, options) => client.getSms(requestId, options),
      release: (requestId, options) => client.release(requestId, options),
    };
  }

  if (providerId === "smsbower") {
    const apiKey = validateApiKey(config.apiKey, "SMSBower");
    const service = String(config.service || "dr").trim().toLowerCase();
    if (!/^[a-z0-9_]{1,32}$/.test(service)) throw new Error("请输入有效的 SMSBower 服务代码");
    const routes = normalizeSmsBowerRoutes(config);
    if (!routes.length) throw new Error("请先选择至少一个 SMSBower 国家");
    if (options.requireMaxPrice && routes.some((route) => !route.maxPrice)) {
      throw new Error("请先查询 SMSBower 实时价格并选择国家；再为备用国家选择价格");
    }
    const client = createSmsBowerClient({ apiKey, apiBase: options.smsBowerApiBase, fetchImpl: options.fetchImpl });
    const firstRoute = routes[0];
    const getNumberForRoute = async (route, requestOptions = {}) => {
      const order = client.getNumberV2
        ? await client.getNumberV2(service, route.country, route.minPrice, route.maxPrice, requestOptions)
        : await client.getNumber(service, route.country, route.maxPrice, requestOptions);
      const actualCost = Number(order.activationCost);
      const maxPrice = Number(route.maxPrice);
      if (Number.isFinite(actualCost) && Number.isFinite(maxPrice) && actualCost > maxPrice) {
        throw Object.assign(new Error("SMSBower 实际成交价超过所选最高价格"), {
          code: "WRONG_MAX_PRICE",
          terminal: true,
          requestId: order.requestId,
        });
      }
      return { ...order, route: { ...route } };
    };
    return {
      id: "smsbower",
      name: "SMSBower",
      apiKey,
      serviceLabel: firstRoute.countryLabel || config.countryLabel || `${service} / ${firstRoute.country}`,
      routes: getRoutes(routes),
      getRoutes: () => getRoutes(routes),
      getNumberForRoute,
      getNumber: async (requestOptions = {}) => {
        const order = await getNumberForRoute(firstRoute, requestOptions);
        return { requestId: order.requestId, number: order.number };
      },
      listNumberOptions: (requestOptions) => client.getPriceTiers
        ? client.getPriceTiers(service, requestOptions)
        : client.getPriceOptions(service, requestOptions),
      listPriceTiers: (requestOptions) => client.getPriceTiers
        ? client.getPriceTiers(service, requestOptions)
        : client.getPriceOptions(service, requestOptions),
      getSms: (requestId, options) => client.getSms(requestId, options),
      markReady: (requestId, options) => client.markReady(requestId, options),
      requestAnother: (requestId, options) => client.requestAnother(requestId, options),
      complete: (requestId, options) => client.complete(requestId, options),
      release: (requestId, options) => client.release(requestId, options),
    };
  }

  if (providerId === "custom") {
    const client = createCustomSmsClient({
      entries: config.entries,
      fetchImpl: options.fetchImpl,
      acquireEntry: options.acquireCustomSmsEntry,
    });
    return {
      id: "custom",
      name: "自定义接码",
      apiKey: "",
      serviceLabel: `${client.entryCount} 个号码`,
      getNumber: (options) => client.getNumber(options),
      getSms: (requestId, options) => client.getSms(requestId, options),
      release: (requestId, options) => client.release(requestId, options),
    };
  }

  throw new Error("请选择受支持的接码平台");
}

export function isSmsProviderConfigured(providerIdValue, configValue = {}) {
  const providerId = String(providerIdValue || "").trim().toLowerCase();
  const config = configValue && typeof configValue === "object" ? configValue : {};
  try {
    if (providerId === "smsbower") {
      const routes = normalizeSmsBowerRoutes(config);
      if (!routes.length || routes.some((route) => !route.maxPrice)) return false;
    }
    return Boolean(createSmsProvider(providerId, config));
  } catch {
    return false;
  }
}

function normalizeSmsBowerRoutes(config) {
  const source = Array.isArray(config.routes) && config.routes.length
    ? config.routes
    : [{
        country: config.country,
        countryLabel: config.countryLabel,
        minPrice: config.minPrice,
        maxPrice: config.maxPrice,
        priority: 1,
        enabled: true,
      }];
  return source
    .map((value, index) => {
      const route = value && typeof value === "object" ? value : {};
      const country = String(route.country || "").trim();
      const minPrice = String(route.minPrice || "").trim();
      const maxPrice = String(route.maxPrice || "").trim();
      if (!/^\d{1,5}$/.test(country)) return null;
      if (minPrice && !validSmsBowerPrice(minPrice)) throw new Error("请输入有效的 SMSBower 最低价格");
      if (maxPrice && !validSmsBowerPrice(maxPrice)) throw new Error("请先查询 SMSBower 实时价格并选择国家");
      if (minPrice && maxPrice && Number(minPrice) > Number(maxPrice)) {
        throw new Error("SMSBower 最低价格不能高于最高价格");
      }
      return {
        country,
        countryLabel: String(route.countryLabel || "").trim(),
        minPrice,
        maxPrice,
        priority: Number.isFinite(Number(route.priority)) ? Number(route.priority) : index + 1,
        enabled: route.enabled !== false,
      };
    })
    .filter(Boolean)
    .filter((route) => route.enabled)
    .sort((left, right) => left.priority - right.priority);
}

function validSmsBowerPrice(value) {
  return /^\d+(?:\.\d{1,6})?$/.test(value)
    && Number.isFinite(Number(value)) && Number(value) > 0;
}

function getRoutes(routes) {
  return routes.map((route) => ({ ...route }));
}

function validateApiKey(value, providerName) {
  const apiKey = String(value || "").trim();
  if (!/^[a-zA-Z0-9._-]{8,256}$/.test(apiKey)) throw new Error(`请输入有效的 ${providerName} API Key`);
  return apiKey;
}
