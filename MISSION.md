# MISSION — magpie-omniai 全面自检第2轮（基线0.3.1）

## GOAL
把 OmniAI 每日自动签到与兑换码功能完整接入 magpie-omniai：核实真实接口、导入指定站点会话且保留 API Key、自动签到调度与兑换历史/余额更新、测试审查、GitHub 发布及 magpie 装机实测，最后清理本会话临时文件。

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
- 当前版本目标 v0.3.0；保持 provider id `omniai`、包名、仓库名不变。v0.2.0为已完成历史基线。
- 首轮实现范围：P0+P1 全修；P2 有明确端点的只读/写 tool 一并补齐，站点关闭项只做门禁说明。
- SSE 选择“无阻塞快速出口”：流式立即返回，流内错误帧 `controller.error()`；同时保证 CRLF/CR-only/LF。
- usage 按 key hash  inflight + cache；`/v1/usage` 作为 Key 级真源，JWT progress 为账号级补充。
- checkin 用 `auth.checkin` 原生钩子；纯 Key 登录 `ineligible`，不 failed、不 expired。
- 工具同包 `tool`，不建独立包；写操作带 `needConfirm`/`ambiguous`。

## DEAD_ENDS
- 视觉模型读用户截图失败；改用真 Key HTTP 探测拿协议事实。
- 旧 chat/completions 路线：站点 400 `chat_completions_disabled`，勿回退。

## NEXT
2026-12-13 第四轮 v0.3.4 收口：四路修复与复审已集成；工具/签到取消与UTF-8字节帽新增d/e/f隔离红绿对照均成立。超大SSE改帧级增量字段探测器，release-review独占relay与sse-boundary测试；最新全量仅2项cancel时机回归（R4-01b/R4-3a），待pending裁决接线后重跑Node22/24并冻结。GitHub发布→pushed SHA装机→provider on→真实Responses/只读工具→verify-release；宿主PID1880不重启。最终证据更新工作区BUG#535。
2026-12-13 09:42 冻结验收：三通道签到统一完成。Node24/Node22各412/412、0fail/0cancelled，check各370项，git diff --check通过。较基线新增87例（9个新增测试文件）；独立复审整改已集成，结果及边界见docs/audit-v0.3.3.md。下一步提交v0.3.3、CI/Release、固定真实SHA装机与live只读工具/聊天验证；发布后的SHA和装机证据记工作区KNOWN_ISSUES，不反复变动发布commit。

2026-12-13 09:35 复审阶段更正：09:10的“全修/完成”仅为初轮中途结论，非最终验收。复审新增签到双别名账本与字段保留、hook取消后核心落账/缓存作废、索引sidecar原子降级与压实读窗口、relay有界增量探测/全生命周期取消/无signal错误体锁、readErrorBody超时EOF区分、usage同步getter回归。索引代理最新全量408/408（仍非冻结，工具签到并入共享核心在进行中）。relay明确限制256KiB/5s外信封原样HTTP200转发。待checkin-final完成工具接线后统一Node22/24矩阵、纠正最终计数、发布装机门禁；尚未commit/tag/push。

2026-12-13 09:10 第三轮全面自检完成（基线4d8b11b=v0.3.2→目标v0.3.3）。四路独立审计 + lead 自查共确证 12 缺陷并全修：lead usage 共享取消投毒；session A1 绑定归一/A2 索引锁丢写；redeem 7 处（claim 根/sent 边界/歧义/畸形行等）；checkin R1 host hook 绕账号锁+R2 退避+R3 异形状分裂；relay B3 大正文被 64KB 帽毁+B1 code:200 口径分叉+B2 readErrorBody 截断。host checkin hook 改驱共享 createCheckinRunner（账号锁+cred 稳定凭据锁+state 退避，取消只脱离调用方抛 AbortError，核心跑到底落盘）。全量 Node24/Node22 各 377/377、check 348/348；独立复审待并入；发布/装机进行中。宿主 PID1880 全程不重启。
2026-12-13 08:40 第三轮自检进行中（基线4d8b11b=v0.3.2，325/325绿）。四路独立审计子代理（audit4-session/checkin/redeem/relay）攻击第二轮新增代码。lead自查index.mjs装配层确证并修复1缺陷：usage共享读取merged=AbortSignal.any([ownerSignal,ctrl.signal])让发起方取消abort共享work毒化搭车方（探针RIDER_POISONED_BY_OWNER_CANCEL/CALLS=1），且记账挂发起方await抑制成功缓存→改共享work只带ctrl.signal、记账+清理收进共享promise、发起方与搭车方同口径只脱离自己（探针RIDER_OK，tests/audit4-usage.test.mjs U1/U2绿，usage相关45/45绿）。待四路审计结论→集成修复→全量Node22/24+复审→发布v0.3.3装机→KNOWN_ISSUES→清理。宿主PID1880不重启。
2026-12-13 08:30 第二轮全面审计修复与独立复审已完成；Node24.21/Node22.24均325/325测试、325/325自检通过，43例新增审计回归。复审确证的refresh flight互等死锁改内部re-key循环；索引锁判candidate.ok且await落盘；catalog全取消摘inflight；兑换已派发取消保留claim。最终补请求体预算耗尽504并cancel reader。已发布v0.3.2（4d8b11b）CI双矩阵绿、装机verify-release 0 fail。宿主PID1880全程不重启。

