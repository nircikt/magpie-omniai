# Changelog

## 0.1.0 — 2026-12-13

首个版本：把 sub.omniai.cc（Sub2API 网关 0.2.18）接进 magpie。

- provider `omniai`，基址 `https://sub.omniai.cc/v1`（OpenAI 兼容）。
- 登录两种方式：API Key（sk-…）、站点账号（邮箱+密码 → 自动取用/创建 Key + JWT 读额度）。
- 动态模型目录：`GET /v1/models`，按 Key 隔离缓存（10 分钟成功 / 30 秒失败），过滤原型名 id，不编造静态模型。
- 额度卡片：`/api/v1/subscriptions/progress` 的日/周/月窗口（`used` 为百分比数值）、账户余额钱包、Key 额度。
- 错误分类：401 Key 失效 → expired；403 分组/订阅 → 403 kept；额度不足 → 429 + Retry-After；503 瞬时 → kept；模型级 → 404。
- SSE：首帧错误侦察（HTTP 200 + `event: error` 也能归一成真实状态码）、跨 chunk / CRLF / keepalive 兼容、空闲看门狗、取消穿透到 reader。
- 自检：49 条离线测试 + 121 项 check（manifest/图标/契约形状/运行时行为/编码）。
