# magpie-omniai

把 [sub.omniai.cc](https://sub.omniai.cc)（**Sub2API** 网关，站点版本 0.2.18）接进 magpie 的 provider 插件：用站点签发的 API Key 反代 `https://sub.omniai.cc/v1`，模型目录、流式输出、错误分类、额度卡片都按 Sub2API 的真实契约实现。

## 站点事实（2026-12-13 实测 + 源码核对）

| 项 | 事实 |
|---|---|
| 网关 | `https://sub.omniai.cc/v1`，**只走 Responses API**：`/v1/models`、`/v1/responses`（`/v1/chat/completions` 已停用，`/v1/messages` 该分组 403） |
| 鉴权 | `Authorization: Bearer sk-…`（站点默认 `sk-` + 64 hex；站点自定义 Key 要求 ≥16 位（插件按 ≥8 字符放行，兼容代理改写）） |
| 用户面 API | `https://sub.omniai.cc/api/v1`，JWT + 信封 `{code:0,message,data}` |
| 注册 | **必须邀请码**（`settings/public`: `invitation_code_enabled=true`），无验证码 |
| 模型广场 | 关闭（`model_plaza_enabled=false`）；`/v1/models` 必须带 Key 才可读，且按分组过滤 |
| 额度 | 订阅窗口在 `/api/v1/subscriptions/progress`（`limit_usd/used_usd/percentage/resets_at`） |
| 错误 | 网关 OpenAI 信封；HTTP 200 的 SSE 也可能带 `event: error` 帧 |

## 安装

```powershell
magpie plugin add github:nircikt/magpie-omniai#<sha>
magpie plugin login omniai          # 先登录（API Key 或站点账号）
magpie provider on omniai           # 登录后才会出现这个 provider，顺序不能反
```

> 实测：登录之前 `magpie provider on omniai` 会报 `no provider "omniai"`——宿主只列出「有账号」的 provider（`magpie providers` 同此口径），而 `magpie plugin list` 里插件卡片与 `not signed in` 提示已经在了。先登录，再开 provider。
>
> 另一个历史坑：若该 provider id 曾在 magpie 里被删过，`~/.config/magpie/providers.json` 的 `deleted[]` 会留一条墓碑（`{"id":"omniai",...}`），此后即使插件装好也不再显示。删掉那条墓碑即可（改前先备份）。

本地开发目录同样：`magpie plugin add D:\...\magpie-omniai`。

## 登录

两种方式，任选一种：

1. **API Key（sk-…）** —— 粘贴站点「API Keys」页创建的 Key。最简单，但额度卡片读不到（站点没有免登录额度端点）。
2. **站点账号登录（邮箱 + 密码）** —— 插件调用 `/api/v1/auth/login`，自动取用现有 active Key（没有就按首个可用分组创建一个），同时持有 JWT 用于额度卡片。
   - 账号启用了 TOTP 2FA 时，请改用方式 1。
   - 密码只在登录请求里使用，不落盘；落盘的是 Key + JWT refresh_token。

## 模型目录

- 未登录时 provider 卡片显示 **0 个模型**：站点不提供匿名模型目录（`/v1/models` 与 `/groups/available` 都是 401），本插件**不编造模型 id**。
- 登录后由 `GET /v1/models` 动态拉取（按 Key 的分组过滤），10 分钟缓存、失败 30 秒退避、按 Key 隔离。
- 网关不返回上下文长度与模态，插件不伪造 `limit.context`；能力位按模型家族保守推断（vision / reasoning / tools）。

## 额度卡片

用站点账号登录后，`/api/v1/subscriptions/progress` 的每条订阅窗口映射成 magpie 窗口：

- `日/周/月额度`：`used` = `percentage`（0–100 的百分比数值），`display` = `$已用 / $上限 · 剩余 $x`，`resetsAt` = 站点 `resets_at`。
- `账户余额`：钱包窗口，只给 `balance`（不参与路由）。
- `Key 额度`：登录时记录 Key 的 `quota/quota_used`，按比例显示。
- 纯 Key 登录（无 JWT）时 windows 为空，不报错。

## 错误映射（决定 magpie 换号还是搁置模型）

| 上游 | 插件输出 | 说明 |
|---|---|---|
| 401 `API_KEY_REQUIRED/INVALID_API_KEY/API_KEY_DISABLED/USER_*` | 401 + `X-Magpie-Sign-In: expired` | Key 就是登录态，需重新登录 |
| 403 `ACCESS_DENIED/GROUP_*/SUBSCRIPTION_*/API_KEY_EXPIRED` | 403 + `kept` | Key/分组状态错误，不标账号过期 |
| 403 `INSUFFICIENT_BALANCE`、`SUBSCRIPTION_INVALID` | 429 + `Retry-After` | 额度问题，让宿主换号/退避 |
| 429 全部码 | 429 + `Retry-After`（缺失回退 60s） | 限流/额度/并发 |
| 503 `API_KEY_AUTH_OVERLOADED/billing_service_error` | 503 + `kept` | 瞬时降级 |
| 404 `model_not_found` | 404 | 只搁置该模型 |
| 200 + SSE `event: error` | 对应状态码 | 首帧侦察，绝不把错误当正文 |

## 已知边界

- 站点注册需要邀请码；没有账号时插件只能以「API Key」方式使用。
- Key 的并发上限由站点分组决定，插件 `maxConcurrency=2`。
- 上下文长度未知：magpie 不提前压缩，超长请求由站点返回 400。
- `/v1/models` 只在该 Key 的分组内可见；换 Key/换组后目录会变化（10 分钟内可能仍是旧缓存）。
- **协议只有 Responses**：站点 2026-12-13 实测 `POST /v1/chat/completions` → 400 `chat_completions_disabled`，`POST /v1/messages` → 403。插件据此把 provider 的 `npm` 声明为 `@ai-sdk/openai`（SDK 打 `{base}/responses`）；若你把 provider 改成 chat 兼容族，所有请求都会 400，这不是模型问题。
- 站点的 SSE 事件是 Responses 风格（`response.created` / `response.output_text.delta` / `response.completed`），错误以 `event: response.failed` 或 `event: error` 下发，插件两种都识别并归一成真实状态码。

## 开发

```powershell
node --test tests/*.test.mjs   # 55 项，零联网（stub fetch）
node scripts/check.mjs         # 121 项契约/编码/运行时行为自检
```
