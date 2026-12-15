# Changelog

## 0.4.3 — 2026-12-16

文档精简：README 参照 magpie-workbuddy 的简洁风格重写，从多张能力/站点/错误映射长表
收敛为「简介 + 安装顺序 + 登录三选一 + 能力一段 + Plugin options + 开发/发布」六段。
保留 `npm run check` 逐项断言的全部事实（Responses-only、`/v1/usage`、`auth.checkin`、
纯 Key `ineligible`、CRLF、MCP 已移除、包内工具仅面板可用、安装→登录→provider on 顺序、
`autoCheckin`、`omniai_redeem_history`、版本号与验证命令），不改任何运行时行为。

## 0.4.2 — 2026-12-15

修两个签到反馈/状态 bug（陷阱 #563 补记）：

1. **出口地区封锁误判 ineligible 把当天永久锁死**：站点 `403 region_unavailable`
   （"Our services are currently unavailable in your region."）是网络出口属性，不是账号权限。
   旧版 `checkinStatus`/`claimCheckin` 把非暂停的 403 一律归 `ineligible`，调度器据此写
   `ineligibleDay` + 退避到次日零点 → `isDue` 当天拒发 → 手动签到 `not_due`/failed，且 never
   重读站点状态、不自愈。新增 `regionBlocked()`（认 `error.code`/`code` 的 region/geo/country
   封锁码与 "unavailable in your region" 文案），命中归 transient `failed`（调度器短退避、不写
   ineligibleDay）。真 403（账号无资格）仍 ineligible、暂停仍 inactive，语义不变。

2. **面板失败「点了没反应」**：`publicWrite` 只读顶层 `result.message`，而失败原因常在
   `result.result.message`（如 not_due/地区封锁）→ 面板只显示通用「未完成」。改为顶层无 message
   时回退读 `result.result.message`，失败有可读原因。

回归：新增 `tests/region-checkin.test.mjs` 7 条（status/claim 地区 403 归 failed、仅凭 message 也识别、
真 403 仍 ineligible/暂停仍 inactive、调度器端到端地区 403 不写 ineligibleDay 且短退避、真 ineligible
仍写 ineligibleDay 对照、面板 publicWrite 回退读嵌套 message）。

## 0.4.1 — 2026-12-15

修**面板/目录走全局代理被站点地区封锁**：sub.omniai.cc 按出口地区返回 `403 region_unavailable`
（"Our services are currently unavailable in your region."，Cloudflare 美区出口实测）。宿主把
provider 的 `proxy=direct` 只用在 `via.run` 包裹的路径（目录/中继/额度），而面板回环服务与同包工具
在进程内直接调 `fetchImpl`，落在 `via` 作用域外 → 仍走全局代理。结果：目录 0 模型（GUI「添加模型/
重新获取模型/测试模型」全灰、`provider test` 静默 exit 0 或 ✗ "can't be sent a test request"）、
面板签到状态被误判 `ineligible`（「该账号无权使用站点签到」，立即签到禁用）、额度 degraded。

修复：工厂中心 `fetchImpl` 包装 honoring `options.proxy`——`"direct"` 给本插件所有 fetch 显式
`proxy:""`（Bun 直连，宿主 hop 见 `proxy in init` 即直连），代理 URL 原样透传，未设置保持原行为。
目录/中继/额度/同包包工具/面板共用同一 `fetchImpl`，一处生效全路径覆盖。装机侧同时给 providers.json
的 omniai 加 `proxy:"direct"`（宿主包裹路径）+ plugins.json options `proxy:"direct"`（进程内路径）。

回归：新增 `tests/proxy-route.test.mjs` 6 条（direct 目录/工具/中继三路均注入空 proxy、未设置不注入
proxy 键、代理 URL 透传、空白串等同未设置；单测清空 *_PROXY 对宿主代理环境免疫 AA1）。

## 0.4.0 — 2026-12-14

