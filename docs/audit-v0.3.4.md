# magpie-omniai 第四轮全面自检（v0.3.3 → v0.3.4）

基线：`76c492e` = v0.3.3（tag / remote / CI / 装机 spec 四对齐）。
方法：5 个独立对抗审计代理（relay / session / checkin / tools / auth）+ lead 自查，
每条缺陷都必须有「对真实源码的失败断言」才算确证；随后按文件所有权分派 4 个修复代理并行修复，
lead 负责 index.mjs / tools.mjs / omniai-api.mjs / redeem-claims.mjs 与集成。

红证据统一在** pristine v0.3.3 副本**上取得（`git archive HEAD` 解出到
`%TEMP%\omniai-lead-evidence-r4\pristine-v033`），避免「边改边测」把修复后的行为当成基线。

---

## 一、缺陷清单（确证，按严重度）

### P1 / HIGH

| id | 位置 | 症状 | 影响 |
|---|---|---|---|
| L7 / L8 ≡ R4-T11 ≡ F5 | `src/auth.mjs` `jwtUsable` | 记录无 `expires` 或 `expires:0` 时，过期 JWT 被判「永远可用」 | 会话永不续期：额度常驻 degraded、`auth.refresh` 返回 undefined、签到写 `session_unusable` 退避 → **每日奖励静默丢失** |
| R4-1 | `src/session-manager.mjs` 锁内分支 | Windows 上主索引 `renameSync` 遇并发读者抛 EPERM，锁内分支吞错返回 false 且**无 sidecar 兜底** | 该次轮换的收养条目永久丢失 → 持旧一次性 refresh 的进程重消费死票 `invalid_grant` |
| D | `src/scheduler.mjs` claim catch | 已派发 claim 被 stop/reload 中断 → 裸 `return {skipped:"aborted"}`，不落 `lastClaimDay`／不落退避 | 下一轮同日**再 POST**（双领） |
| B | `src/scheduler.mjs` `readState` | state 文件损坏 → `{}` → 去重全失，账本已记今日已领却从不参与判定 | 同日**再 POST**（双领） |
| R4-T1 | `src/tools.mjs` `envelopeOk` | 真实 `/v1/usage` 是裸对象（无 `code/success`），被判失败 | `omniai_usage` 对真实钱包**永远抛错**，而额度卡片能读 |

### P2 / MED

