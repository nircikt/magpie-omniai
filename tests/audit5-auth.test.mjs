// Round-4 auth/browser/usage regressions (fix-auth-r4).
// F5: jwtUsable must fall back to the JWT payload exp when the record has no positive
//     host expires (password login without expires_in, browser import fallback 0).
// AF2: jwtExpiresMs uses the same strict numeric guard as numOrNull (exp:true is not 1s).
// B1: an expired access WITH a usable refresh ticket is a renewable session: surface it
//     (access+refresh+expires) for the host to renew; never spend the refresh here.
// E2: keyUsage body reads are bounded (idle + byte cap + total) even without a caller
//     signal; cancellation re-throws untouched; status mapping/redaction unchanged.
// 中文：本文件只 import 真实源码，合成 LevelDB WAL fixture + stub fetch，零联网零真 token。
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { jwtUsable, jwtExpiresMs, tokenOf, successOf, mergedAuth, withAccountLock } from "../src/auth.mjs"
import { importSiteSession, jwtExpiresMs as bsJwtExpiresMs, BROWSER_SESSION_EXPORTS } from "../src/browser-session.mjs"
import { keyUsage, keyUsageWindows } from "../src/usage-key.mjs"
import { createSessionManager, resetSessionManager } from "../src/session-manager.mjs"
import { mergeRefreshedAuth, refreshTokenOf } from "../src/session.mjs"
import { login } from "../src/omniai-api.mjs"
import { SITE, API } from "../src/provider.mjs"

// ---------- fixture helpers (same conventions as tests/browser-session.test.mjs) ----------

const dirs = []
const temp = (prefix) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir }
after(() => {
  resetSessionManager()
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true })
    assert.equal(existsSync(dir), false)
  }
})

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url")
const makeJwt = (payload) => `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.sig_test_12345678`
const nowS = () => Math.floor(Date.now() / 1000)
const liveJwt = (uid) => makeJwt({ exp: nowS() + 86400, sub: String(uid), jti: `live-${uid}` })
const deadJwt = (uid) => makeJwt({ exp: nowS() - 7200, sub: String(uid), jti: `dead-${uid}` })

function varint(n) {
  const out = []
  do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b) } while (n)
  return Buffer.from(out)
}
function walBuffer(entries) {
  const parts = []
  for (const [key, value] of entries) {
    const kb = Buffer.from(key, "latin1")
    const vb = Buffer.concat([Buffer.from([0x01]), Buffer.from(String(value), "utf8")])
    parts.push(Buffer.from([1]), varint(kb.length), kb, varint(vb.length), vb)
  }
  const count = Buffer.alloc(4); count.writeUInt32LE(entries.length)
  const batch = Buffer.concat([Buffer.alloc(8), count, ...parts])
  const header = Buffer.alloc(7)
  header.writeUInt16LE(batch.length, 4)
  header[6] = 1 // FULL
  return Buffer.concat([header, batch])
}
const lsKey = (name, origin = SITE) => `_${origin}\x00\x01${name}`
function fixtureProfile({ uid, email, token, refresh = "", expiresAt = "", user = undefined }) {
  const dir = temp("omniai-audit5-auth-bs-")
  const entries = [
    [lsKey("auth_token"), token],
    [lsKey("auth_user"), JSON.stringify(user === undefined ? { id: uid, email } : user)],
  ]
  if (refresh) entries.push([lsKey("refresh_token"), refresh])
  if (expiresAt !== "") entries.push([lsKey("token_expires_at"), String(expiresAt)])
  writeFileSync(join(dir, "000001.log"), walBuffer(entries))
  return dir
}
function mockFetch(routes) {
  const calls = []
  const impl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method, headers: opts.headers })
    const path = String(url).slice(API.length)
    const handler = routes[path]
    assert.ok(handler, `unexpected request: ${url}`)
    const auth = String(opts.headers?.authorization ?? "").replace(/^Bearer\s+/i, "")
    const out = typeof handler === "function" ? handler({ auth, calls }) : handler
    if (out instanceof Error) throw out
    const status = out.status ?? 200
    const body = out.body
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => (typeof body === "string" ? body : JSON.stringify(body ?? null)),
    }
  }
  impl.calls = calls
  return impl
}
const meOk = (id, extra = {}) => ({ status: 200, body: { code: 0, message: "success", data: { id, email: `u${id}@example.com`, ...extra } } })
const dead401 = { status: 401, body: { code: 401, message: "expired" } }
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

