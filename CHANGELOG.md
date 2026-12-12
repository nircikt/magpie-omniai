# Changelog

## 0.1.1 — 2026-12-13

**修复致命协议错配：站点已停用 `/v1/chat/completions`，必须走 Responses API。**

实测（真 Key，2026-12-13）：

| 端点 | 结果 |
|---|---|
| `GET /v1/models` | 200，2 个模型 `gpt-6-astra` / `gpt-6.1-sol` |
| `POST /v1/chat/completions` | **400** `chat_completions_disabled`：「本站已停用 /v1/chat/completions 接口，请改用 /v1/responses（Responses API）」 |
| `POST /v1/responses` | 200（非流式 JSON 与 `stream:true` 的 SSE 都通） |
| `POST /v1/messages` | 403 `This group does not allow /v1/messages dispatch` |

- provider `npm` 由 `@ai-sdk/openai-compatible`（打 chat/completions，全 400）改为 **`@ai-sdk/openai`**（打 `/v1/responses`）。
- relay 补齐 Responses 错误帧：`event: response.failed`（错误藏在 `response.error`）与 `event: error` 都归一成真实状态码，`response.created/in_progress/completed` 正常帧不误判。
- 新增错误码 `protocol_mismatch`：上游回 `chat_completions_disabled` / `responses_disabled` / `messages_disabled` 时，400 + 保留上游指引原文，不再糊成「请求无效」。
- 新增 6 条测试（Responses 路由/失败帧/正常帧/协议码），共 55 条，全绿。
- 真机端到端：经 relay 打 `gpt-6.1-sol` 非流式得到「收到」，`gpt-6-astra` 流式 10 个事件含 `response.completed`。
## 0.1.0 — 2026-12-13

首个版本：把 sub.omniai.cc（Sub2API 网关 0.2.18）接进 magpie。

- provider `omniai`，基址 `https://sub.omniai.cc/v1`（OpenAI 兼容）。
- 登录两种方式：API Key（sk-…）、站点账号（邮箱+密码 → 自动取用/创建 Key + JWT 读额度）。
- 动态模型目录：`GET /v1/models`，按 Key 隔离缓存（10 分钟成功 / 30 秒失败），过滤原型名 id，不编造静态模型。
- 额度卡片：`/api/v1/subscriptions/progress` 的日/周/月窗口（`used` 为百分比数值）、账户余额钱包、Key 额度。
- 错误分类：401 Key 失效 → expired；403 分组/订阅 → 403 kept；额度不足 → 429 + Retry-After；503 瞬时 → kept；模型级 → 404。
- SSE：首帧错误侦察（HTTP 200 + `event: error` 也能归一成真实状态码）、跨 chunk / CRLF / keepalive 兼容、空闲看门狗、取消穿透到 reader。
- 自检：49 条离线测试 + 121 项 check（manifest/图标/契约形状/运行时行为/编码）。
