# Changelog

## 0.3.2 — 2026-12-13

第二轮全面自检（四路独立审计 + 主代理红证复现），修复 17 个确证缺陷，新增 4 个审计回归文件（35 例）。

### 自动签到调度
- 单次网络调用超时改为 `Promise.race` 出结论：忽略 AbortSignal 的传输不再让 tick 永挂、inflight 永不释放（旧版整个自动签到循环会静默死亡）。
- 调度互斥键改为账号粒度（`account-<uid/hash>`）：同一账号经两个槽位并发巡检不再双发领取 POST；scope 变更重载按配置目录停掉前任循环，杜绝新旧双循环。
- 状态写回改为写时重读 + 独立 `state-rmw` 短锁：多账号/多进程并发不再互相抹掉退避与已领标记。
- `session.ensure` 续期后仍无可用票（软失败）与抛错同口径写 30 分钟退避，不再每轮巡检重复消费一次性 refresh。

### 会话续期
- 共享续期 flight 屏蔽调用方 signal：任一调用方取消/超时只脱离自己的等待，已发出的一次性轮换 POST 必须拿到响应并落盘（调用方取消不再丢整条会话链）。
- 单飞/跨进程锁/last-good 摘要去掉 scope：同 Key+身份+同枚 refresh 的两个槽位共享去重；新增跨进程收养索引 `omniai-refresh-index.json`，锁内先收养再消费。
- `expires_in` 缺失时从 JWT exp 推算到期；合并续期结果时新 access 绝不继承旧记录的过期时刻（杜绝续期风暴烧链）。

### 兑换与工具
- 兑换前置持久独占 claim（`wx`+fsync，`omniai-redeem-claims/`）：并发/跨重载同码只发一次 POST；pending/success/损坏记录永久阻止重提（无 TTL），仅确定未发出/确定被拒才释放；claim 写失败零上游执行；歧义结果带机器字段 `do_not_retry:true`。
- HTTP 200 信封业务 5xx/408 升格为有效状态：兑换不再把「结果未知」判成终局失败诱导重提。
- `omniai_usage` 空/非 JSON/非对象 200 一律 `invalid_response`（不再伪成功）；body 读取纳入 45s 工具预算。
- `omniai_models` 透传 `ctx.abort` 到目录 fetch。
- 额度搭车方用自己的 signal 竞速即时取消，不再抑制发起方成功缓存（AC8）。

### 转发与目录
- SSE carry 重组顺序修正（block 在前、行尾在后）：跨 chunk 错误帧不再被当 200 正文吞掉；同名旧测试的假绿断言改为 `assert.rejects`。
- `streamThrough` 改 pull 驱动：背压由 ReadableStream HWM 传导，不再 microtask pump 抽干上游/饿死事件循环（旧版实测 OOM）。
- 200 顶层业务码（`INVALID_API_KEY`/`USAGE_LIMIT_EXCEEDED` 等）归一错误 Response（带 sign-in/retry-after 头）。
- Request 形输入显式取回活体 signal；请求 body 读取与取消/45s 预算竞速（undici `text()` 忽略 abort 不再永挂）。
- relay 与 catalog 出站 `redirect:"error"`：3xx 不再把站点 Key 与用户请求体带出 /v1（loopback 实证）。
- catalog 读体 1MiB 帽（到达即 cancel）；stale 标记打在浅拷贝上不再污染共享 last-good；force 并入 inflight 去重、finally 只删自己的登记；read/forceRead 接受调用方 signal。
- 空闲看门按 carry+text 联合判字段行：跨 chunk 拆分的 data 行也续期。

### 信封与门禁
- `isAuthCode` 补 `AUTH_UNAUTHORIZED` 与数字 401；`envelopeOk` 全站统一只认 `code:0/"0"` 或显式 `success:true`（删 200），200 信封认证失败统一 401 `session_expired`。
- `readErrorBody` 到达上限立即 cancel（抽干量 ≤ cap，不再 cap+一整块）。
- verify-release：on/off 只认行尾状态词、版本解析失败是门禁失败而非静默跳过、provider 行缺失计 fail。
- check：目标版本与 README 版本门改为 package.json 单一真源动态推导。