// Cancelable hanging body: tracks whether the guard actually cancelled the stream.
function hangBody(status = 200) {
  let ctrl
  let cancelled = false
  let pulled = false
  const stream = new ReadableStream({
    start(c) { ctrl = c },
    pull() { pulled = true },
    cancel() { cancelled = true },
  })
  const response = new Response(stream, { status, headers: { "content-type": "application/json" } })
  return { response, cancelled: () => cancelled, pulled: () => pulled, close: () => { try { ctrl.close() } catch { /* already closed */ } } }
}

// ---------- F5 + AF2: src/auth.mjs ----------

test("F5 jwtUsable：expires 缺失/0/负/非数值 → 退回 payload exp（60s 提前量）", () => {
  const dead = deadJwt(9001)
  const live = liveJwt(9001)
  const soon = makeJwt({ exp: nowS() + 30, sub: "9001" })
  for (const expires of [undefined, 0, -1, null, true, "0", "   "]) {
    assert.equal(jwtUsable({ access: dead, expires }), false, `dead expires=${JSON.stringify(expires)}`)
    assert.equal(jwtUsable({ access: live, expires }), true, `live expires=${JSON.stringify(expires)}`)
  }
  assert.equal(jwtUsable({ access: dead }), false)
  assert.equal(jwtUsable({ access: soon, expires: 0 }), false, "60s lead applies to the payload fallback")
  // Opaque non-JWT access with no exp evidence stays usable (no regression).
  assert.equal(jwtUsable({ access: "opaque-fixture-session", expires: 0 }), true)
  assert.equal(jwtUsable({ access: "opaque-fixture-session" }), true)
  assert.equal(jwtUsable({ access: "" }), false)
  // Explicit positive host expires is authoritative in BOTH directions.
  assert.equal(jwtUsable({ access: live, expires: Date.now() + 1000 }), false)
  assert.equal(jwtUsable({ access: dead, expires: Date.now() + 86400000 }), true)
  assert.equal(jwtUsable({ access: dead, expires: String(Date.now() + 86400000) }), true)
  // nowMs argument is honoured on the fallback path too (fixed exp, no clock drift).
  const fixed = makeJwt({ exp: 1700000000 })
  assert.equal(jwtUsable({ access: fixed, expires: 0 }, 1700000000000 - 120000), true)
  assert.equal(jwtUsable({ access: fixed, expires: 0 }, 1700000000000 - 30000), false)
})

test("AF2 jwtExpiresMs：exp 只认有限数字/非空白数字串，与 browser-session numOrNull 同口径", () => {
  const cases = [
    [true, 0], [false, 0], [null, 0], [[], 0], [{}, 0], ["  ", 0], ["abc", 0],
    ["1e9", 0], [-5, 0], [0, 0], [1700000000, 1700000000000],
    ["1700000000", 1700000000000], [" 1700000000 ", 1700000000000],
  ]
  for (const [exp, want] of cases) {
    const token = makeJwt({ exp })
    assert.equal(jwtExpiresMs(token), want, `exp=${JSON.stringify(exp)}`)
    // 同口径：auth 的 0 哨兵与 browser-session 的 null 哨兵必须逐形状一致。
    assert.equal(jwtExpiresMs(token), bsJwtExpiresMs(token) ?? 0, `parity exp=${JSON.stringify(exp)}`)
  }
  assert.equal(jwtExpiresMs("garbage"), 0)
  assert.equal(jwtExpiresMs("a.b"), 0)
  assert.equal(jwtExpiresMs(makeJwt({})), 0)
})