| id | 位置 | 症状 |
|---|---|---|
| L1 ≡ A | `src/scheduler.mjs` + `index.mjs` | 锁等待预算 2.5s ≪ 单步 45s：后手并发通道返回 `{skipped:"locked"}`，**无 outcome** → 宿主一律改写成 `failed` |
| L2 | `index.mjs` autoCheckin=false 分支 | 只停当前 scope；用户改过 `checkinAccount` 后旧槽位循环仍在跑（实测 `alive_after_disable=["omniai#slotA"]`） |
| L3 ≡ W3 | `index.mjs` checkin hook | `Promise.resolve(getAuth())` 中 `getAuth()` 先求值，同步抛逃出 `.catch` → 整个 hook 裸 reject；多账号歧义也裸抛 `account_ambiguous` |
| L4 | `src/scheduler.mjs` status 分支 | 厂商失败 `message` 被丢弃（"签到活动维护中，预计 2 小时后恢复" → 只剩 `{outcome:"inactive"}`） |
| L5 | `src/tools.mjs` `omniai_checkin` | 锁被占时返回 `{ok:false,result:{skipped:"locked"}}`，无 `ambiguous`／无 message → 模型以为今天没领到 |
| L6 | `index.mjs` usage | 用根 scope 读 sidecar，而轮换票写在解析后的槽位 → 永远拿旧票（实测 `tokens_used=["old"]` + `degraded:true`） |
| C | `src/scheduler.mjs` 去重闸门 | 闸门拿站点 `period_key`（可能是月键 `2026-12`）与 `beijingDay` 比 → 永不命中，同日再 POST |
| R4-2 | `session-store.mjs` ↔ `session-manager.mjs` | uid 归一化 `??` 与 `\|\|` 分裂：空串/空白 uid 不回退 metadata.uid → 两个 binding → 收养丢失 |
| R4-3 | `src/session-manager.mjs` 压实 | 主索引 future-`at` 条目被压实丢弃（sidecar 却保留）→ 时钟追上后收养 miss |
| R4-T3 | `src/tools.mjs` `key_update` | 缺手工校验：8 种畸形参数直达真实 PUT（`/keys/%5Bobject%20Object%5D`） |
| R4-T4 | `src/tools.mjs` `key_update` | 声明 `needConfirm` 却无确认闸，`confirm:true` 反被当未知参数拒绝 |
| R4-T5 | `src/tools.mjs` 兑换 claim | claim 只按 `accountKeyOf` 落一份 → uid 有/无两种形状各拿一份 → 同码**双 POST** |
| R4-01 | `src/relay.mjs` carry 护栏 | 静默截尾 64KiB 而非按错误退出：>1MiB 的 `event: error` 帧被吞成 200 正文 |
| R4-02 | `src/errors.mjs` | 403 + `API_KEY_EXPIRED` 落进 AUTH_FAIL → 401 整账号 expired（违背 README「403 kept」） |
| R4-03 | `src/relay.mjs` 二进制分支 | 重包保留 `content-encoding/content-length`（undici 已解压）→ 宿主二次解压/截断 |
| R4-06 | `src/errors.mjs` | 200 信封**数字**业务码 `{code:429\|401}` 不升格 → 502，丢 Retry-After/expired（字符串码却升格） |
| B1 | `src/browser-session.mjs` | 过期 access 但带有效 refresh 的候选被整体跳过（`tried:0`）→ 可续期会话不导入，逼用户手动重登 |

### P3 / LOW

| id | 位置 | 症状 |
|---|---|---|
| R4-T2 | `tools.mjs` / `omniai-api.mjs` | 对象型 message 经 `String()` → `"[object Object]"`，真因全丢 |
| R4-T6 | `src/tools.mjs` 读工具 | `data:null`／形状漂移伪装空成功（`ok:true count:0`） |
| R4-T7 | `src/tools.mjs` history | `total:"21"` 被 `Number.isSafeInteger` 整条丢弃 |
| R4-T8 | `src/tools.mjs` `compact` | 前缀正则过度脱敏：`tokens` / `tokens_used` / `token_balance` 被剥掉 |
| R4-T9 | `src/tools.mjs` history | `page:null` / `page_size:""` → invalid_args 而非回落默认 |
| R4-T10 | `src/tools.mjs` models | 无 catalog 时裸 TypeError |
| R4-T12 | `src/tools.mjs` | 无上限 `res.text()`：8MiB 正文整块缓冲 |
| R4-T13 / T14 | `src/tools.mjs` | 兑换/记录把 401 改写成泛化码，丢 code+message；超时映射 502 而非 504 |
| E | `src/scheduler.mjs` `parseWhen` | 无偏移 `next_reset_at` 按宿主本地 TZ 解析 → 三个 TZ 三个 `nextAttemptAt` |
| F | `src/scheduler.mjs` 身份镜像 | `uid+key` 与 `email-only` 形状身份集不相交 → 不串行 → 双 POST（边界形状） |
| R4-4 | `src/session-manager.mjs` | 省略目录时锁/读落宿主默认路径、写被拒（读写不对称，生产 wiring 不可达） |
| E2 | `src/usage-key.mjs` | 裸 `res.text()` 无上限无 idle 界：无 caller signal 时 200-then-hang 永挂 |
| R4-04 | `src/relay.mjs` | 上游 204 + JSON ct：`new Response("",{status:204})` 抛裸 TypeError |
| R4-05 | `src/relay.mjs` | 非 UTF-8 请求体经 utf8 往返被腐蚀（`ff fe` → `ef bf bd`） |
| R4-07 | `src/relay.mjs` | `if (msg)` 豁免：`{error:{code:"INVALID_API_KEY",message:""}}` 当成功透传 |
| R4-08 | `src/relay.mjs` | 连接失败 503 文案未过 redact → Key 可能进 GUI |
| R4-09 | `src/relay.mjs` | `new Request(input,init)` 把调用方 signal 交给 undici → 每请求钉死一个 abort 监听，共享长寿命 signal 线性累积 |
| AF2 | `src/auth.mjs` `jwtExpiresMs` | `Number(exp)` 让 `exp:true` 变成 1000ms |

