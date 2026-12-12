# MISSION — magpie-omniai 全量修复 0.2.0

## GOAL
把 `D:\DSH NEXT\Harness\workspace\default-workspace\magpie-omniai` 从“聊天可用”修到全审计问题闭环：功能、效率、协议、韧性、工具、签到、CI、文档；发布 v0.2.0 到 GitHub + magpie 并真实验证。

## CONSTRAINTS
- 不重启 magpie；改装机只 `magpie plugin rm/add #sha` + `magpie provider on omniai`。
- 配置变更先备份 `plugin-auth.json/providers.json/plugins.json/limit-notices.json`。
- GitHub 账号 `nircikt`；绝不发布 npm。
- 不输出真实 sk/JWT。
- 遵守 dsh-plugin-dev：测试用真实源码；CRLF/error-first/cancel/abort/inflight/confirm/ambiguous。
- 任务结束删除本会话临时探针/缓存；保留交付物、源码、备份、append-only 日志。
- 中文回复，直接执行，不询问授权。

## FINDINGS
| id | 事实 | 证据 | 置信 |
|---|---|---|---|
| F1 | 0.1.1 协议正确：`@ai-sdk/openai` → `/v1/responses`；CC 400、messages 403 | `src/provider.mjs:23`、真 Key 探测、CHANGELOG 0.1.1 | 高 |
| F2 | 纯 Key 无额度是错误判断：`GET /v1/usage` 真 Key 200，余额/今日/model_stats 可读 | 三审计一致，`index.mjs:202` 需改 | 高 |
| F3 | 每日签到端点存在：`GET /api/checkin/status`、`POST /api/checkin`，JWT；菜单暴露 daily-checkin | `/checkin/calendar.js`、settings/public | 高 |
| F4 | SSE 只认 LF `\n\n`，CRLF 慢流 504、CRLF 错误帧吞正文 | `relay.mjs:88/159`、stub 探针 | 高 |
| F5 | usage inflight 死代码，3 并发 → 6 次用户面请求 | `index.mjs:32` 声明未用 | 高 |
| F6 | usage 超时不 abort 上游；cacheKey 含 JWT；asked 绕过缓存 | `index.mjs:204/267-283` | 高 |
| F7 | 模型能力位把 `gpt-6-*` 判纯文本无推理 | `provider.mjs` 正则到 gpt-5 | 高 |
| F8 | tool 钩子完全没有；站点活动/公告/Key/积分未覆盖 | `index.mjs` 无 `tool` | 高 |
| F9 | 目录失败清空（静态 MODEL_DEFS=[]），无 last-good | `catalog.mjs`、`provider.mjs` | 高 |
| F10 | README 121 项漂移，实际 127；CRLF 声明虚假 | `README.md`、check 输出 | 高 |
| F11 | 发布门 v0.1.1 当前 0 fail；55 tests / 127 check 全绿 | 实测 | 高 |

## DECISIONS
- 版本目标 v0.2.0；保持 provider id `omniai`、包名、仓库名不变。
- 首轮实现范围：P0+P1 全修；P2 有明确端点的只读/写 tool 一并补齐，站点关闭项只做门禁说明。
- SSE 选择“无阻塞快速出口”：流式立即返回，流内错误帧 `controller.error()`；同时保证 CRLF/CR-only/LF。
- usage 按 key hash  inflight + cache；`/v1/usage` 作为 Key 级真源，JWT progress 为账号级补充。
- checkin 用 `auth.checkin` 原生钩子；纯 Key 登录 `ineligible`，不 failed、不 expired。
- 工具同包 `tool`，不建独立包；写操作带 `needConfirm`/`ambiguous`。

## DEAD_ENDS
- 视觉模型读用户截图失败；改用真 Key HTTP 探测拿协议事实。
- 旧 chat/completions 路线：站点 400 `chat_completions_disabled`，勿回退。

## NEXT
实现 v0.2.0 补丁：usage-key + checkin + tools + SSE 行状态机 + usage inflight/abort + capability family + catalog last-good + headers/error body + CI/docs/tests。验收：全测试绿、check 绿、release verify 绿、装机后 provider test + 网关/key usage/checkin 状态验证。

## STATUS — COMPLETE (2026-12-13)
- 实现并发布 v0.2.0：99 tests / 217 checks 全绿。
- 发布门：`git tag v0.2.0` → commit `1a0140153f70dcacf633923152c69c2f39f87908`，GitHub Release 已发布。
- 装机：`github:nircikt/magpie-omniai#1a0140153f70dcacf633923152c69c2f39f87908` 0.2.0，provider on，9 个工具注册。
- 真机：`magpie provider test omniai` responses ✓；网关非流式 + 流式均通；`magpie quota refresh omniai` 读到余额 1759.97 left。
- 验证脚本：除工作树有任务账本提交外，tag/release/version/install/provider 全 ok；账本提交后工作树干净。

## EVIDENCE_LOG
`D:\DSH NEXT\Harness\workspace\default-workspace\magpie-omniai\MISSION-EVENTS.jsonl`（append-only）