test("F5 影响面：session-manager 对 expires:0 的过期 JWT 必须轮换，refresh 钩子不再返回 undefined", async () => {
  const directory = temp("omniai-audit5-auth-sm-")
  const dead = deadJwt(9002)
  const live = liveJwt(9002)
  const record = { key: "fixture-r4-auth-9002", access: dead, refresh: "r".repeat(40), expires: 0, metadata: { uid: 9002 } }
  let refreshCalls = 0
  const manager = createSessionManager({
    directory,
    fetchImpl: async () => json({ code: 0, data: {} }),
    readAuth: async () => record,
    persist: async () => true,
    refreshFn: async () => { refreshCalls++; return { access: live, refresh: "s".repeat(40), expires: Date.now() + 86400000 } },
  })
  const out = await manager.ensure(record, { scope: "omniai#audit5auth9002" })
  assert.equal(refreshCalls, 1, "the available refresh ticket must be spent")
  assert.equal(out.access, live)
  // host auth.refresh consequence: merge fields, not undefined.
  const hook = await manager.refresh(record, { scope: "omniai#audit5auth9002" })
  assert.ok(hook && typeof hook === "object", "auth.refresh must return merge fields")
  assert.equal(hook.access, live)
  assert.equal(hook.type, undefined)
  assert.equal(refreshCalls, 1, "last-good adoption must not burn a second ticket")
  // refreshTokenOf now sees the expired session and offers the ticket.
  assert.equal(refreshTokenOf(record), "r".repeat(40))
  assert.equal(refreshTokenOf({ access: live, expires: 0, refresh: "r".repeat(40) }), "")
})

test("F5 根因链：login 省略 expires_in → expires:0 → successOf 省略字段 → payload exp 仍判死", async () => {
  const live = liveJwt(9003)
  const dead = deadJwt(9003)
  const fetchImpl = async () => json({ code: 0, message: "success", data: { access_token: live, refresh_token: "r".repeat(40), user: { id: 9003, email: "a@b.c" } } })
  const tokens = await login(fetchImpl, { email: "a@b.c", password: "pw" })
  assert.equal(tokens.expires, 0)
  const record = successOf({ key: "fixture-r4-auth-9003", access: tokens.access, refresh: tokens.refresh, ...(tokens.expires ? { expires: tokens.expires } : {}) })
  assert.equal(record.expires, undefined)
  assert.equal(record.type, "success")
  assert.equal(jwtUsable({ access: dead, expires: record.expires }), false)
  assert.equal(jwtUsable({ access: tokens.access, expires: record.expires }), true)
})

test("保留凭据形状规则：tokenOf/successOf/mergedAuth/mergeRefreshedAuth/withAccountLock", async () => {
  assert.equal(tokenOf({ key: "", access: "acc" }), "acc")
  assert.equal(tokenOf({ key: "k", access: "acc" }), "k")
  assert.equal(tokenOf(null), "")
  const ok = successOf({ key: "k", type: "failed", access: "a" })
  assert.deepEqual(Object.keys(ok).slice(-1), ["type"])
  assert.deepEqual(mergedAuth({ a: 1, b: 2 }, { b: 3 }), { a: 1, b: 3 })
  const m = mergeRefreshedAuth({ type: "success", access: "old", key: "k" }, { access: "new", expires: 123 })
  assert.equal(m.type, undefined)
  assert.equal(m.access, "new")
  assert.equal(m.key, "k")
  let ran = 0
  await withAccountLock({ auth: { lock: async () => ({ data: undefined }) } }, "omniai#x", async () => { ran++; return 42 })
  assert.equal(ran, 1)
})

// ---------- B1: src/browser-session.mjs ----------