---

## 二、红证据（pristine v0.3.3，第一手）

### 新增回归（lead 编写，修复前全红）

```
node --test --test-timeout=30000 tests/audit5-tools.test.mjs
  → tests 11 / pass 0 / fail 11 / cancelled 0
node --test --test-timeout=30000 tests/audit5-hook.test.mjs tests/audit5-usage-slot.test.mjs tests/audit5-expiry.test.mjs
  → tests 9 / pass 0 / fail 9 / cancelled 0
```

### 签到调度（审计代理 repro，lead 在 pristine 上复跑）

```
repro-d.mjs  D3 FAIL  posts=2（期望 1）；abort 后 entry={}
repro-b.mjs  B4 FAIL  posts=2；账本含 {"event":"claimed","day":"2026-12-13"} 而 readState->{}
repro-c.mjs  C1 FAIL  stored lastClaimDay=2026-12 localDay=2026-12-13 posts=2
             C2 PASS  对照 period_key=localDay → posts=1 skipped=not_due
repro-e.mjs  E1 FAIL  distinct nextAttemptAt across TZ = 3（UTC / Asia-Singapore / America-New_York）
repro-f.mjs  F1 FAIL  posts=2 disjoint=true
repro-w3b.mjs FAIL    hostThrew=account_ambiguous hostOut=null（scheduler 侧 PASS skipped=ambiguous）
```

### 会话存储（审计代理 repro，lead 在 pristine 上复跑）

```
unit.mjs  SUMMARY 19/23 pass
  T1a FAIL  uid:'' 漂移后收养 → expected A1, actual A0
  T1b FAIL  uid 缺失漂移 → expected A1, actual A0
  T1c FAIL  空白 uid 漂移 → expected A1, actual A0
  T2  FAIL  main-has-future=false sidecar-file-kept=true
```

R4-1 的丢失证据形状（`stress-caught.json`，lead 直接读取原件）：
`imm` 与 `finalMissing` 同集合、`detail.inMain=false inSidecar=false` 而 ledger 有发布记录、
`pendingCount=0`、`mutErrors=[{fn:"renameSync",code:"EPERM",dest:"...\\omniai-refresh-index.json"}]`
→ 永久丢失，非瞬态读序窗口。

---

## 三、修复与验收

### 首轮旧树对照（逐组记录失败与原已通过的边界）

| 面 | 新回归 | pristine 红 | 修复后绿 |
|---|---|---|---|
| 工具/兑换 | tests/audit5-tools.test.mjs（11） | 11/11 fail | 11/11 pass |
| hook/usage 槽/续期 | audit5-hook + audit5-usage-slot + audit5-expiry（9） | 9/9 fail | 9/9 pass |
| 签到调度 | tests/audit5-scheduler.test.mjs（13） | 11 fail / 2 边界绿锁 | 13/13 pass |
| 会话存储 | tests/audit5-session.test.mjs（6）+ unit/stress/crossproc | D0=undefined、degraded=undefined；stress 5/320 丢条目 | 6/6；stress 40×4×40 NO LOSS；crossproc 3/3（74 次真实 EPERM 零丢失） |
| 转发/错误体 | tests/audit5-relay.test.mjs（20）+ t01–t16 repro | 12 fail / 8 pass；9 repro 全 FAIL | 20/20；16 套 repro 0 FAIL |
| 认证/导入/额度读体 | tests/audit5-auth.test.mjs（28） | UA13–16/BS2/E2E-1 断言 bug 成立 | 28/28；repro 断言全翻转 |