精简掉 **MCP 工具**：插件不再返回 `tool` 钩子，magpie 不会为本插件注册 MCP server，任何 agent 都看不到 `omniai_*` 工具（`magpie plugin list` 的 tools 行、Library 的 MCP 条目随之消失）。

保留不变：
- provider、额度卡片、自动签到（`auth.checkin`）、模型目录、流式与错误映射；
- provider 卡片面板（签到与兑换）继续工作：工具实现仍在包内，只由面板与离线测试调用（`_internal.tools`），不再经过 MCP。

回归：插件测试新增「不返回 tool 钩子」断言；原 `plugin.tool` 覆盖全部改为 `plugin._internal.tools`（工具行为本身未改）。`npm test` 537/537、`npm run check` 全绿。

## 0.3.15 — 2026-12-13

修**数据已经读到、文案却一直停在「正在读取签到状态…」**：0.3.13 为提升体感加的这行提示只在错误/超时路径被覆盖，成功路径没人清，于是日历、 基础额度、规则都渲染好了，底下那行还在「读取中」（用户截图实锤）。

修复：loadStatus 成功分支先 $('status').textContent='' 再 enderStatus(r)；新增回归断言（页面必须包含该清空语句）。读取失败/超时仍照旧显示原因。
## 0.3.14 — 2026-12-13

修**面板永久卡在「正在读取签到状态…」**（用户实测：两条到 127.0.0.1:3500 的连接停在 CLOSE_WAIT，页面再没有出口）。

根因：/api/status 等的是共享任务，而该任务的 abort 信号是永不 abort 的 new AbortController().signal，且 await 没有任何 deadline。只要上游或账号锁慢一次，请求就永远不返回，页面停在加载文案；挂起的任务还留在 statusInflight 里，把后续每次读状态一起拖住（页面刷新也没用，除非关掉整个面板）。

修复：
- 服务端：/api/status、/api/history 读取加 10 秒 deadline，超时返回 504 + timeout:true（可诊断、可点「重新读取」）；共享任务自带 40 秒兜底 abort，超时后从 statusInflight 撤掉，下一次请求重新取数，不被死任务毒化。写入（签到/兑换）不加 deadline，语义不变。
- 页面：api() 加 15 秒本地兜底（AbortController），服务端持有 socket 却永不回包时明确报「读取超时：面板服务没有响应，请点「重新载入」后重试」，不再无限转圈。
- 顺带修 CHANGELOG 里 0.3.13 混进的控制字符（伤了 body/ready 的首字母，静态门禁一直在报）。

回归：新增 tests/panel-status-timeout.test.mjs 4 条（永不返回的 status → 504 且 <22s；挂起任务不毒化第二次请求且有界；正常路径不受影响且 <3s；history 同样有界）。修前 4/4 红（客户端 25s 超时），修后 4/4 绿；全量 537/537，scripts/check.mjs 443/443。
## 0.3.13 — 2026-12-13

收起改为**就地折叠**：上一版用 location.assign + 浏览器历史回退收起，实测回退会落到宿主那个一次性的 wails.localhost 面板地址，直接「拒绝连接」。现在不跳转——点「收起」把整页收成 34px 一条（保留「展开」），宿主卡片同步缩回一行；入口壳改回 location.replace。

同时修**卡顿**（用户「这个一次性面板感觉有点卡卡的」）：
- 高度上报原来在数据到达前就发，卡片先缩到 200 再涨回 620，肉眼就是抖一下；现在 ready 之前不上报，合并到同一帧（rAF）且高度相同不重发，去掉 body 撑高 → 宿主改 iframe 高 → 再观测的来回抖动。
- 读状态每次要打 2 轮上游（站点 RTT 实测约 1s），开出页面再点刷新就是 4 次往返；服务端加 20 秒同账号状态缓存 + 单飞，efresh:true（「刷新状态」按钮、签到/兑换成功后）强制回源，写入成功即失效。
- 重试退避 400ms → 250ms，首次读取显示「正在读取签到状态…」而不是白屏。
## 0.3.12 — 2026-12-13

