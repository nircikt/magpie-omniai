// audit2-session — independent red-proof audit of magpie-omniai 0.3.1
// session-manager / session-store / credstore / browser-session / index refresh read-write.
//
// Method: import the REAL product source (no re-implemented logic). Each test asserts the
// CORRECT/expected behavior, so on the current 0.3.1 source a confirmed defect makes the
// test FAIL (red). Offline only: injected fetch/refreshFn, temp directories, no host writes,
// no real network, no restart. Global singleflight/last-good state is reset per test.
//
// Findings (max 5 confirmed high-impact):
//   F1 singleflight cancellation poisoning — a non-cancelled joiner inherits the leader's abort.
//   F2 one-time refresh consumed twice across slots sharing the same Key/refresh (scope-keyed dedup).
//   F3 rotation consumed server-side is lost when the caller cancels mid-POST (chain loss).
//   F4 refresh response without expires_in keeps the stale expiry -> refresh storm burns the chain.
//   F5 200-envelope auth failure misclassified as status 200; code:200 failure swallowed as success.
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionManager, resetSessionManager } from "../src/session-manager.mjs"
import { refreshJwt, me, SiteError } from "../src/omniai-api.mjs"

const tempDir = () => mkdtempSync(join(tmpdir(), "omniai-audit2-session-"))
const oldAuth = () => ({
  type: "oauth",
  key: "fixture-key",
  access: "expired-access",
  refresh: "fixture-refresh-token-0001",
  expires: 1, // already expired -> refresh required
  accountId: "fixture@example.invalid",
  metadata: { uid: "42", email: "fixture@example.invalid", keep: true },
})
const jsonRes = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

// ---------------------------------------------------------------------------
// F1 — singleflight cancellation poisoning (src/session-manager.mjs:82-96,130)
// The shared flight is driven by the FIRST caller's signal. A joiner B whose own
// signal is live awaits the same flight; when leader A aborts mid-refresh the flight
// rejects AbortError and B fails too, even though B never cancelled. Desired: B is
// isolated from A's cancellation (AC8 / BUG#462-5 doctrine).
// ---------------------------------------------------------------------------
test("F1 joiner with a live signal must not inherit the leader's cancellation", { timeout: 8000 }, async () => {
  resetSessionManager()
  const directory = tempDir()
  const leader = new AbortController()
  let signalStarted
  const started = new Promise((resolve) => { signalStarted = resolve })
  let refreshCalls = 0
  try {
    const refreshFn = async (_fetch, _refresh, { signal }) => {
      refreshCalls += 1
      signalStarted()
      // Fixture correction: the ORIGINAL fixture never resolved (only rejected on abort),
      // making the desired shielded-flight behavior unsatisfiable. A real server answers
      // after processing: resolve with the rotation after 80ms, but reject if the signal
      // passed to refreshFn aborts (proves the product must NOT pass the caller signal).
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error("refresh aborted"), { name: "AbortError" }))
        if (signal?.aborted) return onAbort()
        signal?.addEventListener("abort", onAbort, { once: true })
        setTimeout(() => {
          signal?.removeEventListener("abort", onAbort)
          resolve({ access: "rotated-access", refresh: "rotated-refresh-0002", expires: Date.now() + 3_600_000 })
        }, 80)
      })
    }
    const manager = createSessionManager({
      directory,
      readAuth: async () => oldAuth(),
      persist: async () => true,
      refreshFn,
    })
    const auth = oldAuth()
    const pA = manager.ensure(auth, { scope: "omniai#s", signal: leader.signal })
    const pB = manager.ensure(auth, { scope: "omniai#s" }) // B: NO abort signal
    await started
    leader.abort()
    await assert.rejects(pA, { name: "AbortError" }) // leader cancelled: expected
    const b = await pB.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }))
    assert.equal(refreshCalls, 1, "same refresh must singleflight to one upstream call")
    assert.equal(
      b.ok, true,
      `joiner B (signal not aborted) failed with ${b.e?.name ?? "?"}: singleflight cancellation poisoned a non-cancelled caller`,
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
    resetSessionManager()
  }
})