### 集成期 lead 追加修复（复审/矩阵发现）

- `index.mjs` persistRefresh：无宿主 client 时自持 sidecar 已落盘即成功，不再误标 `site_session_degraded`（audit5-expiry test2 探针：无 client degraded:true → 修后 false，refreshes:1 不变）。
- `errors.mjs`/`usage-key.mjs` 看门狗去 unref：Node22 上挂起 reader.read() 不持事件循环引用，unref 后循环先退、护栏永不触发（Node22 矩阵 9 例 cancelledByParent 实证）；finally 必清。
- 测试断言漂移（非放水，语义对照见 CHANGELOG）：audit3-review claim 1→3（三重镜像设计）、review-index pending 1→3（R4-1 兜底 sidecar）+ 轮换收养键在合并索引断言。
- 编码：docs/audit-v0.3.4.md、src/tools.mjs、CHANGELOG.md 各修 U+FFFD 丢字；全仓扫描 CLEAN。

### 独立复审第二轮（review-r4-final 子代理，8 项发现与集成修复）

复审在 lead 集成修复后再扫，记录下列 8 项。BOM 是第四轮 fatal-UTF8 解码引入的集成回归，v0.3.3 原已保真；新增 reader API 的护栏按当前接口验证，区分旧树不适用项：

| id | 位置 | 症状 | 修复 |
|---|---|---|---|
| 复审-1 (P1) | `tools.mjs` redeem claim | 双镜像缺 `emailKeyOf`：uid+key+email 形状 vs email-only 形状同卡双 POST（探针 posts=2） | claim 身份升三重镜像 `[accountKeyOf, lockKeyOf, emailKeyOf]` 去重滤 null，与 scheduler F 修同步 |
| 复审-2 (P2) | `relay.mjs` 请求体 BOM | `TextDecoder` 默认剥 BOM，`charCodeAt(0)===0xFEFF` 永假（死分支）→ EF BB BF 41 上游收 41 | 改查 `buf` 前三字节 EF BB BF，命中按原始 Buffer 保真 |
| 复审-3 (P2) | `relay.mjs` 超帽 SSE | 数字码 401 / 帧尾 `type:error`（无 event 无 code）漏检吞成 200 | 截断前增量记录顶层字段，数字码交 asApiError 升格 |
| 复审-4 (P2) | `relay.mjs` 超帽帧边界 | 双窗补扫仍漏掉窗口外标记、EOF、CR-only/CRLF，并误伤纯文本与嵌套 failed | 替换双窗正则为帧级探测器；按 JSON 层级与 SSE 块界判断，扫描后夹紧 carry |
| 复审-5 (P2) | `omniai-api.mjs` readBoundedText | 无 idle/total/signal，挂体仅靠外层 race，reader 永不 cancel | 加 caller signal + 空闲 5s + 总 30s 三重护栏，任一胜出 cancel reader；apiCall 传 merged signal |
| 复审-6 (P3) | `relay.mjs` 四处 unref 定时器 | Node22 教训未清扫（errors.mjs 已修，relay 残留） | peek/watchdog/TTFB/bodyTimer 去 unref，finally 必清 |
| 复审-7 (P3) | `scheduler.mjs` persist baseOverride | 隔离 rename 与 state-rmw 锁之间他账号新写被无条件替换覆盖 | 锁内重读 fresh 再 `{...baseOverride, ...fresh}` merge |
| 复审-8 (P3) | `tools.mjs` compact 裸 key | summary 透传 `"key":"K1"`（旧版同漏，非回归） | SECRET_FIELD 补裸 key/secret_key/token_value/access_key 等变体；key_list 改 `siteGet(raw=true)` 取未脱敏列表算 hasKey 再 compact(rows)，hasKey 不被误剥 |