面板可以收起了（用户实测「点了页面就展开了 不能再折叠回去」）：入口壳改用 `location.assign` 保留历史，服务页顶部工具栏新增「收起」——先上报 34px 让宿主卡片缩回一行，再 `history.back()` 回到入口行；从浏览器直接打开（无历史）时给出说明而不是静默无反应。顶部工具栏不再默认隐藏（否则账号读取失败时收起按钮不可达），账号下拉带「加载中…」占位。截图位样式 `.bar #collapse{margin-left:auto}`。

## 0.3.11 — 2026-12-13
入口排版定稿（用户确认两行框架）：兑换码输入框拉成整行宽长方形（34px 高、4px 圆角），「兑换」贴右；「每日签到」「面板」独立第二行、行距 14px，`面板` 降为浅色 ghost。修两个布局 bug：`.entry{padding}` 写在 body 上会压掉 `body{padding}` 导致内容贴卡片边缘（改为 `body.entry`）；`.entry input{width:100%}` 作为栅格项按整行解析，把「兑换」挤出轨道（改 `width:auto` + `minmax(0,1fr)`）。高度上报改为 post + rAF + 250ms 三次，避免宿主 iframe 高度滞后裁切第二行。

## 0.3.10 — 2026-12-13

## 0.3.10 — 2026-12-13

去重排版：兑换码区块原先「区块标题 兑换码」+「字段标签 兑换码」两遍，现只留标题，输入框用 `aria-label` 保留可访问名（`#code.code-field` 100% 宽、上边距 8px）。回归断言：页面必须含 `aria-label="兑换码"` 且不得出现 `<label>兑换码<input`。

## 0.3.9 — 2026-12-13

视觉系统重做（用户授权按我的审美定稿）：统一 zinc 灰阶（文字 #18181b / 次级 #71717a / 边框 #e4e4e7 / 底 #fafafa），与宿主卡片同语言；只保留一枚深色实心主按钮（#27272a，同宿主「保存」），其余描边次要按钮，「面板」降为 ghost 文字按钮；禁用态改为同控件 45% 透明度（不再发灰白像坏掉）；控件统一 30px 高 / 8px 圆角 / 3px 焦点环；排版微调：hero 大数字 26px 负字距、统计卡与日历格圆角边框化、今日格双层描边、规则列表降为 12px 次级色、兑换历史块状化（空时隐藏）、窄屏入口行自动换行。暗色模式整套 token 同步。

## 0.3.8 — 2026-12-13

修 0.3.7 的交互缺口（用户实测「兑换码输进去也不能兑换」）：壳里只有回车提交、没有可见按钮。现在输入框旁有显式「兑换」按钮（空码禁用、有码启用），点击或回车都进兑换视图并预填兑换码；服务页仍须点「确认兑换」才提交。新增测试断言壳必须带该按钮。

术语与站点对齐（用户指出「兑换的是兑换码，不是卡密」）：面板标题/标签/占位符/提示与工具文案全部改用「兑换码」；兑换视图补站点同款提示「兑换码区分大小写」与「关于兑换码」四条规则（一次性、可加余额/并发/试用权限、问题联系客服、余额并发即时更新）。

## 0.3.7 — 2026-12-13

入口改成站点原生的表单形态（按 KeyRuo 卡片的样子）：卡片里一行 `兑换码 [输入框] [每日签到] [面板]`，全部白底描边，不再有实心色块按钮；粘贴卡密后回车即进兑换视图，卡密只经 `?code=` 传递，服务页填入输入框后立刻 `history.replaceState` 从地址栏清除，且仍需点「确认兑换」才提交（不自动兑换、不落 localStorage）。服务页的「立即签到 / 确认兑换」同步去掉实心填充，与宿主控件同形。