// ---------------------------------------------------------------------------
// F2 — one-time refresh double consumption across slots (src/session-manager.mjs:73-74,104)
// digest/lock/last-good are keyed by directory|scope|binding|refresh. Two host slots that
// share the same Key + account identity + the SAME one-time refresh token get different
// digests, so neither the in-process flight nor the cross-process lock nor last-good dedups
// them: both consume the same refresh; the second gets invalid_grant and can never adopt the
// first slot's live rotation. Desired: dedup by refresh token (skill: lock key = refresh/account).
// ---------------------------------------------------------------------------
test("F2 same one-time refresh in two slots must be consumed once and adopted cross-slot", { timeout: 8000 }, async () => {
  resetSessionManager()
  const directory = tempDir()
  const consumed = new Set()
  const calls = []
  try {
    const refreshFn = async (_fetch, refresh) => {
      calls.push(refresh)
      if (consumed.has(refresh)) {
        throw new SiteError(401, "session_expired", "invalid_grant: refresh token already used")
      }
      consumed.add(refresh)
      return { access: "rotated-access", refresh: "rotated-refresh-0002", expires: Date.now() + 3_600_000 }
    }
    const store = { "omniai": oldAuth(), "omniai#s2": oldAuth() } // same Key/uid/email/refresh, two slots
    const manager = createSessionManager({
      directory,
      readAuth: async (scope) => store[scope] ?? null,
      persist: async (scope, merged) => { store[scope] = merged; return true },
      refreshFn,
    })
    const a = await manager.ensure(oldAuth(), { scope: "omniai" })
    assert.equal(a.access, "rotated-access")
    const b = await manager.ensure(oldAuth(), { scope: "omniai#s2" })
      .then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }))
    assert.equal(calls.length, 1, `one-time refresh consumed ${calls.length} times across slots (double consumption)`)
    assert.equal(b.ok, true, `second slot failed (${b.e?.code ?? b.e?.name}) instead of adopting the live rotation`)
  } finally {
    rmSync(directory, { recursive: true, force: true })
    resetSessionManager()
  }
})

// ---------------------------------------------------------------------------
// F3 — rotation lost on caller cancellation mid-POST (src/session-manager.mjs:130 + omniai-api apiCall)
// refreshFn receives the caller signal, which apiCall merges into the rotation POST. If the
// server has already consumed the one-time refresh but the caller cancels before the response
// is parsed, the flight rejects AbortError and NOTHING is persisted (no remember/sidecar/host).
// The old refresh is dead and the new one is unknown -> the account chain is lost. The line-131
// comment only protects cancellation arriving WITH the response, not during the fetch.
// Uses the REAL refreshJwt + a fetch that consumes the token then hangs until abort (like undici).
// ---------------------------------------------------------------------------
test("F3 a server-consumed rotation must survive caller cancellation (no chain loss)", { timeout: 8000 }, async () => {
  resetSessionManager()
  const directory = tempDir()
  const ctrl = new AbortController()
  const consumed = new Set()
  let fetchCalls = 0
  let fetchStarted
  const started = new Promise((resolve) => { fetchStarted = resolve })
  let persisted = null
  try {
    const fetchImpl = async (_url, init) => {
      fetchCalls += 1
      fetchStarted()
      const rt = JSON.parse(init.body).refresh_token
      if (consumed.has(rt)) {
        // second consumption of a one-time token -> invalid_grant (200 envelope, numeric 401)
        return jsonRes({ code: 401, message: "invalid_grant" })
      }
      consumed.add(rt) // server rotates R0 -> R1 right now
      // Fixture correction: the ORIGINAL fixture hung forever and never delivered R1,
      // making "capture the issued rotation" unsatisfiable. A real server completes the
      // rotation and answers shortly after; the caller cancels meanwhile. The response
      // arrives at 60ms; if the product wrongly passes the caller signal, abort rejects
      // the fetch and nothing is persisted (test stays red).
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        if (init.signal?.aborted) return onAbort()
        init.signal?.addEventListener("abort", onAbort, { once: true })
        setTimeout(() => {
          init.signal?.removeEventListener("abort", onAbort)
          resolve(jsonRes({ code: 0, message: "success", data: { access_token: "rotated-access", refresh_token: "rotated-refresh-0002", expires_in: 3600 } }))
        }, 60)
      })
    }
    const manager = createSessionManager({
      directory,
      fetchImpl,
      readAuth: async () => oldAuth(),
      persist: async (_scope, merged) => { persisted = merged; return true },
      refreshFn: refreshJwt, // REAL product refresh
    })
    const p = manager.ensure(oldAuth(), { scope: "omniai#s", signal: ctrl.signal })
    await started
    ctrl.abort() // caller cancels while the rotation POST is in flight
    await assert.rejects(p)
    // The shielded flight completes after the caller detached; wait for the persist.
    for (let i = 0; i < 100 && !persisted; i++) await new Promise((r) => setTimeout(r, 20))
    // Desired: the already-issued rotation was captured, so the old token is never re-consumed.
    assert.ok(persisted, "rotated refresh was lost after caller cancellation (chain loss)")
    assert.equal(persisted?.refresh, "rotated-refresh-0002")
    // A later caller must adopt the saved rotation instead of re-consuming the dead R0.
    await manager.ensure(oldAuth(), { scope: "omniai#s" }).catch(() => {})
    assert.equal(fetchCalls, 1, `dead refresh re-consumed: ${fetchCalls} upstream rotation calls (chain lost)`)
  } finally {
    rmSync(directory, { recursive: true, force: true })
    resetSessionManager()
  }
})

