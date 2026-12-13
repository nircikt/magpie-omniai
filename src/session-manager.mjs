// Access/refresh 续期协调器：同一进程按 refresh-token 摘要 singleflight，进程间按摘要加锁。
// 凭据值仅保存在内存/传给 refreshFn，不进入锁名、日志或错误消息。
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs"
import { join } from "node:path"
import { acquireLock, releaseLock, workDir } from "./scheduler.mjs"
import { jwtUsable } from "./auth.mjs"
import { mergeRefreshedAuth } from "./session.mjs"
import { refreshJwt } from "./omniai-api.mjs"

const GLOBAL_KEY = Symbol.for("magpie-omniai.session-manager.v1")
const shared = globalThis[GLOBAL_KEY] ??= { flights: new Map(), lastGood: new Map() }
const WAIT_MS = 40
const LOCK_WAIT_MS = 45_000
const REFRESH_TIMEOUT_MS = 30_000
const INDEX_TTL_MS = 24 * 3600 * 1000

// 跨进程跨槽位收养索引：一次性 refresh 被任一槽位/进程轮换后，其它持有同枚旧票的
// 槽位在锁内必须能收养新链，而不是再消费已死的旧票（F2）。只存令牌字段，不存 Key/邮箱。
const indexPath = (directory) => join(workDir(directory), "omniai-refresh-index.json")
function readIndex(directory) {
  try {
    const parsed = JSON.parse(readFileSync(indexPath(directory), "utf8"))
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch { return {} }
}
async function writeIndexEntry(directory, digest, auth) {
  if (!directory) return
  let lock = null
  try {
    const dir = workDir(directory)
    mkdirSync(dir, { recursive: true })
    // 索引是全文件 RMW：不同 refresh 摘要持不同外锁，必须再加索引全局短锁，
    // 否则两进程各读旧 idx 各 rename，后写抹掉前者的收养条目。
    // acquireLock 失败也返回对象（{ok:false}），必须判 .ok，truthy 判断会放行无锁 RMW。
    for (let i = 0; i < 20 && !lock; i++) {
      const candidate = acquireLock(dir, "refresh-index", { staleMs: 5_000 })
      if (candidate.ok) lock = candidate
      else await new Promise((r) => setTimeout(r, 25))
    }
    if (!lock) return
    const now = Date.now()
    const idx = readIndex(directory)
    for (const [k, v] of Object.entries(idx)) if (now - (v?.at ?? 0) > INDEX_TTL_MS) delete idx[k]
    idx[digest] = { access: auth.access, refresh: auth.refresh, expires: auth.expires ?? 0, at: now }
    const p = indexPath(directory)
    const tmp = `${p}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(idx))
    renameSync(tmp, p)
  } catch { /* 索引是收养优化，写失败不阻塞续期；lastGood/锁内重读仍兜底 */ }
  finally { if (lock) releaseLock(lock) }
}
function indexAuth(directory, digest) {
  const e = readIndex(directory)[digest]
  return e && typeof e === "object" && e.access ? e : null
}

// 调用方取消只脱离自己：共享 flight 屏蔽调用方 signal 跑到底并落盘（F1/F3）。
function withCallerSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v) },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e) },
    )
  })
}

function refreshDigest(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex")
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  return Object.assign(new Error("session refresh aborted"), { name: "AbortError" })
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal)
}

function sleep(ms, signal) {
  throwIfAborted(signal)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms)
    function done() {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }
    function onAbort() {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      reject(abortError(signal))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function freshEnough(auth) {
  return !!auth?.access && jwtUsable(auth)
}

function withDegraded(auth) {
  const out = { ...auth }
  Object.defineProperty(out, "degraded", { value: true, enumerable: false, configurable: true })
  return out
}

function remember(digest, auth, degraded = false) {
  shared.lastGood.set(digest, { auth: { ...auth }, degraded, at: Date.now() })
}

function bindingOf(auth) {
  return JSON.stringify([auth?.key ?? "", auth?.uid ?? auth?.metadata?.uid ?? "", auth?.accountId ?? "", auth?.metadata?.email ?? ""])
}

// 收养链跟随：index/lastGood 可能只记录某一跳的中间快照（R0→R1 后链又走到 R2）。
// 必须沿 refresh 追到链尖并按 at 取新，否则旧票仍被消费（P1）；内存与磁盘谁新取谁。
function chainTip(dir, digest, binding, directory) {
  const pick = (d) => {
    const mem = shared.lastGood.get(d)
    const disk = indexAuth(dir, d)
    if (mem && disk) return (disk.at ?? 0) > (mem.at ?? 0) ? { auth: disk, at: disk.at } : mem
    return mem ?? (disk ? { auth: disk, at: disk.at } : null)
  }
  let cur = pick(digest)
  const seen = new Set([digest])
  for (let hops = 0; cur && hops < 16; hops++) {
    const r = String(cur.auth?.refresh ?? "").trim()
    if (!r) break
    const nd = refreshDigest(`${directory ?? ""}|${binding}|${r}`)
    if (seen.has(nd)) break
    const next = pick(nd)
    if (!next || (next.at ?? 0) <= (cur.at ?? 0)) break
    seen.add(nd)
    cur = next
  }
  return cur
}

// readAuth(scope) -> 当前槽位最新凭据；persist(scope, merged) -> boolean。
export function createSessionManager({
  fetchImpl = globalThis.fetch,
  readAuth = async () => null,
  persist = async () => false,
  directory,
  refreshFn = refreshJwt,
  lockWaitMs = LOCK_WAIT_MS,
  waitMs = WAIT_MS,
} = {}) {
  async function ensure(auth, { signal, scope = "default" } = {}) {
    throwIfAborted(signal)
    if (freshEnough(auth)) return auth
    const refresh = String(auth?.refresh ?? "").trim()
    if (!refresh) return auth
    const binding = JSON.stringify([auth?.key ?? "", auth?.uid ?? auth?.metadata?.uid ?? "", auth?.accountId ?? "", auth?.metadata?.email ?? ""])
    // 摘要不含 scope（F2）：同一 Key+身份+同枚一次性 refresh 的两个槽位必须共享
    // 单飞/跨进程锁/lastGood，否则各消费一次，第二枚必 invalid_grant 且无法收养活链。
    const digest = refreshDigest(`${directory ?? ""}|${binding}|${refresh}`)

    const lastGood = shared.lastGood.get(digest)
    if (lastGood && freshEnough(lastGood.auth)) {
      const adopted = mergeRefreshedAuth(auth, lastGood.auth)
      return lastGood.degraded ? withDegraded(adopted) : adopted
    }

    const joined = shared.flights.get(digest)
    if (joined) {
      // 搭车方用自己的 signal 竞速：取消只脱离自己，绝不继承发起方的取消（F1）。
      const value = await withCallerSignal(joined, signal)
      const adopted = mergeRefreshedAuth(auth, value)
      return value?.degraded ? withDegraded(adopted) : adopted
    }

    const flight = runRefresh(auth, refresh, digest, { scope, directory })
    flight.catch(() => {})   // 调用方全部脱离后，flight 的拒绝不得成为未处理拒绝
    shared.flights.set(digest, flight)
    try {
      return await withCallerSignal(flight, signal)
    } finally {
      if (shared.flights.get(digest) === flight) shared.flights.delete(digest)
    }
  }

  // flight 本体屏蔽调用方 signal：一次性轮换 POST 一旦发出就必须拿到响应并落盘，
  // 调用方取消/超时只影响它自己的等待（F3，AE10）。内部超时兜底防孤儿。
  // 重协调用内部 re-key 循环（换锁不换 flight）：递归 ensure 会让旧 flight 等新 flight、
  // 新 flight 锁内读回旧槽快照又 join 旧 flight → 死循环（复审实测 HUNG）。
  async function runRefresh(original, refresh, digest, { scope, directory: lockDirectory }) {
    const dir = lockDirectory ?? directory
    const deadline = Date.now() + Math.max(1000, Number(lockWaitMs) || LOCK_WAIT_MS)
    let base = original
    let effectiveRefresh = refresh
    let effectiveDigest = digest
    for (let rekeys = 0; ; rekeys++) {
      if (rekeys > 8) throw Object.assign(new Error("refresh re-key chain too long"), { code: "refresh_lock_timeout" })
      let lock
      for (;;) {
        lock = acquireLock(dir, `refresh-${effectiveDigest}`)
        if (lock.ok) break
        if (Date.now() >= deadline) throw Object.assign(new Error("refresh lock wait timed out"), { code: "refresh_lock_timeout" })
        await sleep(Math.min(waitMs, Math.max(1, deadline - Date.now())))
      }
      try {
        // 锁内重读，若其他进程已轮转并保存新 token，直接复用，绝不再次花旧 refresh。
        let latest = null
        try { latest = await readAuth(scope) } catch (error) {
          if (error?.code === "account_ambiguous") throw error
          throw Object.assign(new Error("could not read current sign-in under refresh lock"), { code: "refresh_read_failed" })
        }
        const current = latest && typeof latest === "object" ? latest : base
        if (freshEnough(current)) return current
        const currentRefresh = String(current?.refresh ?? "").trim()
        if (!currentRefresh) return current
        // 沿收养链追到链尖：命中新鲜票即收养；链尖领先槽位记录则以链尖为基，
        // 锁内旧槽快照不得回退（F2/P1）。
        const tip = chainTip(dir, effectiveDigest, bindingOf(current), dir)
        const adoptable = tip?.auth
        if (adoptable && freshEnough(adoptable)) return mergeRefreshedAuth(current, adoptable)
        const tipRefresh = String(adoptable?.refresh ?? "").trim()
        let nextBase = current
        let nextRefresh = currentRefresh
        if (tipRefresh && tipRefresh !== currentRefresh) {
          nextBase = mergeRefreshedAuth(current, adoptable)
          nextRefresh = tipRefresh
        }
        if (nextRefresh !== effectiveRefresh) {
          // 换锁重协调：finally 释放旧摘要锁，按新摘要重新抢锁（不递归 ensure）。
          base = nextBase
          effectiveRefresh = nextRefresh
          effectiveDigest = refreshDigest(`${directory ?? ""}|${bindingOf(nextBase)}|${nextRefresh}`)
          continue
        }

        const inner = new AbortController()
        const timer = setTimeout(() => inner.abort(new Error("refresh timeout")), REFRESH_TIMEOUT_MS)
        let fresh
        try {
          fresh = await refreshFn(fetchImpl, effectiveRefresh, { signal: inner.signal })
        } finally { clearTimeout(timer) }
        // A successful rotation must be saved even if the caller cancels just afterwards.
        if (!fresh || typeof fresh !== "object" || !fresh.access) {
          throw Object.assign(new Error("refresh response missing access token"), { code: "refresh_shape" })
        }
        const merged = mergeRefreshedAuth(nextBase, fresh)
        const nextDigest = refreshDigest(`${directory ?? ""}|${bindingOf(merged)}|${merged.refresh || effectiveRefresh}`)
        let saved = false
        try { saved = (await persist(scope, merged)) === true } catch { saved = false }
        // 索引落盘必须在外锁释放前完成（await），否则留旧票重消费窗口。
        await writeIndexEntry(dir, effectiveDigest, merged)
        await writeIndexEntry(dir, nextDigest, merged)
        if (!saved) {
          // 记住已轮换凭据，下一次调用旧记录时复用它，不再消费旧 refresh。
          remember(effectiveDigest, merged, true)
          remember(nextDigest, merged, true)
          return withDegraded(merged)
        }
        remember(effectiveDigest, merged)
        remember(nextDigest, merged)
        return merged
      } finally {
        releaseLock(lock)
      }
    }
  }

  async function refresh(auth, opts = {}) {
    const merged = await ensure(auth, opts)
    if (merged === auth || !merged?.access || String(merged.access) === String(auth?.access ?? "")) return undefined
    // auth.refresh hook returns merge fields only; preserve unknown status outside serializable payload.
    return {
      access: merged.access,
      ...(merged.refresh !== undefined ? { refresh: merged.refresh } : {}),
      ...(Number.isFinite(merged.expires) && merged.expires > 0 ? { expires: merged.expires } : {}),
    }
  }

  return { ensure, refresh }
}

// Tests can clear in-memory singleflight/last-good without touching disk or host credentials.
export function resetSessionManager() {
  shared.flights.clear()
  shared.lastGood.clear()
}

export const SESSION_MANAGER_EXPORTS = ["createSessionManager", "resetSessionManager"]