## 0.3.6 — 2026-12-13

面板配色改为宿主中性语言（用户反馈「两个按钮太突兀、颜色不搭」）：主按钮由品牌亮蓝 `#0ea5e9` 改为深灰实心 `#55555f`（与宿主「保存」同级），焦点环 `#71717a`、已签到日历格、连续签到徽标一并去饱和（徽标改为描边样式），暗色模式主色 `#dedee3`。功能、闸序、白名单、端口与测试均无变化。

## 0.3.5 — 2026-12-13

新增 OmniAI **provider 卡片面板**（`magpie.panels` provider 槽）：把站点的每日签到与卡密兑换做进插件卡片，与图 2 的 provider 面板同处。

- `ui/panel.html` + `ui/panel.js` 宿主桥接壳：点击「每日签到 / 兑换卡密 / 打开面板」跳转本机回环服务（`localhost`，非 `127.0.0.1` 导航），只带 `?view=` 提示，绝不自动签到或自动兑换。
- `src/panel.mjs` 回环服务：Host/Origin/OPTIONS/自定义 token/content-type/body 上限闸序齐全，账号只见 opaque id（不回显存储槽、邮箱、Key、JWT），写操作同账号串行闸 + 客户端取消传播；页面字段走显式白名单，工具错误保留状态码与语义码。
- 签到视图：今日已领金额、连续天数、本月签到天数/累计金额、当月日历（已领日期与金额、今日高亮）、明日可领与下次重置、领取按钮（今日已领时禁用）、签到规则。
- 兑换视图：卡密输入 + 显式确认、兑换后余额/并发展示、兑换历史；`ambiguous / do_not_retry / needConfirm` 原样透传，结果待核实时禁用重复提交并引导查历史；复用的正是工具层已有的持久 claim 防重（同一卡端到端一次 POST）。
- `index.mjs` 启动面板并与 tool 钩子共用一份 `createTools()`；端口 `uiPort` 默认 3500（3498=openminds、3499=keyruo 已占用），`ui:false` 关闭；同版本同目录的已有服务由 follower 接管，端口被别的进程占用则明确报错，不降级到别的端口。
- 测试 522→532（新增 `tests/panel.test.mjs` 10 项：闸序、白名单脱敏、写语义、歧义透传、历史、错误码、页面、契约闸）；Node v22.24.0 / v24.21.0 各 **532/532** 通过，`check` 门禁通过，`git diff --check` 干净。

## 0.3.4 — 2026-12-13

第四轮全面自检（四路修复代理 + 主代理 pristine 复现 + 独立复审两轮 + 边界复核），约 47 个确证缺陷。冻结树 Node v22.24.0 / v24.21.0 各 **522/522** 测试通过（0 fail / 0 cancelled / 0 skipped，39 个测试文件），check 门禁 **422/422**；首轮新增回归与独立探针已保留修前失败证据；第二轮10项独立逐项旧树验证为6红/1绿/3不适用（BOM旧树已绿，新reader API旧树不存在），R4-4d/e/f 信号传递与字节帽另做隔离回退红绿对照。详细证据见 `docs/audit-v0.3.4.md`。