// ---------------------------------------------------------------------------
// F4 — refresh storm when expires_in is absent (src/omniai-api.mjs:102 + session.mjs:20 + auth.mjs:51)
// refreshJwt returns expires:0 when the response omits expires_in (documented optional).
// mergeRefreshedAuth ignores expires<=0, so the merged record keeps the OLD expired expiry.
// jwtUsable then treats the fresh access as expired forever -> every ensure rotates again,
// burning a one-time refresh chain on each call. Desired: derive expiry from the JWT exp (the
// plugin already has jwtExpiresMs) or treat a newly rotated access as usable. REAL refreshJwt.
// ---------------------------------------------------------------------------
test("F4 a rotated access must be usable even when refresh omits expires_in (no refresh storm)", { timeout: 8000 }, async () => {
  resetSessionManager()
  const directory = tempDir()
  let calls = 0
  let record = oldAuth()
  try {
    const fetchImpl = async () => {
      calls += 1
      // success envelope WITHOUT expires_in (site marks it optional)
      return jsonRes({ code: 0, message: "success", data: { access_token: `access-${calls}`, refresh_token: `refresh-${calls}` } })
    }
    const manager = createSessionManager({
      directory,
      fetchImpl,
      readAuth: async () => record,
      persist: async (_scope, merged) => { record = merged; return true },
      refreshFn: refreshJwt, // REAL product refresh
    })
    const first = await manager.ensure(oldAuth(), { scope: "omniai#s" })
    assert.equal(calls, 1)
    // Same live session, immediately re-ensured: must NOT rotate again.
    await manager.ensure(first, { scope: "omniai#s" })
    assert.equal(calls, 1, `refresh storm: ${calls} rotations for one session (stale expiry kept when expires_in absent)`)
  } finally {
    rmSync(directory, { recursive: true, force: true })
    resetSessionManager()
  }
})

// ---------------------------------------------------------------------------
// F5 — 200-envelope auth failure drift (src/omniai-api.mjs:36,56-60; tools.mjs:58,82-86)
// isAuthCode misses AUTH_UNAUTHORIZED and numeric 401, and envelopeOk accepts code:200/"200".
// So HTTP 200 + {code:"AUTH_UNAUTHORIZED"} or {code:401} becomes SiteError(status 200) instead
// of 401 session_expired (usage reports a generic failure; redeem reports "兑换未成功" instead of
// re-login), diverging from browser-session (strict code:0, recognizes AUTH_UNAUTHORIZED/401)
// and checkin. And a code:200 failure envelope is swallowed as success. REAL refreshJwt/me.
// ---------------------------------------------------------------------------
test("F5a HTTP 200 AUTH_UNAUTHORIZED envelope must map to 401 session_expired", { timeout: 8000 }, async () => {
  const fetchImpl = async () => jsonRes({ code: "AUTH_UNAUTHORIZED", message: "登录已失效" })
  await assert.rejects(refreshJwt(fetchImpl, "fixture-refresh-token-0001"), (error) => {
    assert.equal(error.status, 401, `expected 401, got ${error.status} (200-envelope auth failure misclassified)`)
    return true
  })
})

test("F5b HTTP 200 numeric 401 envelope must map to 401 session_expired", { timeout: 8000 }, async () => {
  const fetchImpl = async () => jsonRes({ code: 401, message: "登录已失效" })
  await assert.rejects(refreshJwt(fetchImpl, "fixture-refresh-token-0001"), (error) => {
    assert.equal(error.status, 401, `expected 401, got ${error.status} (numeric 401 envelope misclassified)`)
    return true
  })
})

test("F5c a code:200 failure envelope must NOT be treated as success", { timeout: 8000 }, async () => {
  // me() resolves payload.data when envelopeOk accepts code:200; a failure envelope is swallowed.
  const fetchImpl = async () => jsonRes({ code: 200, message: "会话已失效", data: { id: null } })
  await assert.rejects(me(fetchImpl, "fixture-jwt"), "code:200 failure envelope was swallowed as success")
})