### 独立复审追加（final-review 子代理实测确证）
- 兑换 claim 释放区分派发前后（sent 标记）：POST 已派发后取消 = 结果未知，保留 pending + ambiguous，不再删 claim 放行同码二次 POST。
- 兑换 claim 身份改用解析后的稳定账号键 `accountKeyOf(auth)`（uid 优先）：account 省略/槽位别名/邮箱别名不再分裂出多份 claim。
- 续期收养链跟随 `chainTip`：索引/内存可能只记录中间跳快照，沿 refresh 追到链尖（按 at 取新、16 跳防环）；链尖不新鲜但 refresh 前进 → 以链尖为基重协调，绝不重消费死票。
- `runRefresh` 重协调改内部 re-key 循环（换锁不换 flight，≤8 跳守卫）：递归 ensure 在「锁内读回旧槽快照」时形成 flight 互等死锁（实测 HUNG），已消除；锁内旧槽快照不得回退已收养的链尖。
- 收养索引全文件 RMW 加 `refresh-index` 全局短锁（判 `candidate.ok`，20×25ms 重试），两次索引写入在外锁释放前 await 落盘，关闭旧票重消费窗口。
- catalog `joinFlight` 引用计数：共享 fetch 只带内部截止 signal，发起方取消不再 error 掉无 signal 搭车方；全部等待者取消才 abort 并按身份摘 inflight（紧随的新调用不被旧取消毒化）；每等待者 once 结算防守卫负数。
- catalog 超时（timedOut）走失败路径 null→stale last-good，不再被当用户取消重抛 AbortError。
- 测试隔离与假绿收口：redeem/plugin 测试 claim 落临时目录（不污染真实工作目录、跨运行不互相拦截）；audit2-tools BUG-2 每业务码独立卡密并断言 POST 恰 1 次（原共用卡密被本地 claim 拦截成覆盖盲区）。
- 新增 tests/audit3-review.test.mjs 七例复审回归（R1/R2/R3/R3b/R4/R5/R5b）。

## 0.3.1 — 2026-12-13

- 修复 Node 22 CI：在途签到/续期的截止计时器保持引用，避免 Promise 尚未完成时事件循环提前退出（0.3.0 CI 256 pass / 25 cancelled；非业务断言失败）。空闲巡检定时器仍 unref。
- 装机导入会话成功且 Key 指纹保持：宿主为 OAuth 会话新增账号槽，自动签到需显式 checkinAccount，工具需 account；原 API Key 槽保留。
- 修正文档 Plugin options 选择器：使用插件包名 `magpie-omniai` 或完整安装 spec，不使用 provider id `omniai`。
- Node 22.23.5 与 Node 24.21.0 全量各 282/282、0 cancelled；两环境自检全绿。增加独立子进程截止回归防止 event-loop 假绿。

## 0.3.0 — 2026-12-13

### 新增

- 每日自动签到可选调度：JSON Plugin options `autoCheckin:true`，默认关闭；北京时间日界、10 分钟巡检、失败退避与持久去重。仅 magpie 常驻时运行，不是系统级定时任务。
- 浏览器站点登录导入：显式登录时只读站点会话，核对账号归属并保留既有 API Key；调度器不自动读取浏览器。
- `omniai_redeem_history` 兑换记录分页工具；签到状态支持月份查询与连续天数/月累计摘要。

### 修复与安全

- 兑换要求 `confirm:true`，保留卡密大小写，只 POST 一次；歧义结果不重试，改查历史；成功后刷新余额/并发数。
- 签到仅接受明确资格字段，空 `{}` 不视为可领；暂停与无资格分流，优先采用权威 `next_reset_at`。
- 签到、工具、额度与宿主刷新共享 refresh 协调；自持 sidecar 保存轮换链，跨重启恢复并绑定账号/Key/登录代际，保留原 API Key。
- 调度器过期会话先续期再查状态，同轮 status/claim 共用新令牌；多账号裸 provider 报歧义，明确槽位按原槽位读写。
- LevelDB 跨文件按 sequence 合并（包括删除墓碑），不按文件修改时间复活旧会话。
- 兑换 408/5xx 按结果未知处理；POST 与后续余额查询共享 48 秒预算，避免宿主 55 秒截止丢失已成功结果。
- 对齐宿主真实凭据接口：写回使用 `{path:{id},body}`，不依赖未知 `auth.get` stub；账号锁校验 callback 确实执行；多账号缺省报歧义而非默认最新。
- `magpie.options` 使用 JSON 示例值 `{autoCheckin:false}`，不误写为 schema 对象。

