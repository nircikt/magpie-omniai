// 每日自动签到调度器
//
// 目标：用户不用打开网站，插件在宿主常驻期间按北京时间每天领一次。
//
// 设计要点：
// - 账本落盘（state + append-only jsonl），跨重启不重复领：同一天同一账号只领一次。
// - 权威时刻用站点 status 的 next_reset_at；拿不到才退回北京时间次日 00:00。
// - 失败/暂停按退避重试（默认 30 分钟）；退避对 status 请求同样生效，绝不把失败当「今天已领」。
// - 只有 status 明确返回 pending 才 POST 领取；未知 outcome 一律按失败退避，不碰领取端点。
// - 登录会话只从 getAuth 读取：不扫描浏览器、不自动换账号；续期只交给注入的 session.ensure。
//   每次到期巡检都先过 ensure（即使 access 暂可用，也让它收养 sidecar 新票），同一轮 status/claim
//   共用它返回的 access。无 ensure 时绝不自己消费 refresh（轮换无法持久化会被吞）。
// - 每次网络调用（含 session.ensure）带独立超时 AbortSignal（默认 45s）；stop() 会 abort 在途请求。
// - 同进程 singleflight：并发 tick 复用同一个在途 Promise。
// - 跨进程互斥：mkdir 占位锁（按 scope），持有者存活/不确定时绝不 POST；确认死亡才原子搬走陈旧锁。
// - globalThis Map 按 scope 单例：重载先停旧实例（含 kickoff），定时器 unref，不靠定时器给进程续命。
// - 任何异常都不许逃出定时器回调；日志只落错误码/哈希账号键，绝不落邮箱、Key、JWT。
import { mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, rmSync, unlinkSync, statSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { homedir } from "node:os"
import { createHash } from "node:crypto"
import { beijingDay, jwtStillValid as jwtTokenValid } from "./checkin.mjs"

const STATE_FILE = "checkin-state.json"
const LEDGER_FILE = "checkin-ledger.jsonl"
const RETRY_MS = 30 * 60 * 1000            // 失败/暂停后的重试间隔（status 也遵守）
const DEFAULT_INTERVAL_MS = 10 * 60 * 1000 // 巡检间隔
const DEFAULT_TIMEOUT_MS = 45 * 1000       // 单次网络调用超时
const DEFAULT_LOCK_STALE_MS = 10 * 60 * 1000 // 锁陈旧阈值（元数据缺失时按 mtime 判定）
const GLOBAL_KEY = "__magpieOmniaiCheckinLoops"      // Map<scope, handle>
const LEGACY_GLOBAL_KEY = "__magpieOmniaiCheckinLoop" // 旧版单例句柄（迁移时一并停掉）

export function workDir(directory) {
  if (typeof directory === "string" && directory.trim()) return directory
  return join(homedir(), ".config", "magpie", "plugin-work", "magpie-omniai")
}

export const statePath = (directory) => join(workDir(directory), STATE_FILE)
export const ledgerPath = (directory) => join(workDir(directory), LEDGER_FILE)

export function readStateInfo(path) {
  let raw
  try { raw = readFileSync(path, "utf8") } catch (error) {
    if (error?.code === "ENOENT") return { state: {}, present: false, corrupt: false }
    if (error?.code === "EISDIR" || error?.code === "ENOTDIR") return { state: {}, present: false, corrupt: false, io: error.code }
    return { state: {}, present: true, corrupt: true }
  }
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { state: parsed, present: true, corrupt: false }
    return { state: {}, present: true, corrupt: true }
  } catch { return { state: {}, present: true, corrupt: true } }
}

export function readState(path) {
  return readStateInfo(path).state
}

export function writeState(path, state) {
  const tmp = `${path}.tmp-${process.pid}`
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8")
    renameSync(tmp, path)
    return true
  } catch {
    try { unlinkSync(tmp) } catch { /* tmp 可能根本没写出来 */ }
    return false
  }
}