### 签到调度（P1 为主）
- **D 派发后取消**：已派发后 abort 不再伪装 `skipped:"aborted"` 零落盘；写 `lastOutcome:"ambiguous"` + 退避 + append-only `ambiguous` 账本行，返回 `ambiguous/inProgress/dispatched`，下一 tick `not_due` 不再双 POST。
- **B 状态损坏**：锁内 state 损坏时按账本恢复（今日已领→重建 done；无证据→fail-closed `state_corrupt` + 退避），绝不盲目重领。
- **C 日界权威**：权威闸门按 `localDay`（+08:00），站点月键只作展示；过期月键不再诱发第二 tick 重领；`isDue/entryOf/not_due` 同口径。
- **E 时区归一**：无偏移 datetime 统一按 +08:00 解析，UTC/纽约/新加坡三时区 `nextAttemptAt` 一致。
- **F 身份镜像**：新增 email 镜像与 `cred-email` 锁（account→cred→email 顺序防死锁），uid+key 与 email-only 身份不再各领一次。
- **A/L1 锁竞争**：`skipped:"locked"` 必带契约 `outcome`（账本已领→done 带 credit/streak；否则 failed+inProgress），不再产出宿主改写为 failed 的无 outcome 形状。
- **L2 循环泄漏**：`onBeforeStart`/`autoCheckin:false` 同时停本 scope 与该目录全部前任循环（新增 `stopAutoCheckinForDirectory`）。
- **L3 歧义短路**：宿主 getter 抛 `account_ambiguous`（同步/异步）时零磁盘兜底零 POST，返回明确 failed 文案。
- **L4 文案透传**：failed/inactive/unknown/ineligible 分支透传站点 message（含「维护」），不再吞成空文案。
- hook 出口统一 `normalizeCheckinResult`：非法/缺失 outcome 归一为契约 `failed` + 真实文案，`inProgress/dispatched` 正确升格 ambiguous。

### 会话续期与存储
- **R4-1（HIGH）主索引 rename EPERM 永久丢条目**：锁定分支主文件短重试 3 次仍败→降级发布单条 UUID sidecar；只回收 expired 不删 compact；`runRefresh` 捕获写回返回值，任一失败标 degraded。40 轮×4 写×40 轮换 NO LOSS；跨进程 74 次真实 EPERM 零丢失。
- **R4-2 uid 归一化分裂**：`normalizedUid` 单一来源（trim+空回退），store 与 manager 共用，收养不再 A0/A1 分裂。
- **R4-3 压实抹未来条目**：拆 retainedEntry（含未来）/liveEntry（at<=now），主索引重写保留未来条目，时钟追上后可收养。
- **R4-4 省略 directory 读写不对称**：memoryMode 全内存（锁/索引读/写），绝不创建或读宿主 workdir。
- **F5 jwtUsable**：宿主 expires 缺失/0/非正→回退 JWT payload exp（60s 提前量）；显式正数双向权威；不透明 token 无 exp 证据仍可用。`jwtExpiresMs/jwtUsable` 共用数值守卫（exp:true→null）。
- **L6 陈旧票读取**：usage 读会话与 ensureSession 共用 `slotOf` 别名解析，不再按旧 scope 读到过期票。
- **usage 写回语义**：无宿主 client 时自持 sidecar 已落盘即成功，不再误标 `site_session_degraded`。
- **B1 浏览器导入**：过期 access+可用 refresh 仍 GET 验证；服务端判死时凭同 profile 本地归属证据收留（renewable，不带 key/keyRecord/balance）；expectedUid/Email 必须匹配；绝不消耗 refresh。

### 兑换与工具
- **R4-T5 claim 形状分裂 + 复审-1 邮箱镜像**：claim 按 accountKeyOf+lockKeyOf+emailKeyOf 三重镜像落盘（去重滤 null），uid 有/无、email-only、别名形状共享同一 claim，同卡端到端恰一次 POST（与 scheduler F 修同步）。
- **R4-T3/T4 key_update**：8 种畸形参数手工校验拦截（不再 PUT `/keys/%5Bobject%20Object%5D`）；`needConfirm` 真正生效，`confirm:true` 合法。
- **readEnvelope**：`data:null` 保持 null→degraded，不再伪装空成功（`Object.hasOwn` 判定）。
- **redeem 错误语义**：上游语义码保留、纯数字码归一 `redeem_failed`；message 经 scrubKnown 脱敏（卡密/JWT/token 不外显）。
- **history 超时**：timeout→504 `history_timeout`（非 502）；401 保 `session_expired`。
- **SECRET_FIELD（复审-8）**：精确名单补裸 key/secret_key/token_value/access_key/refreshToken 等凭据变体（计数 tokens/tokens_used/token_balance 仍保留）；key_list 改 `siteGet(raw=true)` 取未脱敏列表算 hasKey 再 compact(rows)，hasKey 不被全局脱敏误剥、明文 key 不外显。

