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

export function readState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch { return {} }   // 坏 JSON 当空账本，绝不据此判定「已领」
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

function hashKey(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 12)
}

// 账号键：优先站点 uid，退回 Key/邮箱的哈希。日志与账本只出现哈希，绝不落邮箱/Key/JWT 原文。
export function accountKeyOf(auth) {
  const uid = auth?.metadata?.uid ?? auth?.uid
  if (uid !== undefined && uid !== null && String(uid).trim()) return `uid:${String(uid).trim()}`
  const key = String(auth?.key ?? "").trim()
  if (key) return `key:${hashKey(key)}`
  const email = String(auth?.metadata?.email ?? auth?.accountId ?? "").trim().toLowerCase()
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
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

// 是否该发起本轮（含 status）：同一天已领/已确认无资格 → 否；退避未到 → 否
export function isDue({ entry = {}, periodKey, nowMs = Date.now() }) {
  if (entry?.lastClaimDay && entry.lastClaimDay === periodKey) return false
  if (entry?.ineligibleDay && entry.ineligibleDay === periodKey) return false
  const next = Number(entry?.nextAttemptAt ?? 0)
  if (Number.isFinite(next) && next > nowMs) return false
  return true
}

// 两个别名都作权威闸门：优先同日已领，其次无资格，最后取更晚的退避；旧形状遗留条目不能漏判。
function entryOf(state, identities, periodKey) {
  const entries = identities.map((id) => state[id]).filter((e) => e && typeof e === "object" && !Array.isArray(e))
  const selected = entries.find((e) => e.lastClaimDay === periodKey)
    ?? entries.find((e) => e.ineligibleDay === periodKey)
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
  async function persist(_state, entry, identities) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const lock = acquireLock(directory, "state-rmw", { now, staleMs: 5_000 })
      if (lock.ok) {
        try {
          const fresh = readState(sPath)
          // One atomic state write commits the uid entry and stable credential alias together.
          for (const identity of identities) fresh[identity] = entry
          return writeState(sPath, fresh)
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
    const identities = [...new Set([account, credential])]
    // 先判资格，再在锁内统一判退避/已领并补齐旧版账本镜像；不发额外 status。
    if (!hasSiteSession(auth)) return { skipped: "no_site_session", account }

    const localDay = beijingDay(nowMs)
    let entry

    // 互斥键 = 资源粒度（账号+日），不是 scope：同一账号经两个槽位（omniai 与 omniai#slot）
    // 并发巡检时，scope 锁互不排斥会双发领取 POST。账号锁 + 锁内重读 isDue 才保证同日只领一次。
    // 带等待预算：host hook 与 scheduler 并发时后手等到锁释放再重读，得「已领」结论而非静默跳过。
    const lock = await acquireWait(directory, `account-${account}`, { now, staleMs: lockStaleMs, waitMs: lockWaitMs })
    if (!lock.ok) return { skipped: "locked", account, reason: lock.reason }
    try {
      // 凭据锁（Key 优先的稳定身份）：同账号异记录形状（uid 有/无）accountKeyOf 会分裂，
      // 锁只负责串行：后手还必须读取同一个 credential 账本。顺序固定 account→cred 防死锁。
      const cred = await acquireWait(directory, `cred-${credential}`, { now, staleMs: lockStaleMs, waitMs: lockWaitMs })
      if (!cred.ok) return { skipped: "locked", account, reason: cred.reason }
      try {
      // 拿到锁后重读 uid 与 credential 两个账本；任一形状已完成/退避，都不能再发 status/POST。
      state = readState(sPath)
      entry = entryOf(state, identities, localDay)
      if (!isDue({ entry, periodKey: localDay, nowMs })) {
        const done = entry.lastClaimDay === localDay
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
        entry.lastClaimDay = periodKey
        entry.nextAttemptAt = resetAt ?? nextBeijingMidnight(nowMs)
        entry.lastOutcome = "done"
        // 保留宿主契约读数，后续同日 tick 的 done 结论仍带 streak/until/message。
        Object.assign(entry, hostFields({ ...st, summary: undefined }))
        const ledgerPersisted = appendLedger(lPath, {
          t: new Date(nowMs).toISOString(), account, event: "done", day: periodKey,
          ...(st?.streak !== undefined && st?.streak !== null ? { streak: st.streak } : {}),
        })
        const persisted = await persist(state, entry, identities)
        const degraded = !persisted || !ledgerPersisted
        if (degraded) log(`checkin: persist degraded state=${persisted} ledger=${ledgerPersisted}`)
        return { outcome: "done", account, periodKey, ...hostFields(st), persisted, ledgerPersisted, degraded: degraded || sessionDegraded }
      }
      if (st?.outcome === "ineligible") {
        entry.ineligibleDay = periodKey
        entry.lastOutcome = "ineligible"
        entry.nextAttemptAt = resetAt ?? nextBeijingMidnight(nowMs)
        const persisted = await persist(state, entry, identities)
        if (!persisted) log("checkin: persist degraded state=false")
        return { outcome: "ineligible", account, periodKey, persisted, degraded: !persisted || sessionDegraded }
      }
      if (st?.outcome !== "pending") {
        // inactive / failed / 未知 outcome：一律退避，绝不 POST
        const outcome = st?.outcome === "inactive" ? "inactive" : "failed"
        entry.lastOutcome = st?.outcome === "inactive" ? "inactive" : (st?.outcome ?? "unknown")
        entry.lastAttemptAt = nowMs
        entry.nextAttemptAt = nowMs + retryMs
        const persisted = await persist(state, entry, identities)
        if (!persisted) log("checkin: persist degraded state=false")
        return { outcome, account, periodKey, persisted, degraded: !persisted || sessionDegraded }
      }

      // 只有明确 pending 才领取
      let result = null
      try {
        result = await callWithTimeout((signal) => claim(fetchImpl, jwt, { signal }))
      } catch (error) {
        if (stopSignal?.aborted) return { skipped: "aborted", account }
        result = { outcome: "failed", message: String(error?.code ?? error?.name ?? "claim error") }
      }
      const outcome = String(result?.outcome ?? "failed")
      entry.lastOutcome = outcome
      entry.lastAttemptAt = nowMs
      let ledgerPersisted = null
      if (outcome === "claimed" || outcome === "done") {
        entry.lastClaimDay = String(result?.periodKey || periodKey)
        entry.nextAttemptAt = parseWhen(result?.until) ?? resetAt ?? nextBeijingMidnight(nowMs)
        if (outcome === "claimed") entry.lastCredit = result?.credit ?? null
        Object.assign(entry, hostFields(result))
        ledgerPersisted = appendLedger(lPath, {
          t: new Date(nowMs).toISOString(), account, event: outcome, day: entry.lastClaimDay,
          ...(result?.credit !== undefined && result?.credit !== null ? { credit: result.credit } : {}),
          ...(result?.streak !== undefined && result?.streak !== null ? { streak: result.streak } : {}),
        })
      } else if (outcome === "ineligible") {
        entry.ineligibleDay = periodKey
        entry.nextAttemptAt = resetAt ?? nextBeijingMidnight(nowMs)
      } else {
        // failed / inactive / 其它：退避，不当成已领
        entry.nextAttemptAt = nowMs + retryMs
      }
      const persisted = await persist(state, entry, identities)
      const degraded = !persisted || ledgerPersisted === false
      if (degraded) log(`checkin: persist degraded state=${persisted} ledger=${ledgerPersisted}`)
      return {
        outcome, account, periodKey: entry.lastClaimDay ?? periodKey, persisted, degraded: degraded || sessionDegraded,
        ...hostFields(result),
        ...(ledgerPersisted !== null ? { ledgerPersisted } : {}),
      }
      } finally {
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

export const SCHEDULER_EXPORTS = ["workDir", "statePath", "ledgerPath", "readState", "writeState", "appendLedger", "accountKeyOf", "lockKeyOf", "nextBeijingMidnight", "isDue", "lockPath", "acquireLock", "releaseLock", "createCheckinRunner", "startAutoCheckin", "stopAutoCheckin"]