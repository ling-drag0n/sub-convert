# 邮件取件方式

邮件 API 配置支持直接取码和“列表 → 正文”取码。两者使用相同的旧邮件基线、轮询、时间过滤和自动提交流程。

## 直接取码

填入账号的完整取件地址即可。响应可以是 JSON 验证码、嵌套邮件正文、HTML 或纯文本六位码；GET、POST 及原有取件格式继续支持。

## 列表与正文

在“邮件 API 请求配置 → 列表与正文”中按实际接口填写：

- **统一请求 URL**：列表接口地址。GET 也可以留空，沿用每个账号自己的地址。
- **请求头 JSON**：接口需要的鉴权头，例如 `{"Authorization":"Bearer TOKEN"}`。
- **邮件列表字段**：通常留空，自动识别数组和 `messages/items/results/data` 等包装；非标准结构可填 `data.letters`。
- **邮件正文地址**：列表仅返回摘要时填写，例如 `/api/messages/{id}`、`/v1/inbox/messages/{cursor}`。变量来自该封邮件摘要，值会进行 URL 编码。正文请求使用 GET，并沿用列表请求头。

示例配置：

```json
{
  "method": "GET",
  "url": "https://mail.example/api/messages",
  "headers": { "Authorization": "Bearer TOKEN" },
  "messagesPath": "data.letters",
  "detailUrl": "/api/messages/{id}"
}
```

列表已有正文或验证码时直接解析；列表提供 `detail_url/detailUrl/url/href/links.self` 正文链接时自动跟进，同源鉴权头随请求发送。仅有邮件 ID 而没有正文地址的接口需要配置模板，程序会明确提示，不猜测后台路径。

按邮件时间降序检查，缺时间时保留接口顺序并参考 `cursor`。每轮最多检查最近 5 封，取得最新可用验证码后立即返回。正文暂未就绪时继续轮询。正文接口的 HTTP 错误、请求超时和缺少规则分别报告。

`id/message_id/cursor` 和时间只用于定位、去重及过滤，不作为验证码。正文缺少时间时沿用列表时间；登录阶段只提交本次验证码请求之后的新邮件。

## 取件链接预设

已有 ICMail 取件链接保持直接填写。`src/mail-request-presets.mjs` 只描述链接、鉴权和列表/正文路径映射；排序、请求、正文解析由通用引擎处理。其他服务通过上述配置接入，无需修改代码。