### 转发与错误体
- **R4-01 SSE carry 护栏 error-first**：2MiB 未终止事件先判错误帧（401 终止+cancel 上游），合法长正文完整透传不截断。
- **R4-02/06 状态升格**：403+认证文案不再升格 401（kept）；三位数字业务码（400–599）在认证分支前升格同名状态（429 带 Retry-After）。
- **R4-03 二进制重建**：image/audio/octet-stream 重建剥 content-encoding/length/transfer-encoding。
- **R4-04 null-body**：204/205/304 返回 `new Response(null,meta)`，不再 TypeError。
- **R4-05 请求体解码**：fatal-UTF8 解码非法序列回落原始 Buffer，二进制 body 原样上行。
- **R4-07 空 message 错误对象**：errorEnvelopeOf 不再豁免空 message，401 信封照常归一。
- **R4-08 连接失败脱敏**：503 文案套 redact()，Key 不再明文入错误。
- **R4-09 signal 残留**：new Request 前剥离 init.signal 单独提取，25 完成请求后共享 signal 零残留；预 abort/流中 abort/活体 signal 全保留。
- **E2 额度读体护栏**：裸 res.text()→readErrorBody（5s 空闲+64KB 帽）+ caller signal/30s 总时限竞速；2xx 截断→502、总超时→504（kept）、取消原样上抛、403 不读体。
- **Node22 看门狗**：readErrorBody 空闲计时与 usage 总时限不再 unref——Node22 上挂起 read() 不持事件循环引用，unref 会让护栏永不触发（双运行时矩阵 9 例取消实证）；finally 必清不拖退出。

### 独立复审第二轮与边界复核
- **复审-2 BOM 死分支**：TextDecoder 默认剥 BOM，`charCodeAt(0)===0xFEFF` 永假；改查 buf 前三字节 EF BB BF，命中按原始 Buffer 保真上行。
- **复审-3/4 超帽 SSE 漏检**：改用截断前逐字符记录的帧级字段探测器，按顶层 type/code、response.status 与 event 名裁决；跨 chunk 终止符、LF/CRLF/CR-only 和 EOF 统一收尾。成功帧嵌套 failed 状态与纯文本引用错误 JSON 保真透传；扫描后再次夹紧 carry，单个超大 chunk 也维持留存上界。超帽帧一旦记录到明确错误字段即经 `pending()` 立即裁决并 cancel 仍活跃的上游（不等 EOF/块界，否则流 close 后 cancel 失效）；块界与 EOF 裁决保留兜底。
- **复审-5 readBoundedText 护栏**：加 caller signal + 空闲 5s + 总 30s 三重竞速，任一胜出 cancel 持有的 reader；apiCall、工具 consume 与签到完整传递 signal。超限不等待 cancel Promise；自定义响应同样按 UTF-8 字节计算上限。
- **复审-6 relay 看门狗去 unref**：peek/watchdog/TTFB/bodyTimer 四处按 Node22 教训清扫，finally 必清。
- **复审-7 损坏 state 全账号重建**：新增 `rebuildStateFromLedger` 从账本还原全部今日已领账号；corrupt 分支先原子隔离损坏文件，persist 锁内重读 fresh 再 merge 底表，绝不抹掉他账号并发新写 → 他账号下一轮不重复 POST。
- **复审-6 关联身份空串回退**：`accountKeyOf`/`emailKeyOf` 用 `firstNonEmpty`，`metadata.uid=''`/`metadata.email=''` 回退顶层 uid/accountId，与 normalizedUid 同口径。

## 0.3.3 — 2026-12-13