- 当前宿主0.1.5560；BUG#1未复发；4份配置备份时间戳20261213-041625。
- 最新281/281、check328/328（15测试文件）；无host写回跨工厂恢复、并发重登、基础槽宿主续期、非阻塞sidecar锁、degraded缓存不覆Key均已回归。
- 真机只读导入校验通过：1枚本站浏览器候选，refresh存在、Key归属一致；余额1658.7497694。真实历史1条；今日done，streak2，nextReset=2026-12-14T00:00:00+08:00。尚未宿主导入；无新兑换码所以无兑换POST。
- 子代理：fix-scheduler改scheduler与测试；audit-import改leveldb与测试；session-store新增自持会话仓与测试。主代理改index/credstore/tools/session-manager。
- 本轮临时输出：%TEMP%/omniai-round3-tests.txt；此前本会话.probe待收尾清理。

## STATUS — COMPLETE (2026-12-13)
- 实现并发布 v0.2.0：99 tests / 217 checks 全绿。
- 发布门：`git tag v0.2.0` → commit `1a0140153f70dcacf633923152c69c2f39f87908`，GitHub Release 已发布。
- 装机：`github:nircikt/magpie-omniai#1a0140153f70dcacf633923152c69c2f39f87908` 0.2.0，provider on，9 个工具注册。
- 真机：`magpie provider test omniai` responses ✓；网关非流式 + 流式均通；`magpie quota refresh omniai` 读到余额 1759.97 left。
- 验证脚本：除工作树有任务账本提交外，tag/release/version/install/provider 全 ok；账本提交后工作树干净。

## 0.3.0 — 进行中（每日签到 + 兑换）

### 已确证
- 签到契约来自站点 `/checkin/calendar.js`：`GET /api/checkin/status[?month]`、无 body `POST /api/checkin`，JWT，成功严格 `code:0`；`next_reset_at` 是下次资格真源。
- 兑换：`POST /api/v1/redeem` `{code}`；历史 `GET /api/v1/redeem/history?page&page_size`；成功后 `/auth/me` 更新余额与并发数。
- 宿主凭据接口：`client.auth.set({path:{id},body})`；未知 `auth.get/lock` 是 `{data:undefined}` stub，不能靠函数存在判可用；`input.directory` 是 magpie 配置目录。
- 第3轮实测当前 CLI `magpie plugin --help` 存在 `plugin options <name> [<json>|off]`；可设置 `{"autoCheckin":true}`，此前摘要称无该子命令已过时；不混用 provider `auth.options` 声明。
- 签到模块 24 tests 全绿；根集成/插件/签到 55 tests 全绿（含一次 refresh 供 status+claim 回归）。
- 实际工具注册前缀 `magpie-omniai_`，v0.2.0 当前 9 个工具；v0.3.0 历史工具尚在并行集成。

### 约束与当前焦点
- 不重启 magpie；不改 provider id；不发布 npm；不输出真实凭据。
- 自动调度仅宿主常驻期间运行；多账号无明确选择不自动换号；调度器不自动读浏览器。
- 当前：收口 LevelDB/SST 真机导入、账号归属校验、跨进程调度锁、兑换历史与确认测试，再全量门禁、GitHub v0.3.0 发布与装机实测。
- 未提供真实兑换码，绝不编造/花费卡密；兑换以 mock 行为测试 + 真实历史只读验证。

## EVIDENCE_LOG
`D:\DSH NEXT\Harness\workspace\default-workspace\magpie-omniai\MISSION-EVENTS.jsonl`（append-only）