身份空串回退（复审-6 关联）：`accountKeyOf`/`emailKeyOf` 用 `firstNonEmpty` 使 `metadata.uid=''`/`metadata.email=''` 回退顶层 `uid`/`accountId`，与 `normalizedUid` 同口径。
损坏 state 全账号重建（复审-7 关联）：新增 `rebuildStateFromLedger` 从账本还原全部今日已领账号，corrupt 分支先原子隔离损坏文件再以账本底表 merge，绝不抹掉他账号 → 他账号下一轮不重复 POST。

独立代理逐项运行同一测试（仅将旧树缺失导出 namespace 化并标记 skip）：10 项当前树 10/10 通过；pristine v0.3.3 为 6 fail / 1 pass / 3 skip / 0 cancelled。失败项：R4-1 同卡 posts=2、R4-3a 数字401吞成正文、R4-3b 2097187字节错误帧透传、R4-6 空uid落成key哈希、R4-7 claimed而非done、R4-8 tokens被剥。R4-2 BOM 两树均绿；R4-4a/b/c 的 readBoundedText 在旧树不存在，记为不适用。证据：%TEMP%\omniai-lead-evidence-r4\review-red-evidence\RESULTS.json 与 logs 下逐项 TAP。audit3-review claim 份数 2→3（三重镜像设计）。

随后追加 R4-4d/e：即使注入 fetch 忽略 signal，工具与签到调用方取消仍传到 readBoundedText 取消持有的 reader；签到 readJson 对 AbortError 原样抛出。R4-4f 将无 reader 的自定义响应体积单位统一为 UTF-8 字节（8 个中文字符为24字节，limit20报 response_too_large，limit24成功）。超限收尾 R4-4c 证明 cancel 返回永挂 Promise 时仍立即抛 response_too_large。新增测试 watchdog 在 finally 清计时器，避免成功用例等待20秒。

R4-4d/e/f 独立隔离对照：同一测试快照，仅回退7处信号传递/字节计量改动。d 修前 cancelled:false、修后 true（两侧调用均抛 AbortError，证明只断言 rejects 会漏掉泄漏）；e 修前400ms时 cancelled:false/settled:false、测试2s超时，修后 cancelled:true/settled:true；f 修前 Missing expected rejection，修后 limit20报错、limit24成功。证据：review-red-evidence/RESULTS-def.json 及 abort-probe-final-* 日志。

### 全量矩阵（冻结树，显式文件列表）

```
node --test --test-timeout=30000 tests/*.test.mjs（39 文件）
Node v24.21.0：tests 522 / pass 522 / fail 0 / cancelled 0 / skipped 0
Node v22.24.0：tests 522 / pass 522 / fail 0 / cancelled 0 / skipped 0
node scripts/check.mjs：全部 422 项通过（39 个测试文件，动态统计）
```

证据：%TEMP%\omniai-lead-evidence-r4\matrix-final2-node24.txt、matrix-final2-node22.txt；
各修复代理证据目录 omniai-fix-{sched,relay,session,auth}（red/green 全量输出）。

冻结前最后一项集成回归（lead 收口）：帧级探测器重写后，超帽错误帧只在 EOF/块界裁决，
此时上游 pull 流已 close，`reader.cancel()` 不再触发上游 onCancel → R4-3a/R4-01b 的
`cancelled:true` 断言红（401 映射本身正确）。修复：`watcher.pending()` 在每次 feed 后
即查「已截断且已记录到明确错误字段」，命中立即 `fail(asApiError(...))`，cancel 落在上游
仍活跃时；块界/EOF 裁决保留兜底。同轮补完子代理半成品的 `endLine(state)`/`feed`/`finish`
单裁决对象重构（消除 `endBlock is not defined`）。focused 80/80、全量 522/522 双运行时绿。

### 发布与装机验收

发布目标为 GitHub v0.3.4，固定真实 pushed SHA 装机；验收包括双运行时 CI、非草稿 Release、provider test、真实 Responses 聊天与只读工具冒烟，以及 verify-release 七项门禁。发布后生成的 SHA、运行输出和配置备份记录在工作区 KNOWN_ISSUES BUG #535，避免为补记验收结果反复变动发布 commit。