> 发布前回归：281 tests / 328 checks 全绿。真实站点只读验证：现有 Key 归属匹配、兑换历史读取成功、今日签到状态 done。未提供新兑换码，兑换写入由 mock 覆盖；不伪造兑换成功记录。

## 0.2.0 — 2026-12-13

**从「聊天可用」修到全审计闭环：额度真源、自动签到、同包工具、SSE 双分帧、目录 last-good、CI 与发布门。**

### 额度（修掉三条硬错误）

- **纯 Key 额度恢复**：`GET /v1/usage`（Bearer Key）实测 200，可读余额、今日用量与 `model_stats`；此前「纯 Key 没有免登录额度端点」是错误结论，已删。新增 `src/usage-key.mjs`（端点 + 形状归一 + 数值守卫）。
- **inflight 去重真正生效**：原先 `inflight` 声明了却没用，3 并发会打出 6 次用户面请求；现在按 Key 哈希共用同一个上游 promise，搭车方各有自己的 `signal`，可即时取消，记账收在发起方。
- **abort 真的传到上游**：`usage` 超时/宿主取消时 `AbortController` 会 abort 上游请求，不再只是本地 `Promise.race` 空转。
- **cacheKey 不再含 JWT**：缓存键改成 Key 哈希（不含 access token），换 JWT 不再击穿缓存，也不把 token 片段写进键；成功 60 秒 / 失败 5 秒，宿主 `asked` 用 2 秒短 TTL 刷新（不再完全绕过）。缓存 256 条上限 + LRU prune。
- `/v1/usage` 的 `unrestricted/quota_limited` 两种模式都映射成窗口：余额/剩余用有限数字（缺值不编造），`quota`/`rate_limits` 只在有限且 `limit>0` 时产 used 百分比，`reset_at` → `resetsAt`、`expires_at` → `aside`；403 无分组静默空数组，其他错误抛 SiteError/ApiError 且文案脱敏。
- 额度读取合并三条来源：`/v1/usage`（Key 级真源）、订阅窗口（账号级补充）、Key `quota/quota_used`。

### 自动签到

- 新增 `auth.checkin` 原生钩子：`GET /api/checkin/status` 判断、未签则 `POST /api/checkin`；`src/checkin.mjs` 承载站点契约。
- 纯 Key 登录返回 **`ineligible`**（不是 `failed`，不清登录态）；需要站点账号（JWT）才可签。
- 取消不被伪装成「已签到 / 没有可领项」（`cancelled`/`claimed`/`done` 分开），429/5xx 保留 `kept` 让宿主退避。

### 同包 tools + 站点活动覆盖

- 新增 `tool` 钩子（同一个包，不建独立插件）：站点活动/公告、Key 列表、额度与用量、签到状态。
- 只读工具直接读站点账号态；写工具（签到、创建 Key）带 `needConfirm`，目标不唯一（多分组/多 Key）返回 `ambiguous` 并列候选，绝不猜。
- 站点关闭的功能（模型广场等）不提供工具、不返回假数据；纯 Key 登录时 JWT 类工具回报 `ineligible`。

### SSE / 流式

- **CRLF 与 LF 都认**：行状态机按 `\r\n` / `\r` / `\n` 统一切帧（此前只认 `\n\n`，CRLF 慢流会被看门狗判 504、CRLF 错误帧会吞掉正文）。
- **错误优先**：`event: error` 与 `event: response.failed` 都归一成真实状态码 + `Retry-After`，HTTP 200 也不当正文。
- **无阻塞快速出口**：流式拿到上游响应立即返回，流内错误 `controller.error()` 结束，不再为侦察首帧把整条流卡住。
- carry 缓冲加 1 MiB 护栏，超限走错误退出；压缩头（`content-encoding` / `content-length`）重包剔除。