export function appendLedger(path, row) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(row)}\n`, "utf8")
    return true
  } catch { return false }
}

// 从 append-only 账本重建「某身份在 day 已领」的最新证据行（claimed/done）。
// 坏行/读失败保守跳过；绝不把损坏账本当空账本授权 POST。day 用 periodCoversDay 兼容遗留月键。
export function recoverLedgerClaim(path, identities, day) {
  let text
  try { text = readFileSync(path, "utf8") } catch { return null }
  const ids = new Set(Array.isArray(identities) ? identities : [identities])
  let best = null
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (!row || typeof row !== "object" || Array.isArray(row)) continue
    if (!ids.has(row.account)) continue
    if (row.event !== "claimed" && row.event !== "done") continue
    if (!periodCoversDay(row.day, day)) continue
    best = row
  }
  return best
}

// 损坏 state 重建底表（复审 R4-7）：从 append-only 账本把「今日已领」的每个账号都还原成
// done 条目，避免只写当前账号而抹掉其他账号 → 其他账号下一轮重复 POST。
// 无账本证据的账号本就没有今日已领记录，重新领取是合法的，不算重复。
export function rebuildStateFromLedger(path, day, nowMs) {
  const base = {}
  let text
  try { text = readFileSync(path, "utf8") } catch { return base }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (!row || typeof row !== "object" || Array.isArray(row)) continue
    if (typeof row.account !== "string" || !row.account) continue
    if (row.event !== "claimed" && row.event !== "done") continue
    if (!periodCoversDay(row.day, day)) continue
    base[row.account] = {
      lastClaimDay: day,
      sitePeriodKey: typeof row.day === "string" && row.day ? row.day : day,
      lastOutcome: "done",
      nextAttemptAt: nextBeijingMidnight(nowMs),
      ...(row.credit !== undefined && row.credit !== null ? { credit: row.credit } : {}),
      ...(row.streak !== undefined && row.streak !== null ? { streak: row.streak } : {}),
    }
  }
  return base
}

function hashKey(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 12)
}

// 首个非空（trim 后）值：metadata.uid='' 必须回退顶层 uid，而不是 ?? 保留空串再掉到 key 哈希，
// 否则同账号 uid 有/无/空形状分裂出不同账号键（复审 R4-6，与 normalizedUid 同口径）。
function firstNonEmpty(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && String(v).trim()) return String(v).trim()
  }
  return ""
}

// 账号键：优先站点 uid，退回 Key/邮箱的哈希。日志与账本只出现哈希，绝不落邮箱/Key/JWT 原文。
export function accountKeyOf(auth) {
  const uid = firstNonEmpty(auth?.metadata?.uid, auth?.uid)
  if (uid) return `uid:${uid}`
  const key = String(auth?.key ?? "").trim()
  if (key) return `key:${hashKey(key)}`
  const email = firstNonEmpty(auth?.metadata?.email, auth?.accountId).toLowerCase()
  if (email) return `email:${hashKey(email)}`
  return "default"
}

// 稳定凭据身份：同 Key 始终映射同一互斥锁，不随记录形状（uid 有/无、数字/字符串）分裂。
// accountKeyOf 保留 uid 账本/跨 Key 互斥；lockKeyOf 同时用于凭据锁和持久账本镜像，防止串行后重复领取。
export function lockKeyOf(auth) {
  const key = String(auth?.key ?? "").trim()
  if (key) return `key:${hashKey(key)}`
  return accountKeyOf(auth)
}

// 邮箱/accountId 哈希镜像：uid+key 记录与 email-only 记录（无 key/uid）形状不同，
// 但同账号必须共享身份与凭据锁别名，否则身份集互不相交 → 无串行 → 双 POST。
export function emailKeyOf(auth) {
  const email = firstNonEmpty(auth?.metadata?.email, auth?.accountId).toLowerCase()
  return email ? `email:${hashKey(email)}` : null
}

// 账号/凭据互斥锁带等待预算：并发通道（host hook 与 scheduler）串行化而非立即跳过，
// 后手等到锁释放后重读账本/状态得「已领」结论（exactly-once）。仅对 held 重试；
// lock_io 等持久错误立即跳过；超预算仍 held → skipped locked（绝不删他人锁）。
async function acquireWait(directory, name, { now, staleMs, waitMs }) {
  const budget = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0
  const deadline = Date.now() + budget
  for (;;) {
    const lock = acquireLock(directory, name, { now, staleMs })
    if (lock.ok) return lock
    if (lock.reason !== "held" || Date.now() >= deadline) return lock
    await new Promise((r) => setTimeout(r, 25))
  }
}

// 北京时间次日 00:00 的毫秒（站点 next_reset_at 缺失时的兜底）
export function nextBeijingMidnight(nowMs = Date.now()) {
  const day = beijingDay(nowMs)
  const [y, m, d] = day.split("-").map(Number)
  return Date.UTC(y, m - 1, d + 1) - 8 * 3600 * 1000
}

function parseWhen(value) {
  if (typeof value !== "string" || !value.trim()) return null
  let s = value.trim()
  // 站点基于北京时间：无偏移的 datetime 一律按 +08:00 解释，避免随宿主 TZ 漂移；
  // 已带偏移（±HH:MM/±HHMM）或 Z 的保持原样；纯日期（无时间部分）不动。
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(s)) {
    s = `${s.replace(" ", "T")}+08:00`
  }
  const ms = Date.parse(s)
  return Number.isFinite(ms) ? ms : null
}

// 站点 period_key 可能是月键（YYYY-MM）等非日粒度；权威闸门按北京日。
// 旧版把站点键写进 lastClaimDay 的遗留月键条目覆盖其下所有日，同样不得重复 POST。
function periodCoversDay(key, day) {
  if (typeof key !== "string" || typeof day !== "string" || !key || !day) return false
  if (key === day) return true
  return /^\d{4}-\d{2}$/.test(key) && day.startsWith(`${key}-`)
}

// 是否该发起本轮（含 status）：同一天已领/已确认无资格 → 否；退避未到 → 否
export function isDue({ entry = {}, periodKey, nowMs = Date.now() }) {
  if (periodCoversDay(entry?.lastClaimDay, periodKey)) return false
  if (periodCoversDay(entry?.ineligibleDay, periodKey)) return false
  const next = Number(entry?.nextAttemptAt ?? 0)
  if (Number.isFinite(next) && next > nowMs) return false
  return true
}

// 两个别名都作权威闸门：优先同日已领，其次无资格，最后取更晚的退避；旧形状遗留条目不能漏判。
function entryOf(state, identities, periodKey) {
  const entries = identities.map((id) => state[id]).filter((e) => e && typeof e === "object" && !Array.isArray(e))
  const selected = entries.find((e) => periodCoversDay(e.lastClaimDay, periodKey))
    ?? entries.find((e) => periodCoversDay(e.ineligibleDay, periodKey))
    ?? entries.sort((a, b) => (Number(b.nextAttemptAt) || 0) - (Number(a.nextAttemptAt) || 0))[0]
  return { ...selected }
}

// 只透传宿主签到契约字段；不复制任意上游/凭据属性，避免把 access/Key 带进日志。
function hostFields(result) {
  return Object.fromEntries(["credit", "streak", "until", "message", "summary"]
    .filter((key) => result?.[key] !== undefined)
    .map((key) => [key, result[key]]))
}

function usableJwt(auth, jwtStillValid) {
  const access = String(auth?.access ?? "").trim()
  if (!access) return ""
  // auth.expires 是宿主续期使用的权威毫秒值；不能只解 JWT payload 而忽略已更新的记录。
  const expires = Number(auth?.expires)
  if (Number.isFinite(expires) && expires > 0 && expires - Date.now() <= 60_000) return ""
  return jwtStillValid(access) ? access : ""
}

const hasSiteSession = (auth) =>
  !!String(auth?.access ?? "").trim() || !!String(auth?.refresh ?? "").trim()
const isAmbiguous = (error) => error?.code === "account_ambiguous" || error?.ambiguous === true

// ===== 跨进程互斥：mkdir 占位锁 =====

function sanitizeScope(scope) {
  return String(scope ?? "default").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "default"
}

export function lockPath(directory, scope) {
  return join(workDir(directory), `checkin-${sanitizeScope(scope)}.lock`)
}

function readLockMeta(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8"))
    return parsed && typeof parsed === "object" ? parsed : null
  } catch { return null }
}

// 返回 true=确认存活，false=确认死亡，null=不确定（保守按存活处理）
function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return null
  try { process.kill(n, 0); return true } catch (error) {
    if (error?.code === "ESRCH") return false
    if (error?.code === "EPERM") return true   // 存在但无权限
    return null
  }
}

function lockAgeMs(dir, nowMs) {
  const meta = readLockMeta(dir)
  const at = Number(meta?.at ?? 0)
  if (Number.isFinite(at) && at > 0) return { meta, age: nowMs - at }
  try { return { meta: null, age: nowMs - statSync(dir).mtimeMs } } catch { return { meta: null, age: 0 } }
}

// 抢锁。失败（被持有/不确定/IO 错误/元数据写失败）一律不发任何请求。
// writeMeta / afterStaleMove 仅为测试注入缝，生产走真实 fs。
export function acquireLock(directory, scope, { now = () => Date.now(), staleMs = DEFAULT_LOCK_STALE_MS, writeMeta, afterStaleMove } = {}) {
  const dir = lockPath(directory, scope)
  const nowMs = now()
  const token = `${process.pid}-${nowMs}-${Math.random().toString(36).slice(2, 10)}`
  try { mkdirSync(workDir(directory), { recursive: true }) } catch (error) {
    return { ok: false, reason: `lock_io:${error?.code ?? "error"}` }
  }
  const ownerMeta = { pid: process.pid, at: nowMs, token, scope: sanitizeScope(scope) }
  const tryMake = () => {
    mkdirSync(dir)   // 原子占位：EEXIST = 有人持有
    try {
      if (writeMeta) writeMeta(dir, ownerMeta)
      else writeFileSync(join(dir, "owner.json"), JSON.stringify(ownerMeta), "utf8")
    } catch (error) {
      // 元数据写失败：不留无主锁（他人无法判死活），立即释放并按失败处理，不请求
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* 留给 mtime 陈旧兜底 */ }
      return { ok: false, reason: `lock_meta:${error?.code ?? "error"}` }
    }
    return { ok: true, dir, token }
  }
  try { return tryMake() } catch (error) {
    if (error?.code !== "EEXIST") return { ok: false, reason: `lock_io:${error?.code ?? "error"}` }
  }
  // 已被占：判断持有者是否确认死亡且锁已陈旧
  const { meta, age } = lockAgeMs(dir, nowMs)
  const alive = meta ? pidAlive(meta.pid) : null
  if (alive === true || alive === null) {
    // 存活或不确定：即使很旧也不抢（保守）；元数据缺失时按 mtime，超过阈值才视为可搬走
    if (meta || age <= staleMs) return { ok: false, reason: "held" }
  }
  if (age <= staleMs && alive !== false) return { ok: false, reason: "held" }
  // 确认死亡且陈旧（或无元数据且 mtime 陈旧）：原子 rename 搬走，避免 compare-then-unlink TOCTOU
  const snapshot = meta ? JSON.stringify({ pid: meta.pid ?? null, at: meta.at ?? null, token: meta.token ?? null }) : null
  const aside = `${dir}.stale-${nowMs}-${process.pid}`
  try {
    renameSync(dir, aside)
  } catch (error) {
    return { ok: false, reason: `lock_stale_move:${error?.code ?? "error"}` }
  }
  if (typeof afterStaleMove === "function") {
    try { afterStaleMove(aside, dir) } catch { /* 测试缝异常不影响判定 */ }
  }
  // 搬后复核：aside 内容必须仍是判死时的快照；不符说明搬走了别人的新锁 → 原样放回/停止，绝不抢占
  const movedMeta = readLockMeta(aside)
  const movedSnap = movedMeta ? JSON.stringify({ pid: movedMeta.pid ?? null, at: movedMeta.at ?? null, token: movedMeta.token ?? null }) : null
  if (movedSnap !== snapshot) {
    try { if (!existsSync(dir)) renameSync(aside, dir) } catch { /* 原位被占则保留 aside，绝不覆盖 */ }
    return { ok: false, reason: "held" }
  }
  try {
    const made = tryMake()
    if (made.ok) { try { rmSync(aside, { recursive: true, force: true }) } catch { /* 死锁残骸留着无害 */ } }
    return made
  } catch (error) {
    return { ok: false, reason: error?.code === "EEXIST" ? "held" : `lock_io:${error?.code ?? "error"}` }
  }
}

export function releaseLock(lock) {
  if (!lock?.ok || !lock.dir) return
  try {
    const meta = readLockMeta(lock.dir)
    // 只删自己的锁：token 不符说明已被他人接管，绝不删
    if (meta && meta.token !== lock.token) return
    rmSync(lock.dir, { recursive: true, force: true })
  } catch { /* 释放失败留给陈旧判定兜底 */ }
}

// ===== 单次巡检 runner =====

// 全部依赖注入，测试可直接 await tick() 而不用真定时器、不联网。
export function createCheckinRunner({
  fetchImpl,
  getAuth,
  status,
  claim,
  session,
  jwtStillValid = jwtTokenValid,
  directory,
  scope = "default",
  log = () => {},
  now = () => Date.now(),
  retryMs = RETRY_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  lockStaleMs = DEFAULT_LOCK_STALE_MS,
  lockWaitMs = 2_500,
  stopSignal,
}) {
  const sPath = statePath(directory)
  const lPath = ledgerPath(directory)
  let inflight = null

  // 每次网络调用一个独立超时窗口；stop 的 abort 同步联动。
  // 超时必须 race 出结论：只 abort 不 race 时，忽略 signal 的传输会让 tick 永挂，
  // inflight 永不释放 → 整个自动签到循环静默死亡（实测复现 HANG_CONFIRMED）。
  async function callWithTimeout(fn) {
    const ctrl = new AbortController()
    const onStop = () => ctrl.abort()
    if (stopSignal) {
      if (stopSignal.aborted) ctrl.abort()
      else stopSignal.addEventListener("abort", onStop, { once: true })
    }
    let timer
    const deadline = new Promise((_, reject) => {
      // In-flight work owns a referenced deadline; only idle loop timers are unref'ed.
      timer = setTimeout(() => {
        ctrl.abort()
        reject(Object.assign(new Error("checkin step timeout"), { name: "AbortError", code: "step_timeout" }))
      }, timeoutMs)
    })
    const work = Promise.resolve().then(() => fn(ctrl.signal))
    work.catch(() => {})   // 超时后迟到的拒绝不得成为未处理拒绝
    try {
      return await Promise.race([work, deadline])
    } finally {
      clearTimeout(timer)
      if (stopSignal) stopSignal.removeEventListener("abort", onStop)
    }
  }

  // 写时重读 + 独立 state 短锁：tick 开头的快照跨网络 await 已陈旧，
  // 整份写回会抹掉其它 scope/进程期间写入的账号条目（丢更新 → 重复巡检/丢退避）。
  async function persist(_state, entry, identities, baseOverride = null) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const lock = acquireLock(directory, "state-rmw", { now, staleMs: 5_000 })
      if (lock.ok) {
        try {
          // 损坏重建底表 baseOverride 携带账本还原的全账号条目；但隔离 rename 与拿锁之间
          // 他账号可能已新写 state，必须锁内重读 fresh 再 merge，绝不无条件替换抹掉并发新写（复审 R4-7）。
          const fresh = readState(sPath)
          const merged = baseOverride ? { ...baseOverride, ...fresh } : fresh
          // One atomic state write commits the uid entry and stable credential alias together.
          for (const identity of identities) merged[identity] = entry
          return writeState(sPath, merged)
        } finally { releaseLock(lock) }
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return false   // 拿不到锁如实 degraded，绝不裸写覆盖他人
  }

  async function tickOnce() {
    const nowMs = now()
    let state = readState(sPath)
    let auth = null
    try {
      auth = await Promise.resolve(typeof getAuth === "function" ? getAuth() : null)
    } catch (error) {
      // 多账号歧义：绝不默认最新、绝不换账号、绝不导入；跳过本轮，不写退避（等根 agent 明确槽位）
      if (error?.code === "account_ambiguous" || error?.ambiguous) {
        return { skipped: "ambiguous" }
      }
      auth = null
    }
    if (!auth || typeof auth !== "object") return { skipped: "no_auth" }

    const account = accountKeyOf(auth)
    const credential = lockKeyOf(auth)
    const emailMirror = emailKeyOf(auth)
    // 邮箱镜像并入身份集：uid+key 与 email-only 两种记录形状据此相交，串行后共享账本防双 POST。
    const identities = [...new Set([account, credential, emailMirror].filter(Boolean))]
    // 先判资格，再在锁内统一判退避/已领并补齐旧版账本镜像；不发额外 status。
    if (!hasSiteSession(auth)) return { skipped: "no_site_session", account }

    const localDay = beijingDay(nowMs)
    let entry

    // 锁超预算/不可用：绝不返回无 outcome 的裸 skipped（宿主契约会改写成 failed 且丢原因）。
    // held → 重读 state+账本：今日已领给 done（带宿主字段）；否则 failed+inProgress+指路查询。
    // 非 held（lock_io 等持久错误）→ failed，但不谎称 inProgress（并非另一通道在领）。
    const lockedOutcome = (reason) => {
      if (reason === "held") {
        const fresh = readStateInfo(sPath).state
        const e = entryOf(fresh, identities, localDay)
        const row = recoverLedgerClaim(lPath, identities, localDay)
        if (periodCoversDay(e.lastClaimDay, localDay) || row) {
          const fields = hostFields(e)
          if (row) {
            if (fields.credit === undefined && row.credit !== undefined && row.credit !== null) fields.credit = row.credit
            if (fields.streak === undefined && row.streak !== undefined && row.streak !== null) fields.streak = row.streak
          }
          return { skipped: "locked", outcome: "done", account, periodKey: localDay, reason, ...fields }
        }
        return { skipped: "locked", outcome: "failed", inProgress: true, account, periodKey: localDay, reason, message: "另一通道正在领取本日签到，结果尚未落账；请稍后重新查询签到状态，勿重复领取" }
      }
      return { skipped: "locked", outcome: "failed", account, periodKey: localDay, reason, message: `签到互斥锁不可用（${reason}），本轮跳过` }
    }

    // 互斥键 = 资源粒度（账号+日），不是 scope：同一账号经两个槽位（omniai 与 omniai#slot）
    // 并发巡检时，scope 锁互不排斥会双发领取 POST。账号锁 + 锁内重读 isDue 才保证同日只领一次。
    // 带等待预算：host hook 与 scheduler 并发时后手等到锁释放再重读，得「已领」结论而非静默跳过。
    const lock = await acquireWait(directory, `account-${account}`, { now, staleMs: lockStaleMs, waitMs: lockWaitMs })
    if (!lock.ok) return lockedOutcome(lock.reason)
    try {
      // 凭据锁（Key 优先的稳定身份）：同账号异记录形状（uid 有/无）accountKeyOf 会分裂，
      // 锁只负责串行：后手还必须读取同一个 credential 账本。顺序固定 account→cred→email 防死锁。
      const cred = await acquireWait(directory, `cred-${credential}`, { now, staleMs: lockStaleMs, waitMs: lockWaitMs })
      if (!cred.ok) return lockedOutcome(cred.reason)
      let emailLock = null
      try {
      // 邮箱镜像凭据锁：email-only 记录（credential=email）与 uid+key 记录据此串行；email 永远最后拿。
      if (emailMirror && emailMirror !== credential) {
        const el = await acquireWait(directory, `cred-${emailMirror}`, { now, staleMs: lockStaleMs, waitMs: lockWaitMs })
        if (!el.ok) return lockedOutcome(el.reason)
        emailLock = el
      }
      // 拿到锁后重读账本；损坏绝不等同空账本（否则授权重复 POST）：账本有今日已领→重建 done，
      // 无证据→fail closed 写退避，绝不 POST/status。
      const info = readStateInfo(sPath)
      state = info.state
      if (info.corrupt) {
        // 复审 R4-7：损坏文件先原子搬走隔离（保留证据），重建底表从账本还原全部今日已领账号，
        // 绝不从空 {} 起步只写当前账号而抹掉其他账号 → 其他账号下一轮重复 POST。
        try { renameSync(sPath, `${sPath}.corrupt-${nowMs}`) } catch { /* 隔离失败不阻断重建 */ }
        const rebuiltBase = rebuildStateFromLedger(lPath, localDay, nowMs)
        const row = recoverLedgerClaim(lPath, identities, localDay)
        if (row) {
          entry = {
            lastClaimDay: localDay,
            sitePeriodKey: typeof row.day === "string" && row.day ? row.day : localDay,
            lastOutcome: "done",
            nextAttemptAt: nextBeijingMidnight(nowMs),
            ...(row.credit !== undefined && row.credit !== null ? { credit: row.credit } : {}),
            ...(row.streak !== undefined && row.streak !== null ? { streak: row.streak } : {}),
          }
          const persisted = await persist(state, entry, identities, rebuiltBase)
          if (!persisted) log("checkin: persist degraded state=false")
          return { skipped: "not_due", outcome: "done", account, periodKey: localDay, persisted, degraded: true, recovered: true, ...hostFields(entry) }
        }
        entry = { lastOutcome: "state_corrupt", lastAttemptAt: nowMs, nextAttemptAt: nowMs + retryMs }
        const persisted = await persist(state, entry, identities, rebuiltBase)
        if (!persisted) log("checkin: persist degraded state=false")
        return { skipped: "state_corrupt", outcome: "failed", account, periodKey: localDay, persisted, degraded: true, message: "本地签到状态文件损坏且账本无今日已领记录，本轮保守跳过；请稍后重试" }
      }
      entry = entryOf(state, identities, localDay)
      if (!isDue({ entry, periodKey: localDay, nowMs })) {
        const done = periodCoversDay(entry.lastClaimDay, localDay)
        // 补齐缺失镜像（旧版只有 uid 条目）：一次原子写，不产生第二个重复周期。
        const persisted = await persist(state, entry, identities)
        return {
          skipped: "not_due",
          ...(done ? { outcome: "done", ...hostFields(entry) } : {}),
          account, periodKey: localDay, persisted,
        }
      }

      // getAuth 只读当前凭据，不在调度锁外续期。纯 Key 没有站点会话，仍直接跳过。
      if (!hasSiteSession(auth)) return { skipped: "no_site_session", account }
      let jwt = usableJwt(auth, jwtStillValid)
      let sessionDegraded = false
      let st = null
      if (typeof session?.ensure === "function") {
        try {
          // scope 是宿主账号存储槽（index 的 checkinScope），不是日志用 uid/hash 账号键。
          // access 暂可用也调用：manager 会判断无需求即原样返回，需要时收养 sidecar 新票。
          const ensured = await callWithTimeout((signal) => session.ensure(auth, { signal, scope }))
          if (stopSignal?.aborted) return { skipped: "aborted", account }
          if (ensured && typeof ensured === "object") {
            auth = ensured
            sessionDegraded = ensured.degraded === true
          }
          jwt = usableJwt(auth, jwtStillValid)
          if (!jwt) {
            // ensure 已尝试续期但票仍不可用（软失败）：与抛错路径同口径写退避，
            // 否则每轮巡检都再消费一次轮换 refresh（无限 churn/风控暴露）。
            entry.lastOutcome = "session_unusable"
            entry.lastAttemptAt = nowMs
            entry.nextAttemptAt = nowMs + retryMs
            const persisted = await persist(state, entry, identities)
            if (!persisted) log("checkin: persist degraded state=false")
            return { skipped: "no_site_session", account, degraded: true, persisted }
          }
        } catch (error) {
          if (stopSignal?.aborted) return { skipped: "aborted", account }
          // ensure 内发现账号歧义与 getAuth 歧义同语义：不选号、不写退避、不 POST。
          if (isAmbiguous(error)) return { skipped: "ambiguous" }
          jwt = "" // ensure 失败后不使用旧票继续 status/claim，避免覆盖失败结论。
          if (error?.name === "AbortError" || error?.code === "ABORT_ERR") {
            st = { outcome: "failed", message: "session timeout" }
          } else {
            st = { outcome: "failed", message: String(error?.code ?? error?.name ?? "session error") }
          }
        }
      } else if (!jwt) {
        // 没有续期协调器：过期 access 也不能自己拿 refresh 换票（轮换结果无人持久化＝可能吞链）。
        // 明确告诉调用方缺的是什么，不写退避、不 POST。
        return { skipped: "no_session_manager", account }
      }

      if (jwt) {
        try {
          st = await callWithTimeout((signal) => status(fetchImpl, jwt, { signal }))
        } catch (error) {
          if (stopSignal?.aborted) return { skipped: "aborted", account }
          if (error?.name === "AbortError" || error?.code === "ABORT_ERR") {
            st = { outcome: "failed", message: "status timeout" }   // 超时按失败退避
          } else {
            st = { outcome: "failed", message: String(error?.code ?? error?.name ?? "status error") }
          }
        }
      }
      const summary = st?.summary ?? {}
      const periodKey = String(summary.periodKey || localDay)
      const resetAt = parseWhen(summary.nextResetAt) ?? parseWhen(st?.until)

      if (st?.outcome === "done") {
        entry.lastClaimDay = localDay
        entry.sitePeriodKey = periodKey
        entry.nextAttemptAt = resetAt ?? nextBeijingMidnight(nowMs)
        entry.lastOutcome = "done"
        // 保留宿主契约读数，后续同日 tick 的 done 结论仍带 streak/until/message。
        Object.assign(entry, hostFields({ ...st, summary: undefined }))
        const ledgerPersisted = appendLedger(lPath, {
          t: new Date(nowMs).toISOString(), account, event: "done", day: localDay,
          ...(periodKey !== localDay ? { sitePeriodKey: periodKey } : {}),
          ...(st?.streak !== undefined && st?.streak !== null ? { streak: st.streak } : {}),
        })
        const persisted = await persist(state, entry, identities)
        const degraded = !persisted || !ledgerPersisted
        if (degraded) log(`checkin: persist degraded state=${persisted} ledger=${ledgerPersisted}`)
        return { outcome: "done", account, periodKey, ...hostFields(st), persisted, ledgerPersisted, degraded: degraded || sessionDegraded }
      }
      if (st?.outcome === "ineligible") {
        entry.ineligibleDay = localDay
        entry.sitePeriodKey = periodKey
        entry.lastOutcome = "ineligible"
        entry.nextAttemptAt = resetAt ?? nextBeijingMidnight(nowMs)
        const persisted = await persist(state, entry, identities)
        if (!persisted) log("checkin: persist degraded state=false")
        return { outcome: "ineligible", account, periodKey, persisted, degraded: !persisted || sessionDegraded, ...hostFields(st) }
      }
      if (st?.outcome !== "pending") {
        // inactive / failed / 未知 outcome：一律退避，绝不 POST；透传厂商 message（L4）。
        const outcome = st?.outcome === "inactive" ? "inactive" : "failed"
        entry.lastOutcome = st?.outcome === "inactive" ? "inactive" : (st?.outcome ?? "unknown")
        entry.lastAttemptAt = nowMs
        entry.nextAttemptAt = nowMs + retryMs
        const persisted = await persist(state, entry, identities)
        if (!persisted) log("checkin: persist degraded state=false")
        return { outcome, account, periodKey, persisted, degraded: !persisted || sessionDegraded, ...hostFields(st) }
      }

      // 只有明确 pending 才领取。跟踪「已派发」：claim POST 一旦发出，取消/失败结果未知，
      // A dispatched claim must not bare-skipped-abort (next tick would re-POST); persist bounded backoff + ledger row like redeem.
      let result = null
      let dispatched = false
      const trackedFetch = (...a) => { const r = fetchImpl(...a); dispatched = true; return r }
      try {
        result = await callWithTimeout((signal) => claim(trackedFetch, jwt, { signal }))
      } catch (error) {
        if (stopSignal?.aborted) {
          if (!dispatched) return { skipped: "aborted", account }   // 派发前取消：确定未发出，可安全跳过
          // 已派发后取消：结果未知。写有界退避 + append-only 账本行，绝不 claimed/done。
          entry.lastOutcome = "ambiguous"
          entry.lastAttemptAt = nowMs
          entry.nextAttemptAt = nowMs + retryMs
          const ambiguousLedger = appendLedger(lPath, { t: new Date(nowMs).toISOString(), account, event: "ambiguous", day: localDay })
          const persisted = await persist(state, entry, identities)
          const degraded = !persisted || !ambiguousLedger
          if (degraded) log(`checkin: persist degraded state=${persisted} ledger=${ambiguousLedger}`)
          return {
            ambiguous: true, inProgress: true, dispatched: true, outcome: "failed", account, periodKey: localDay,
            persisted, ledgerPersisted: ambiguousLedger, degraded: degraded || sessionDegraded,
            message: "领取请求已发出但被取消，结果未知；请稍后查询签到状态收敛，勿重复领取",
          }
        }
        result = { outcome: "failed", message: String(error?.code ?? error?.name ?? "claim error") }
      }
      const outcome = String(result?.outcome ?? "failed")
      entry.lastOutcome = outcome
      entry.lastAttemptAt = nowMs
      let ledgerPersisted = null
      if (outcome === "claimed" || outcome === "done") {
        const siteClaimKey = String(result?.periodKey || periodKey)
        entry.lastClaimDay = localDay
        entry.sitePeriodKey = siteClaimKey
        entry.nextAttemptAt = parseWhen(result?.until) ?? resetAt ?? nextBeijingMidnight(nowMs)
        if (outcome === "claimed") entry.lastCredit = result?.credit ?? null
        Object.assign(entry, hostFields(result))
        ledgerPersisted = appendLedger(lPath, {
          t: new Date(nowMs).toISOString(), account, event: outcome, day: localDay,
          ...(siteClaimKey !== localDay ? { sitePeriodKey: siteClaimKey } : {}),
          ...(result?.credit !== undefined && result?.credit !== null ? { credit: result.credit } : {}),
          ...(result?.streak !== undefined && result?.streak !== null ? { streak: result.streak } : {}),
        })
      } else if (outcome === "ineligible") {
        entry.ineligibleDay = localDay
        entry.sitePeriodKey = periodKey
        entry.nextAttemptAt = resetAt ?? nextBeijingMidnight(nowMs)
      } else {
        // failed / inactive / 其它：退避，不当成已领
        entry.nextAttemptAt = nowMs + retryMs
      }
      const persisted = await persist(state, entry, identities)
      const degraded = !persisted || ledgerPersisted === false
      if (degraded) log(`checkin: persist degraded state=${persisted} ledger=${ledgerPersisted}`)
      return {
        outcome, account, periodKey: entry.sitePeriodKey ?? periodKey, persisted, degraded: degraded || sessionDegraded,
        ...hostFields(result),
        ...(ledgerPersisted !== null ? { ledgerPersisted } : {}),
      }
      } finally {
        if (emailLock) releaseLock(emailLock)
        releaseLock(cred)
      }
    } finally {
      releaseLock(lock)
    }
  }

  // singleflight：在途时并发 tick 复用同一个 Promise
  function tick() {
    if (inflight) return inflight
    inflight = tickOnce()
      .catch((error) => ({ skipped: "error", reason: String(error?.code ?? error?.name ?? "error") }))
      .finally(() => { inflight = null })
    return inflight
  }

  return { tick, statePath: sPath, ledgerPath: lPath }
}

// ===== 进程内单例定时器（按 scope）=====

function loopMap() {
  let map = globalThis[GLOBAL_KEY]
  if (!(map instanceof Map)) {
    map = new Map()
    globalThis[GLOBAL_KEY] = map
  }
  return map
}

export function startAutoCheckin(options = {}) {
  // 宿主重载钩子：先于一切执行，让旧实例（含 kickoff）彻底停下
  if (typeof options.onBeforeStart === "function") {
    try { options.onBeforeStart() } catch { /* 旧实例清理失败不阻塞新实例 */ }
  }
  const scope = String(options.scope ?? "default")
  const map = loopMap()
  const existing = map.get(scope)
  if (existing?.stop) existing.stop()
  // 同一配置目录只允许一只自动签到循环：scope 变更重载（如 omniai → omniai#slot）时，
  // 只停新 scope 会泄漏旧循环，新旧并存同账号 → 双 POST。按目录停掉前任（含 kickoff）。
  const dirKey = workDir(options.directory)
  for (const [s, h] of [...map.entries()]) {
    if (s !== scope && h?.directory === dirKey) {
      try { h.stop() } catch { /* 旧句柄已失效 */ }
    }
  }
  // 旧版单句柄迁移：一并停掉，避免双循环
  const legacy = globalThis[LEGACY_GLOBAL_KEY]
  if (legacy?.stop) {
    try { legacy.stop() } catch { /* 旧句柄已失效 */ }
    delete globalThis[LEGACY_GLOBAL_KEY]
  }

  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_INTERVAL_MS
  const kickoffMs = Number(options.kickoffMs) >= 0 ? Number(options.kickoffMs) : Math.min(5000, intervalMs)
  const log = typeof options.log === "function" ? options.log : () => {}
  const controller = new AbortController()
  const runner = createCheckinRunner({ ...options, scope, stopSignal: controller.signal })

  let stopped = false
  const run = async () => {
    if (stopped) return
    try { await runner.tick() } catch (error) {
      if (error?.name === "AbortError") return
      log(`checkin loop: ${error?.code ?? error?.name ?? "error"}`)   // 只打错误码，不打凭据
    }
  }
  const timer = setInterval(run, intervalMs)
  if (typeof timer?.unref === "function") timer.unref()
  const kickoff = setTimeout(run, kickoffMs)
  if (typeof kickoff?.unref === "function") kickoff.unref()
  const handle = {
    scope,
    directory: dirKey,
    timer,
    kickoff,
    tick: runner.tick,
    stop() {
      stopped = true
      controller.abort()   // 取消在途请求
      try { clearInterval(timer) } catch { /* 已清 */ }
      try { clearTimeout(kickoff) } catch { /* 已清 */ }
      if (map.get(scope) === handle) map.delete(scope)
    },
  }
  map.set(scope, handle)
  return handle
}

// stopAutoCheckin(scope)：停指定实例；不传 scope 停全部
export function stopAutoCheckin(scope) {
  const map = loopMap()
  if (scope === undefined || scope === null) {
    for (const handle of [...map.values()]) {
      try { handle.stop() } catch { /* 已失效 */ }
    }
    return
  }
  const handle = map.get(String(scope))
  if (handle?.stop) handle.stop()
}

// stopAutoCheckinForDirectory(directory)：停掉该配置目录下所有 scope 的循环（含 kickoff）。
// 关闭 autoCheckin / 改 checkinAccount 时只停当前 scope 会泄漏前任 scope 的循环（旧账号仍在跑）。
// 返回实际停掉的循环数，便于宿主/测试核对。
export function stopAutoCheckinForDirectory(directory) {
  const dirKey = workDir(directory)
  const map = loopMap()
  let stopped = 0
  for (const handle of [...map.values()]) {
    if (handle?.directory === dirKey) {
      try { handle.stop(); stopped++ } catch { /* 旧句柄已失效 */ }
    }
  }
  return stopped
}

export const SCHEDULER_EXPORTS = ["workDir", "statePath", "ledgerPath", "readState", "readStateInfo", "writeState", "appendLedger", "recoverLedgerClaim", "rebuildStateFromLedger", "accountKeyOf", "lockKeyOf", "emailKeyOf", "nextBeijingMidnight", "isDue", "lockPath", "acquireLock", "releaseLock", "createCheckinRunner", "startAutoCheckin", "stopAutoCheckin", "stopAutoCheckinForDirectory"]