test("B1 过期 access+有效 refresh（服务端 401）→ 收留可续期会话；GET-only，绝不消耗 refresh", async () => {
  const token = deadJwt(7)
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token, refresh: "r".repeat(40) })
  const f = mockFetch({ "/auth/me": dead401 })
  const out = await importSiteSession({ fetchImpl: f, dirs: [dir] })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.access, token)
  assert.equal(out.refresh, "r".repeat(40))
  assert.equal(out.uid, 7)
  assert.equal(out.email, "seven@example.com")
  assert.ok(out.expires < Date.now(), "the known (past) expiry rides along so the host renews")
  assert.equal(out.renewable, true)
  assert.equal(out.key, undefined)
  assert.equal(out.keyRecord, undefined)
  assert.equal(out.balance, undefined, "stale local balance must not masquerade as current")
  assert.equal(out.source, "browser")
  assert.ok(f.calls.length >= 1)
  assert.ok(f.calls.every((c) => c.method === "GET"))
  assert.ok(f.calls.every((c) => !c.url.includes("/auth/refresh")))
})

test("B1 服务端仍接受（时钟偏移/宽限）→ 正常验证路径，不带 renewable 标记", async () => {
  const token = deadJwt(7)
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token, refresh: "r".repeat(40) })
  const f = mockFetch({ "/auth/me": meOk(7, { email: "seven@example.com", balance: 3.5 }) })
  const out = await importSiteSession({ fetchImpl: f, dirs: [dir] })
  assert.equal(out.ok, true)
  assert.equal(out.balance, 3.5)
  assert.equal(out.renewable, undefined)
  assert.equal(out.refresh, "r".repeat(40))
  assert.equal(f.calls.length, 1)
})

test("B1 无 refresh 的过期候选仍拒绝：tried 0，零网络（死票规则不变）", async () => {
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token: deadJwt(7) })
  const f = mockFetch({})
  const out = await importSiteSession({ fetchImpl: f, dirs: [dir] })
  assert.equal(out.ok, false)
  assert.equal(out.reason, "session_expired")
  assert.equal(out.tried, 0)
  assert.equal(f.calls.length, 0)
})

test("B1 形状不合格的 refresh 不算可续期：过期+短 refresh 仍直接拒绝", async () => {
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token: deadJwt(7), refresh: "short" })
  const f = mockFetch({})
  const out = await importSiteSession({ fetchImpl: f, dirs: [dir] })
  assert.equal(out.ok, false)
  assert.equal(out.reason, "session_expired")
  assert.equal(out.tried, 0)
})

test("B1 expectedUid/expectedEmail 锚定本地归属；不匹配绝不采纳", async () => {
  const token = deadJwt(7)
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token, refresh: "r".repeat(40) })
  const f = mockFetch({ "/auth/me": dead401 })
  const byUid = await importSiteSession({ fetchImpl: f, dirs: [dir], expectedUid: 7 })
  assert.equal(byUid.ok, true)
  assert.equal(byUid.uid, 7)
  const byEmail = await importSiteSession({ fetchImpl: f, dirs: [dir], expectedEmail: "SEVEN@example.com" })
  assert.equal(byEmail.ok, true)
  const missUid = await importSiteSession({ fetchImpl: f, dirs: [dir], expectedUid: 8 })
  assert.equal(missUid.ok, false)
  assert.equal(missUid.reason, "expected_account_not_found")
  const missEmail = await importSiteSession({ fetchImpl: f, dirs: [dir], expectedEmail: "eight@example.com" })
  assert.equal(missEmail.ok, false)
  assert.equal(missEmail.reason, "expected_account_not_found")
})

test("B1 expectedKey+uid/email 锚定 → 收留但不冒充 Key 已验证（死票无法 GET /keys）", async () => {
  const token = deadJwt(7)
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token, refresh: "r".repeat(40) })
  const f = mockFetch({ "/auth/me": dead401 })
  const out = await importSiteSession({ fetchImpl: f, dirs: [dir], expectedKey: "sk-mine-abcdefghijklmnop", expectedUid: 7 })
  assert.equal(out.ok, true)
  assert.equal(out.renewable, true)
  assert.equal(out.key, undefined)
  assert.equal(out.keyRecord, undefined)
  assert.ok(f.calls.every((c) => c.method === "GET"))
  assert.ok(f.calls.every((c) => !c.url.includes("/auth/refresh")))
})

