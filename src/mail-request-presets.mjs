// 预设只描述取件链接到 API 的映射；请求、列表排序与正文解析走通用流程。
const PICKUP_PRESETS = [{
  hostname: "icmail.jipwo.com",
  pathname: "/v1/code",
  tokenParam: "token",
  listUrl: "/v1/inbox/messages",
  detailUrl: "/v1/inbox/messages/{cursor}",
  messagesPath: "messages",
  headers: { "x-icmail-view": "pickup" },
}];

export function resolveMailRequestPreset(value, request) {
  if (request.method !== "GET") return null;
  const url = new URL(value);
  const preset = PICKUP_PRESETS.find((entry) => url.protocol === "https:"
    && url.hostname === entry.hostname && !url.port && url.pathname === entry.pathname);
  const token = preset && url.searchParams.get(preset.tokenParam);
  if (!token) return null;
  return {
    url: new URL(preset.listUrl, url).href,
    request: {
      ...request,
      headers: { ...request.headers, ...preset.headers, authorization: `Bearer ${token}` },
      detailUrl: request.detailUrl || preset.detailUrl,
      messagesPath: request.messagesPath || preset.messagesPath,
    },
    sensitiveValues: [token],
    subjectPattern: /(?:log[ -]?in|sign[ -]?in|verification|verify|security\s*code|one[- ]time|\botp\b|(?:openai|chatgpt).*\bcode\b|验证码|校验码|登录)/i,
  };
}
