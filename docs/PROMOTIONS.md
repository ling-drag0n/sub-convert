# 账号优惠与试用检测

## 使用

- 高级授权面板：每行「检测优惠/试用」，或勾选账号后「检测所选优惠」。
- Studio 重登页：复用结果勾选框，支持逐条和勾选批量检测。
- 支持「是否有优惠」和「具体优惠活动」两个筛选。
- 账号名下只显示一行活动名称，最多两个，多出的显示 `+N`。鼠标悬停可看全名，具体活动筛选仍包含所有有效活动。
- 高级面板在数据库分页前筛选；切换筛选条件清空勾选，翻页保留勾选。
- Studio 筛选当前已加载的重登结果，不额外读取历史账号。
- Studio 检测中可停止；批量请求中取消任一行会明确取消本批，原授权结果保留。

检测使用后端已保存、通过身份校验的 Web Session，独立于登录主流程。
不重新登录、不刷新 RT，不兑换优惠或创建订单；原始 Session、AT 和结果下载保持不变。

## 检测范围与结果

固定只读请求 `GET /backend-api/accounts/check/v4-2023-04-27`，
只读取当前账号工作区的 `eligible_promo_campaigns`，不合并
`eligible_offers` 或其他工作区。
「具体优惠活动」下拉只显示已确认的活动名称。

活动目录为空或确认没有可用活动时显示「无优惠」。
没有返回活动目录时，已有付费记录或当前为付费方案的账号显示「无优惠」，其余显示「待确认」。
结构异常、查询失败和登录失效不会计为无优惠；重测失败时旧活动不再展示或进入筛选。
旧版跨工作区优惠快照需重新检测一次，不影响原授权结果。
重新获取授权后，上一次的优惠快照也不参与展示和筛选。

完成授权后原运行环境已释放；检测使用当前任务/默认代理池的第一条代理，
创建独立临时网络环境，不轮换重试安全验证。

## 本地接口

接口沿用工作区身份与 CSRF 校验，不接受客户端传入 Token、Cookie 或上游地址。

```http
POST /api/jobs/{id}/promotions/check
{}

POST /api/jobs/promotions/check-batch
{"ids":["JOB_ID"]}

POST /api/jobs/query
{"page":1,"promotionStatus":"eligible","promotionOffer":""}

POST /api/jobs/selection
{"promotionStatus":"eligible","promotionOffer":""}
```

单条返回 `{id,email,promotion,job}`；批量返回逐项结果及
`succeeded / failed / unsupported` 计数。OAuth 结果标记「需要 Web 授权」。
查询返回 `promotionOptions.offers`，活动数量按账号去重。

## 验收命令

```text
npm run test:promotions
npm run check:architecture
npm run build
npm run test:promotions:browser
npm run test:authorization-copy
npm run test:authorization-copy:browser
npm run test:relogin-phone
```

专项测试使用本地合成账号、隔离 SQLite 和注入的上游响应。
浏览器截图写入 `artifacts/promotion-console.png` 与 `artifacts/promotion-studio.png`。

优惠和手机弹窗浏览器测试阻止非本地请求，不访问真实账号。