test("B1 expectedKey 无 uid/email 锚定 → Key 归属无法验证，绝不采纳", async () => {
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token: deadJwt(7), refresh: "r".repeat(40) })
  const f = mockFetch({ "/auth/me": dead401 })
  const out = await importSiteSession({ fetchImpl: f, dirs: [dir], expectedKey: "sk-mine-abcdefghijklmnop" })
  assert.equal(out.ok, false)
  assert.equal(out.reason, "session_expired")
  assert.equal(out.access, undefined)
})

test("B1 本地 auth_user 缺失/id 不可信 → 不收留（宁可不导入）", async () => {
  for (const user of [null, { id: 0 }, { id: -3 }, { id: "abc" }, { id: 1.5 }, { email: "x@example.com" }]) {
    const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token: deadJwt(7), refresh: "r".repeat(40), user })
    const f = mockFetch({ "/auth/me": dead401 })
    const out = await importSiteSession({ fetchImpl: f, dirs: [dir] })
    assert.equal(out.ok, false, JSON.stringify(user))
    assert.equal(out.reason, "session_expired")
    assert.equal(out.access, undefined)
  }
})

test("B1 两枚可续期不同账号无期望 → ambiguous_accounts，掩码不泄漏 token/完整邮箱", async () => {
  const t7 = deadJwt(7), t8 = deadJwt(8)
  const d1 = fixtureProfile({ uid: 7, email: "seven@example.com", token: t7, refresh: "r".repeat(40) })
  const d2 = fixtureProfile({ uid: 8, email: "eight@example.com", token: t8, refresh: "s".repeat(40) })
  const f = mockFetch({ "/auth/me": dead401 })
  const out = await importSiteSession({ fetchImpl: f, dirs: [d1, d2] })
  assert.equal(out.ok, false)
  assert.equal(out.reason, "ambiguous_accounts")
  assert.deepEqual(out.accounts.map((a) => a.uid).sort(), [7, 8])
  for (const a of out.accounts) assert.ok(a.email.includes("***"))
  const s = JSON.stringify(out)
  assert.ok(!s.includes(t7) && !s.includes(t8))
  assert.ok(!s.includes("seven@example.com") && !s.includes("eight@example.com"))
})

test("B1 同账号：服务器验证证据优先于本地收留（不按先到先得）", async () => {
  const tDead = deadJwt(7), tLive = liveJwt(7)
  const dRenew = fixtureProfile({ uid: 7, email: "seven@example.com", token: tDead, refresh: "r".repeat(40) })
  const dLive = fixtureProfile({ uid: 7, email: "seven@example.com", token: tLive, refresh: "s".repeat(40) })
  const f = mockFetch({ "/auth/me": ({ auth }) => (auth === tDead ? dead401 : meOk(7, { email: "seven@example.com", balance: 9.9 })) })
  const out = await importSiteSession({ fetchImpl: f, dirs: [dRenew, dLive] })
  assert.equal(out.ok, true)
  assert.equal(out.access, tLive)
  assert.equal(out.balance, 9.9)
  assert.equal(out.renewable, undefined)
})

test("B1 403/5xx inconclusive 与 code:200 非成功：绝不凭本地证据收留", async () => {
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token: deadJwt(7), refresh: "r".repeat(40) })
  for (const route of [{ status: 403, body: { code: 403 } }, { status: 500, body: { code: 500 } }, { status: 200, body: { code: 200, data: { id: 7 } } }]) {
    const f = mockFetch({ "/auth/me": route })
    const out = await importSiteSession({ fetchImpl: f, dirs: [dir] })
    assert.equal(out.ok, false, JSON.stringify(route))
    assert.equal(out.reason, "site_unreachable")
    assert.equal(out.access, undefined)
  }
})

test("B1 200 信封 AUTH_UNAUTHORIZED（大小写不敏感）/数字 401 → dead → 可续期收留", async () => {
  const token = deadJwt(7)
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token, refresh: "r".repeat(40) })
  for (const code of ["AUTH_UNAUTHORIZED", "auth_unauthorized", "INVALID_TOKEN", 401, "401"]) {
    const f = mockFetch({ "/auth/me": { status: 200, body: { code, message: "no" } } })
    const out = await importSiteSession({ fetchImpl: f, dirs: [dir] })
    assert.equal(out.ok, true, `code=${JSON.stringify(code)}`)
    assert.equal(out.renewable, true)
    assert.equal(out.refresh, "r".repeat(40))
  }
})