### 模型与能力位

- 能力位补 `gpt-6` / `gpt-6.1` 家族（多模态 + 推理 + 工具），此前正则只到 `gpt-5`，新模型被误判成纯文本无推理。
- 目录 **last-good**：`/v1/models` 拉取失败保留上一次成功目录，不再清空成 0 个模型；缓存按 Key 隔离。

### 错误体与响应头

- 错误体读取加大小/时间上限（不把超大错误页读进内存、不无限等）。
- 响应头按白名单透传，`set-cookie` 一律剔除，避免把站点会话 cookie 泄给宿主或日志。
- `Retry-After` 统一封顶 60s、非法值回退 60s；显式 `Retry-After: 0` 视为 1s（0 会让宿主立即重试，等于自己造 429 风暴）。

### CI / 自检 / 发布门

- `.github/workflows/ci.yml`：**Windows runner + Node 22 / 24 矩阵**，跑 `npm test` 与 `npm run check`，控制台统一 UTF-8（`chcp 65001` + `PYTHONUTF8`/`PYTHONIOENCODING`）。
- `scripts/check.mjs` 改为**动态发现与统计**：不再硬编码条目数（README 曾写 121、实际 127），并新增断言——版本 0.2.0、打包清单只含运行所需文件、README 不含过时「纯 Key 无额度端点」说法、provider 声明 `@ai-sdk/openai`、`tool` 与 `auth.checkin` 钩子存在、`src/usage-key.mjs` 与 checkin 模块存在、CRLF 测试存在、CI 工作流存在。
- `scripts.test` 改为 `node --test tests/*.test.mjs`（glob 发现，新增测试文件自动纳入，不再列文件名）。
- `package.json` `files` 收敛为 `index.mjs` + `src` + `package.json` + `README.md` + `CHANGELOG.md`：测试与 `scripts/`（自检、发布验证）不入包。
- `scripts/verify-release.mjs` 的 tag 可省略，缺省从 `package.json` 推导 `v<version>`，脚本里不硬编码版本号。
### 集成缺陷（装配层，单测绿但真机必坏）

- **签到状态把「今天还没签」误判成 `ineligible`** → 宿主直接放弃领取，自动签到等于没做。改为内部 `pending` 语义：状态接口只能否决（`ineligible` 无权限 / `inactive` 未开启 / `done` 已签），未签一律继续 `POST /api/checkin`。新增集成测试（状态 `pending` → 必须真领到 `claimed`）。
- **tool 钩子调签到模块的签名错位**：`fn({fetchImpl, jwt, ...})` 对 `checkinStatus(fetchImpl, jwt, {signal})` 位置参数，真机上 `fetchImpl` 收成对象、`jwt` 收成 `undefined`。改为位置参数并新增断言（JWT 必须到达请求头、`ctx.abort` 必须到达 fetch）。
- **tool 凭据只走 `input.getAuth` / `client.auth.get`**：宿主契约只保证 `ctx` 有 `abort` / `directory`，缺注入时九个工具全部 `need_sign_in`。新增 `src/credstore.mjs` 三级兜底（注入 → `client.auth.get` → `plugin-auth.json` 只读、多账号按最近保存 / 账号精确匹配、坏 JSON 静默 null、绝不回写）。
- **usage 超时把宿主取消和内部超时混为一谈**：15s 内部超时 `ctrl.abort()` 让 `merged.aborted` 为真，被 `isAbort()` 当成宿主取消抛出，`usage` 不再返回 `{error, windows}`，且 timeout Promise 的 reject 变成未处理拒绝直接杀进程。改为 `timedOut` 标记 + 只 await 一次 race + noop catch，搭车方拿错误但绝不写缓存。
- **SSE 分帧断在 CRLF 的 `\r` 与 `\n` 之间**：末尾 `\r` 被当行尾提交，下一块开头的 `\n` 变成空行边界 → 事件被提前切断、错误帧漏检。未到 EOF 先扣住尾部 `\r`，EOF 再冲刷。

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