第三轮全面自检（四路独立审计 + 主代理复现 + 独立复审），覆盖用量取消、续期索引竞争、兑换防重、签到跨通道与响应体生命周期。Node22 / Node24 各 412/412 测试通过（较基线新增87例、9个新增测试文件），契约与编码检查各370项通过；详见 `docs/audit-v0.3.3.md`。

### 用量与并发（AC8 修正）
- 共享用量读取仅携带内部 ctrl.signal：发起方取消不再 abort 共享 work 毒化搭车方；记账与 inflight 清理收进共享 promise，owner/rider 同口径只脱离自己，取消不再抑制成功缓存。

### 会话续期
- `bindingOf` 用 text() 归一 uid（数字/字符串同身份）、email 小写、key 去 Bearer：同账号异记录形状不再分裂出两份续期。
- 收养索引只在全局锁内 RMW；40×25ms 取锁预算耗尽后以 UUID 临时文件 + rename 发布独立 sidecar，读取合并主索引与 sidecar，避免覆盖并发轮换记录。压实提交后只清已纳入快照，TTL 清理每次最多 128 项；修复 sidecar basename 匹配和压实读窗口。清除一处 U+FFFD 注释。

### 兑换
- claim 根改用稳定 plugin `claimDirectory`，不再随每次调用的 ctx.directory 漂移；claim 写 tmp 在异常时清理、落盘失败返回 false。
- `trackedFetch` 仅在 fetchImpl 返回后置 `sent`：同步抛错=未派发释放 claim；200 信封失败=歧义保 claim 且 `do_not_retry:true`；确定 4xx 终局释放；畸形历史行计 degraded 不再混入结果。
- `effectiveStatus`：200 信封业务码 ≥400 升格有效状态，不再判「未知」诱导重提。

### 签到调度（host hook / 工具 / scheduler 统一）
- host 原生 `auth.checkin` hook 改驱 `createCheckinRunner`，与内部 scheduler 共享文件账号锁 / state 退避 / 账本；新增 `cred-${lockKeyOf(auth)}` 稳定凭据锁（Key 优先）消除同账号异形状分裂；账号锁带 2500ms 等待预算，双通道并发领取 POST 恰一次。
- uid 账号条目与 Key 凭据镜像同次原子提交，锁内读取两种别名：即使状态接口仍返回 pending，同 Key 的 uid 有/无记录也只提交一次。顺序已领返回 `{skipped:not_due, outcome:done}`，保留 credit/streak/until/message/summary。
- 调用方取消只脱离调用方并抛 AbortError，共享核心跑到底落盘；晚到成功仍失效用量缓存，预取消零请求。usage 兼容同步 getter。
- `omniai_checkin` 工具通过延迟回调复用 host 巡检核心，工具/hook/scheduler 三通道共用防重与退避；standalone createTools 保留直接协议行为。回归测试隔离 checkinDirectory 并等待取消后的后台落账后再清理，避免共享状态串扰。

### 转发与错误体
- `sniffJson` 改 `body.tee()`：最多 256KiB / 默认 5s 总预算探测完整 JSON 错误信封，增量扫描不随网络分块反复全量解析，成功响应原样完整转发。超预算信封按未知原样透传，可能仍是 HTTP 200；此限制已写 README 和边界测试。
- caller 取消贯穿 peek、HTTP 错误读取与转发正文，EOF/cancel 时清理监听；修复无 signal 错误读取提前锁住 body 的复审回归。
- `successCode` 白名单移除 `"200"`（与站点 envelopeOk 同口径）：`code:200` 失败信封归一为 ≥400 错误 Response。
- `readErrorBody` 超帽用当前块真实字节填满 cap（单块超帽不再清空、跨块不再 NUL 填充）；恰帽多读一次判 EOF。超时 cancel 导致的 `done:true` 仍标记 truncated，不再误认自然 EOF。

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