test("B1 临期（30s 后到期）+refresh → 仍进入验证并正常导入", async () => {
  const token = makeJwt({ exp: nowS() + 30, sub: "7" })
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token, refresh: "r".repeat(40) })
  const f = mockFetch({ "/auth/me": meOk(7, { email: "seven@example.com" }) })
  const out = await importSiteSession({ fetchImpl: f, dirs: [dir] })
  assert.equal(out.ok, true)
  assert.ok(out.expires > Date.now())
  assert.equal(out.renewable, undefined)
  assert.equal(f.calls.length, 1)
})

test("B1 外部 abort 仍抛 AbortError（可续期候选存在时），导出面不变", async () => {
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token: deadJwt(7), refresh: "r".repeat(40) })
  const ctrl = new AbortController()
  ctrl.abort()
  const f = mockFetch({ "/auth/me": dead401 })
  await assert.rejects(() => importSiteSession({ fetchImpl: f, dirs: [dir], signal: ctrl.signal }), (e) => e.name === "AbortError")
  assert.equal(f.calls.length, 0)
  assert.deepEqual(BROWSER_SESSION_EXPORTS, ["browserProfileDirs", "collectSessionCandidates", "verifyCandidate", "importSiteSession", "maskEmail", "jwtExpiresMs"])
})

// ---------- E2: src/usage-key.mjs ----------

test("E2 200-then-hang 无 signal：默认空闲护栏内 settles，真实错误且 body 被 cancel", async () => {
  const hang = hangBody()
  try {
    await assert.rejects(
      keyUsage(async () => hang.response, "sk-fixture-e2-default"),
      (e) => e.status === 502 && e.code === "upstream_error" && e.signIn === "kept",
    )
    assert.equal(hang.cancelled(), true, "the hung body must be cancelled, not left pending")
  } finally { hang.close() }
})

test("E2 200-then-hang 小旋钮快速 settle（空闲上限），body 被 cancel", async () => {
  const hang = hangBody()
  try {
    await assert.rejects(
      keyUsage(async () => hang.response, "sk-fixture-e2-idle", { bodyTimeoutMs: 60 }),
      (e) => e.status === 502 && e.signIn === "kept",
    )
    assert.equal(hang.cancelled(), true)
  } finally { hang.close() }
})

test("E2 超帽 200 正文 → 真实错误，不冒充「无额度」空数组", async () => {
  let cancelled = false
  const big = new Uint8Array(70 * 1024).fill(120)
  // 保持流开放：已 close 的流 cancel() 不会触发底层 cancel 算法，无法证明护栏真的取消了读取。
  const stream = new ReadableStream({
    start(c) { c.enqueue(big) },
    cancel() { cancelled = true },
  })
  const res = new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
  await assert.rejects(
    keyUsage(async () => res, "sk-fixture-e2-cap", { bodyMaxBytes: 1024 }),
    (e) => e.status === 502 && e.signIn === "kept",
  )
  assert.equal(cancelled, true)
})

test("E2 总时限：慢滴漏（空闲不触发）→ 504 真实错误并 cancel", async () => {
  let cancelled = false
  let timer
  const stream = new ReadableStream({
    start(c) { timer = setInterval(() => { try { c.enqueue(new Uint8Array([120])) } catch { /* closed */ } }, 10) },
    cancel() { cancelled = true; clearInterval(timer) },
  })
  const res = new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
  try {
    await assert.rejects(
      keyUsage(async () => res, "sk-fixture-e2-total", { bodyTimeoutMs: 5000, bodyTotalMs: 150 }),
      (e) => e.status === 504 && e.code === "upstream_timeout" && e.signIn === "kept",
    )
    assert.equal(cancelled, true)
  } finally { clearInterval(timer) }
})

