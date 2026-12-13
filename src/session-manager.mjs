// Access/refresh 续期协调器：同一进程按 refresh-token 摘要 singleflight，进程间按摘要加锁。
// 凭据值仅保存在内存/传给 refreshFn，不进入锁名、日志或错误消息。
import { createHash, randomUUID } from "node:crypto"
import { readFileSync, writeFileSync, mkdirSync, renameSync, readdirSync, unlinkSync, statSync } from "node:fs"
import { join } from "node:path"
import { acquireLock, releaseLock, workDir } from "./scheduler.mjs"
import { jwtUsable } from "./auth.mjs"
import { mergeRefreshedAuth } from "./session.mjs"
import { normalizedUid } from "./session-store.mjs"
import { refreshJwt } from "./omniai-api.mjs"

const GLOBAL_KEY = Symbol.for("magpie-omniai.session-manager.v1")
const shared = globalThis[GLOBAL_KEY] ??= { flights: new Map(), lastGood: new Map() }
const WAIT_MS = 40
const LOCK_WAIT_MS = 45_000
const REFRESH_TIMEOUT_MS = 30_000
const INDEX_TTL_MS = 24 * 3600 * 1000

// 跨进程跨槽位收养索引：一次性 refresh 被任一槽位/进程轮换后，其它持有同枚旧票的
// 槽位在锁内必须能收养新链，而不是再消费已死的旧票（F2）。只存令牌字段，不存 Key/邮箱。
const INDEX_FILE = "omniai-refresh-index.json"
const PENDING_PREFIX = `${INDEX_FILE}.pending-`
const TEMP_PREFIX = `${INDEX_FILE}.tmp-`
const INDEX_CLEANUP_LIMIT = 128
const indexPath = (directory) => join(workDir(directory), INDEX_FILE)
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v)
const validEntry = (v) => isObject(v) && typeof v.access === "string" && !!v.access && Number.isFinite(v.at) && v.at >= 0
// 保留集（供主文件重写）：有效且未超 TTL；未来条目 now-at<0 必保留，只按 TTL/文件年龄回收（R4-3）。
// Retained set (for main rewrite): valid and within TTL; future entries are kept, reclaimed only by TTL/age.
const retainedEntry = (v, now) => validEntry(v) && now - v.at <= INDEX_TTL_MS
// 收养视图：在保留集之上再要求 at<=now —— 不提前收养未来条目。
// Adoption view: retained AND at<=now —— never adopt a future entry early.
const liveEntry = (v, now) => retainedEntry(v, now) && v.at <= now
// 同一毫秒的冲突按内容作稳定仲裁，和目录枚举顺序、主文件/sidecar 位置无关。
const entryOrder = (v) => JSON.stringify([v.refresh ?? "", v.access, v.expires ?? 0])
function mergeInto(target, parsed, now, predicate) {
  if (!isObject(parsed)) return
  for (const [k, v] of Object.entries(parsed)) {
    if (!predicate(v, now)) continue
    const old = target[k]
    if (!old || v.at > old.at || (v.at === old.at && entryOrder(v) > entryOrder(old))) {
      target[k] = { access: v.access, refresh: v.refresh, expires: v.expires ?? 0, at: v.at }
    }
  }
}
// memory 非空＝省略 directory 的实例内存模式：只读写该对象，绝不触碰宿主路径（R4-4）。
// memory non-null = omitted-directory instance-memory mode: touch only this object, never host paths.
function readIndexSnapshot(directory, now = Date.now(), memory = null) {
  const idx = Object.create(null)   // 收养视图（仅活条目）/ adoption view (live only)
  const all = Object.create(null)   // 保留集（含未来，供重写）/ retained set (incl future, for rewrite)
  const compact = []
  const expired = []
  if (memory) {
    mergeInto(idx, memory, now, liveEntry)
    mergeInto(all, memory, now, retainedEntry)
    return { idx, all, compact, expired }
  }
  const dir = workDir(directory)
  let names = []
  try { names = readdirSync(dir).sort() } catch { /* 目录尚未建立 */ }
  for (const name of names) {
    if (!name.startsWith(PENDING_PREFIX) && !name.startsWith(TEMP_PREFIX)) continue
    const path = join(dir, name)
    try {
      if (name.startsWith(PENDING_PREFIX)) {
        const parsed = JSON.parse(readFileSync(path, "utf8"))
        if (isObject(parsed)) {
          mergeInto(idx, parsed, now, liveEntry)
          mergeInto(all, parsed, now, retainedEntry)
          // 未来时间戳不参与收养，亦不提前删：待时钟追上或按文件年龄回收。
          const entries = Object.values(parsed).filter(validEntry)
          if (entries.every((v) => v.at <= now)) {
            compact.push(path)
            if (entries.every((v) => now - v.at > INDEX_TTL_MS)) expired.push(path)
            continue
          }
          if (entries.some((v) => liveEntry(v, now))) continue
        }
      }
    } catch { /* 单文件损坏/并发压实删除不影响其它 sidecar */ }
    // 孤儿临时文件和损坏文件只按 TTL 回收，绝不把正在发布的文件当垃圾。
    try { if (now - statSync(path).mtimeMs > INDEX_TTL_MS) expired.push(path) } catch { /* 已删除 */ }
  }
  // 必须最后读主文件：先读主文件再枚举会撞上「压实 rename→删 sidecar」，漏掉两边。
  // 先枚举/读 sidecar，再读主文件，被删条目必已存在于随后读到的主文件中。
  try {
    const parsed = JSON.parse(readFileSync(indexPath(directory), "utf8"))
    const mainNow = Math.max(now, Date.now())
    mergeInto(idx, parsed, mainNow, liveEntry)
    mergeInto(all, parsed, mainNow, retainedEntry)
  } catch { /* 无索引/损坏 */ }
  return { idx, all, compact, expired }
}
function readIndex(directory, memory = null) { return readIndexSnapshot(directory, Date.now(), memory).idx }
export const readIndexMerged = readIndex
function cleanupIndex(paths) {
  for (const path of [...new Set(paths)].slice(0, INDEX_CLEANUP_LIMIT)) {
    try { unlinkSync(path) } catch { /* 清理失败可在下次写时重试 */ }
  }
}
function atomicIndexWrite(directory, path, value) {
  const tmp = join(workDir(directory), `${TEMP_PREFIX}${process.pid}-${randomUUID()}`)
  try {
    writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 })
    renameSync(tmp, path)
  } finally {
    try { unlinkSync(tmp) } catch { /* rename 已移走或写入失败 */ }
  }
}
async function writeIndexEntry(directory, digest, auth, at, memory = null) {
  // stamp 取接收轮换结果时刻，不让抢锁等待把较旧票伪装成较新票。
  const entry = { [digest]: { access: auth.access, refresh: auth.refresh, expires: auth.expires ?? 0, at } }
  // 省略 directory：实例内存收养索引，与 createSessionStore 同哲学，零宿主写入（R4-4）。
  if (memory) {
    mergeInto(memory, entry, Date.now(), retainedEntry)
    return true
  }
  if (!directory) return false
  let lock = null
  try {
    const dir = workDir(directory)
    mkdirSync(dir, { recursive: true })
    // 只有持有全局索引锁才做全文件 RMW；refresh 摘要外锁互不排斥。
    for (let i = 0; i < 40 && !lock; i++) {
      const candidate = acquireLock(dir, "refresh-index", { staleMs: 5_000 })
      if (candidate.ok) lock = candidate
      else await new Promise((r) => setTimeout(r, 25))
    }
    if (lock) {
      const now = Date.now()
      const snapshot = readIndexSnapshot(directory, now)
      // 重写用保留集（含未来条目），压实不得抹掉快钟写端条目（R4-3）。
      mergeInto(snapshot.all, entry, now, retainedEntry)
      // 主文件原子提交：Windows 读端无 FILE_SHARE_DELETE 会瞬时 EPERM，短重试优先主提交（R4-1）。
      let committed = false
      for (let attempt = 0; attempt < 3 && !committed; attempt++) {
        try {
          atomicIndexWrite(directory, indexPath(directory), snapshot.all)
          committed = true
        } catch {
          if (attempt < 2) await new Promise((r) => setTimeout(r, 20))
        }
      }
      if (committed) {
        // 仅在主文件原子提交成功后，删本次快照已纳入的不可变 sidecar。
        // 快照之后并发发布的新名字不在此集合内，留待下一次压实，绝不扫目录全删。
        cleanupIndex([...snapshot.expired, ...snapshot.compact])
      } else {
        // 主提交持续失败：降级发布单条 sidecar，绝不丢失已轮换的收养条目（R4-1）。
        // 只回收过期垃圾；compact 集合不删——锁外读端依赖「被删条目必已在主文件」的顺序。
        const sidecar = join(dir, `${PENDING_PREFIX}${process.pid}-${randomUUID()}`)
        atomicIndexWrite(directory, sidecar, entry)
        cleanupIndex(snapshot.expired)
      }
    } else {
      // 锁预算耗尽仅发布独立单条文件，完全不碰主索引；UUID 防跨进程/同毫秒撞名。
      const sidecar = join(dir, `${PENDING_PREFIX}${process.pid}-${randomUUID()}`)
      atomicIndexWrite(directory, sidecar, entry)
      // 即使锁长期繁忙也能淘汰过期垃圾；活条目绝不按数量截断。
      cleanupIndex(readIndexSnapshot(directory).expired)
    }
    return true
  } catch { return false /* 写失败不阻塞续期；lastGood/锁内重读仍兜底，调用方据此 surfaced degraded */ }
  finally { if (lock) releaseLock(lock) }
}
function indexAuth(directory, digest, memory = null) {
  const e = readIndex(directory, memory)[digest]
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

// binding 归一化必须与 session-store.text() 同口径：number/string uid 同一身份、email 小写、
// key 去 Bearer。否则同枚一次性 refresh 仅因 uid 形态（42 vs "42"）算出不同 digest → 双消费（A1）。
function bindingOf(auth) {
  const text = (v) => typeof v === "string" || typeof v === "number" ? String(v).trim() : ""
  const key = text(auth?.key).replace(/^Bearer\s+/i, "").trim()
  const uid = normalizedUid(auth)   // 与 session-store 共用同一口径：trim + 空回退 metadata.uid（R4-2）
  const account = text(auth?.accountId)
  const email = text(auth?.metadata?.email).toLowerCase()
  return JSON.stringify([key, uid, account, email])
}

// 收养链跟随：index/lastGood 可能只记录某一跳的中间快照（R0→R1 后链又走到 R2）。
// 必须沿 refresh 追到链尖并按 at 取新，否则旧票仍被消费（P1）；内存与磁盘谁新取谁。
function chainTip(dir, digest, binding, directory, memory = null) {
  const pick = (d) => {
    const mem = shared.lastGood.get(d)
    const disk = indexAuth(dir, d, memory)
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
  // 省略 directory＝实例内存模式（与 createSessionStore 同哲学）：锁/索引读/索引写都走 memIndex，
  // 绝不落在宿主默认 workdir，读写对称（R4-4）。显式 directory 仍走磁盘 + 跨进程锁。
  // Omitted directory = instance-memory mode: locks/index reads/writes all use memIndex, never the
  // host default workdir (symmetric, R4-4). An explicit directory still uses disk + cross-process locks.
  const memoryMode = !(typeof directory === "string" && directory.trim())
  const memIndex = memoryMode ? Object.create(null) : null
  async function ensure(auth, { signal, scope = "default" } = {}) {
    throwIfAborted(signal)
    if (freshEnough(auth)) return auth
    const refresh = String(auth?.refresh ?? "").trim()
    if (!refresh) return auth
    const binding = bindingOf(auth)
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
      if (memoryMode) {
        // 实例内存无跨进程竞争；全局 flights 已对同摘要单飞，无需磁盘锁（R4-4）。
        lock = { ok: true }
      } else {
        for (;;) {
          lock = acquireLock(dir, `refresh-${effectiveDigest}`)
          if (lock.ok) break
          if (Date.now() >= deadline) throw Object.assign(new Error("refresh lock wait timed out"), { code: "refresh_lock_timeout" })
          await sleep(Math.min(waitMs, Math.max(1, deadline - Date.now())))
        }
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
        const tip = chainTip(dir, effectiveDigest, bindingOf(current), dir, memIndex)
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
        const rotatedAt = Date.now()
        const merged = mergeRefreshedAuth(nextBase, fresh)
        const nextDigest = refreshDigest(`${directory ?? ""}|${bindingOf(merged)}|${merged.refresh || effectiveRefresh}`)
        let saved = false
        try { saved = (await persist(scope, merged)) === true } catch { saved = false }
        // 索引落盘必须在外锁释放前完成（await），否则留旧票重消费窗口。
        const wroteEffective = await writeIndexEntry(dir, effectiveDigest, merged, rotatedAt, memIndex)
        const wroteNext = await writeIndexEntry(dir, nextDigest, merged, rotatedAt, memIndex)
        // 索引写失败（含降级 sidecar 也失败）必须 surfaced degraded，与 persist 失败同口径（R4-1）。
        const indexOk = wroteEffective !== false && wroteNext !== false
        if (!saved || !indexOk) {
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

export const SESSION_MANAGER_EXPORTS = ["createSessionManager", "resetSessionManager", "readIndexMerged"]
