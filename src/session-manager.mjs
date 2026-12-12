// Access/refresh 续期协调器：同一进程按 refresh-token 摘要 singleflight，进程间按摘要加锁。
// 凭据值仅保存在内存/传给 refreshFn，不进入锁名、日志或错误消息。
import { createHash } from "node:crypto"
import { acquireLock, releaseLock } from "./scheduler.mjs"
import { jwtUsable } from "./auth.mjs"
import { mergeRefreshedAuth } from "./session.mjs"
import { refreshJwt } from "./omniai-api.mjs"

const GLOBAL_KEY = Symbol.for("magpie-omniai.session-manager.v1")
const shared = globalThis[GLOBAL_KEY] ??= { flights: new Map(), lastGood: new Map() }
const WAIT_MS = 40
const LOCK_WAIT_MS = 45_000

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
    const digest = refreshDigest(`${directory ?? ""}|${scope}|${binding}|${refresh}`)

    const lastGood = shared.lastGood.get(digest)
    if (lastGood && freshEnough(lastGood.auth)) {
      const adopted = mergeRefreshedAuth(auth, lastGood.auth)
      return lastGood.degraded ? withDegraded(adopted) : adopted
    }

    const joined = shared.flights.get(digest)
    if (joined) {
      const value = await joined
      throwIfAborted(signal)
      const adopted = mergeRefreshedAuth(auth, value)
      return value?.degraded ? withDegraded(adopted) : adopted
    }

    const flight = runRefresh(auth, refresh, digest, { signal, scope, directory })
    shared.flights.set(digest, flight)
    try {
      return await flight
    } finally {
      if (shared.flights.get(digest) === flight) shared.flights.delete(digest)
    }
  }

  async function runRefresh(original, refresh, digest, { signal, scope, directory: lockDirectory }) {
    const deadline = Date.now() + Math.max(1000, Number(lockWaitMs) || LOCK_WAIT_MS)
    let lock
    for (;;) {
      throwIfAborted(signal)
      lock = acquireLock(lockDirectory ?? directory, `refresh-${digest}`)
      if (lock.ok) break
      if (Date.now() >= deadline) throw Object.assign(new Error("refresh lock wait timed out"), { code: "refresh_lock_timeout" })
      await sleep(Math.min(waitMs, Math.max(1, deadline - Date.now())), signal)
    }

    try {
      throwIfAborted(signal)
      // 锁内重读，若其他进程已轮转并保存新 token，直接复用，绝不再次花旧 refresh。
      let latest = null
      try { latest = await readAuth(scope) } catch (error) {
        if (error?.code === "account_ambiguous") throw error
        throw Object.assign(new Error("could not read current sign-in under refresh lock"), { code: "refresh_read_failed" })
      }
      const current = latest && typeof latest === "object" ? latest : original
      if (freshEnough(current)) return current
      const currentRefresh = String(current?.refresh ?? "").trim()
      if (!currentRefresh) return current
      if (currentRefresh !== refresh) {
        // 锁内发现另一进程已轮转；释放旧摘要锁后，改用新摘要重新协调。
        releaseLock(lock)
        lock = null
        return ensure(current, { signal, scope })
      }

      throwIfAborted(signal)
      const fresh = await refreshFn(fetchImpl, currentRefresh, { signal })
      // A successful rotation must be saved even if the caller cancels just afterwards.
      if (!fresh || typeof fresh !== "object" || !fresh.access) {
        throw Object.assign(new Error("refresh response missing access token"), { code: "refresh_shape" })
      }
      const merged = mergeRefreshedAuth(current, fresh)
      const binding = JSON.stringify([merged?.key ?? "", merged?.uid ?? merged?.metadata?.uid ?? "", merged?.accountId ?? "", merged?.metadata?.email ?? ""])
      const nextDigest = refreshDigest(`${directory ?? ""}|${scope}|${binding}|${merged.refresh || refresh}`)
      let saved = false
      try { saved = (await persist(scope, merged)) === true } catch { saved = false }
      if (!saved) {
        // 记住已轮换凭据，下一次调用旧记录时复用它，不再消费旧 refresh。
        remember(digest, merged, true)
        remember(nextDigest, merged, true)
        return withDegraded(merged)
      }
      remember(digest, merged)
      remember(nextDigest, merged)
      return merged
    } finally {
      releaseLock(lock)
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