test("E2 恰帽完整体不误判截断：映射照常", async () => {
  const payload = JSON.stringify({ mode: "unrestricted", balance: 5, unit: "USD" })
  const padded = payload + " ".repeat(1024 - payload.length)
  assert.equal(Buffer.byteLength(padded), 1024)
  const out = await keyUsage(async () => json({}), "sk-fixture-e2-exact")
  assert.deepEqual(out, [])
  const res = new Response(padded, { status: 200, headers: { "content-type": "application/json" } })
  const windows = await keyUsage(async () => res, "sk-fixture-e2-exact", { bodyMaxBytes: 1024 })
  assert.equal(windows.length, 1)
  assert.equal(windows[0].name, "账户余额")
  assert.equal(windows[0].balance, 5)
})

test("E2 403 挂体也立即 []（根本不读体）", async () => {
  const hang = hangBody(403)
  const out = await keyUsage(async () => hang.response, "sk-fixture-e2-403", { bodyTimeoutMs: 60 })
  assert.deepEqual(out, [])
  // pull() 会在流构造时被 eagerly 调用，不能作「读体」证据；bodyUsed/locked 才是。
  assert.equal(hang.response.bodyUsed, false, "403 must short-circuit before any body read")
  assert.equal(hang.response.body.locked, false)
  hang.close()
})

test("E2 401/429/5xx 挂体仍按 HTTP status 分类（读体失败不改语义）", async () => {
  for (const [status, check] of [
    [401, (e) => e.status === 401 && e.signIn === "expired"],
    [429, (e) => e.status === 429 && e.retryAfter === 60],
    [500, (e) => e.status === 500 && e.signIn === "kept"],
  ]) {
    const hang = hangBody(status)
    try {
      await assert.rejects(
        keyUsage(async () => hang.response, "sk-fixture-e2-status", { bodyTimeoutMs: 60 }),
        check,
      )
    } finally { hang.close() }
  }
})

test("E2 取消原样上抛：fetch 级与 body 级都不包装不脱敏，body 被 cancel", async () => {
  // fetch 级：预 abort，fetch 抛普通 Error → 原对象上抛。
  const ctrl = new AbortController()
  ctrl.abort()
  const boom = new Error("never")
  await assert.rejects(
    keyUsage(async () => { throw boom }, "sk-fixture-e2-cancel", { signal: ctrl.signal }),
    (e) => e === boom,
  )
  // body 级：读体途中 caller 用自定义 reason 取消 → 同一 reason 对象上抛。
  const hang = hangBody()
  const ctrl2 = new AbortController()
  const reason = new Error("caller-cancel")
  const p = keyUsage(async () => hang.response, "sk-fixture-e2-cancel", { signal: ctrl2.signal, bodyTimeoutMs: 5000 })
  setTimeout(() => ctrl2.abort(reason), 20)
  await assert.rejects(p, (e) => e === reason)
  assert.equal(hang.cancelled(), true)
  hang.close()
})

test("E2 正常 200 映射不变 + 错误文案脱敏（新读体路径不回归）", async () => {
  const wallet = await keyUsage(async () => json({ mode: "unrestricted", balance: 1759.9651492, remaining: 1759.9651492, unit: "USD" }), "sk-fixture-e2-map")
  assert.equal(wallet.length, 1)
  assert.equal(wallet[0].name, "账户余额")
  assert.equal(wallet[0].used, undefined)
  const quota = await keyUsage(async () => json({ mode: "quota_limited", quota: { limit: 20, used: 5, remaining: 15 }, rate_limits: [] }), "sk-fixture-e2-map")
  assert.equal(quota[0].name, "Key 总额度")
  assert.equal(quota[0].used, 25)
  assert.deepEqual(keyUsageWindows({ mode: "quota_limited", quota: { limit: 0, used: 5, remaining: -5 } })[0].balance, -5)
  const secret = "sk-abcdefghijklmnop"
  await assert.rejects(
    keyUsage(async () => json({ error: { message: `bad key ${secret}` } }, 401), "sk-fixture-e2-map"),
    (e) => e.status === 401 && !String(e.message).includes(secret),
  )
})