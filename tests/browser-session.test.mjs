// browser-session 测试：全部使用 mock fetch + 临时目录里的合成 LevelDB WAL fixture，
// 不读取任何真实浏览器数据，不访问真实站点。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
  maskEmail, jwtExpiresMs, browserProfileDirs, collectSessionCandidates,
  verifyCandidate, importSiteSession, BROWSER_SESSION_EXPORTS,
} from "../src/browser-session.mjs"
import { SITE, API } from "../src/provider.mjs"

// ---------- fixture 工具 ----------

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url")
function makeJwt(payload) {
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.sig_test_12345678`
}
const futureExp = () => Math.floor(Date.now() / 1000) + 3600
// 每个账号一枚固定 token（带 uid 标记），测试内不随秒数漂移
const jwtFor = (uid) => makeJwt({ exp: futureExp(), sub: String(uid), jti: `test-${uid}` })

// 合成一条 LevelDB WAL（.log）：FULL 记录 + WriteBatch(Put…)；CRC 不被校验，填 0 即可
function varint(n) {
  const out = []
  do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b) } while (n)
  return Buffer.from(out)
}
function walBuffer(entries) {
  const parts = []
  for (const [key, value] of entries) {
    const kb = Buffer.from(key, "latin1")
    const vb = Buffer.concat([Buffer.from([0x01]), Buffer.from(String(value), "utf8")]) // 0x01 = UTF-8 值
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

const tempDirs = []
function trackTemp(dir) { tempDirs.push(dir); return dir }
function fixtureProfile({ uid, email, token = jwtFor(uid), refresh = "", expiresAt = "", origin = SITE, userExtra = {} }) {
  const dir = trackTemp(mkdtempSync(join(tmpdir(), "omniai-bs-test-")))
  const entries = [
    [lsKey("auth_token", origin), token],
    [lsKey("auth_user", origin), JSON.stringify({ id: uid, email, ...userExtra })],
  ]
  if (refresh) entries.push([lsKey("refresh_token", origin), refresh])
  if (expiresAt !== "") entries.push([lsKey("token_expires_at", origin), String(expiresAt)])
  // 别的网站的凭据：绝不应被读到
  entries.push([lsKey("auth_token", "https://other.example"), makeJwt({ exp: futureExp(), sub: "999" })])
  writeFileSync(join(dir, "000001.log"), walBuffer(entries))
  return dir
}
process.on("exit", () => { for (const d of tempDirs) { try { rmSync(d, { recursive: true, force: true }) } catch {} } })

// mock fetch：按 URL 路由；记录全部调用供断言
function mockFetch(routes) {
  const calls = []
  const impl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method, headers: opts.headers, signal: opts.signal })
    const path = String(url).slice(API.length)
    const auth = String(opts.headers?.authorization ?? "").replace("Bearer ", "")
    const handler = routes[path]
    assert.ok(handler, `unexpected request: ${url}`)
    const out = typeof handler === "function" ? handler({ url, opts, auth, calls }) : handler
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
const keysOk = (keys) => ({ status: 200, body: { code: 0, message: "success", data: keys } })

// ---------- 基础导出 ----------

test("导出名字保持不变", () => {
  assert.deepEqual(BROWSER_SESSION_EXPORTS, ["browserProfileDirs", "collectSessionCandidates", "verifyCandidate", "importSiteSession", "maskEmail", "jwtExpiresMs"])
  for (const fn of [browserProfileDirs, collectSessionCandidates, verifyCandidate, importSiteSession, maskEmail, jwtExpiresMs]) {
    assert.equal(typeof fn, "function")
  }
})

test("maskEmail 只留首字符与域名", () => {
  assert.equal(maskEmail("alice@example.com"), "a***@example.com")
  assert.equal(maskEmail("not-an-email"), "***")
  assert.equal(maskEmail(""), "")
  assert.equal(maskEmail(null), "")
})

test("jwtExpiresMs：exp 秒→毫秒；坏形状返回 null", () => {
  assert.equal(jwtExpiresMs(makeJwt({ exp: 1700000000 })), 1700000000000)
  assert.equal(jwtExpiresMs("garbage"), null)
  assert.equal(jwtExpiresMs(makeJwt({})), null)
  assert.equal(jwtExpiresMs(makeJwt({ exp: -5 })), null)
})

// ---------- collectSessionCandidates ----------

test("collect：从合成 WAL 读出 token/user/refresh/expiresAt，只读本站 key", () => {
  const token = jwtFor(7)
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token, refresh: "r".repeat(40), expiresAt: Date.now() + 3600_000 })
  const out = collectSessionCandidates({ dirs: [dir] })
  assert.equal(out.length, 1)
  assert.equal(out[0].token, token)
  assert.equal(out[0].user.id, 7)
  assert.equal(out[0].refresh, "r".repeat(40))
  assert.ok(Number(out[0].expiresAt) > Date.now())
  assert.equal(out[0].dir, dir)
})

test("collect：非本站 origin 一律空；同 token 去重", () => {
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com" })
  assert.deepEqual(collectSessionCandidates({ dirs: [dir], origin: "https://other.example" }), [])
  assert.equal(collectSessionCandidates({ dirs: [dir, dir] }).length, 1)
})

// ---------- verifyCandidate ----------

test("verify：2xx + code:0 + 可信 id → ok", async () => {
  const f = mockFetch({ "/auth/me": meOk(7) })
  const v = await verifyCandidate(f, jwtFor(7))
  assert.equal(v.state, "ok")
  assert.equal(v.data.id, 7)
  assert.equal(f.calls[0].url, `${API}/auth/me`)
  assert.equal(f.calls[0].method, "GET")
})

test("verify：200 信封字符串码 AUTH_UNAUTHORIZED → dead（不被 numOrNull 吞掉）", async () => {
  for (const code of ["AUTH_UNAUTHORIZED", "auth_unauthorized", "UNAUTHORIZED", "INVALID_TOKEN", "TOKEN_EXPIRED", 401, "401"]) {
    const f = mockFetch({ "/auth/me": { status: 200, body: { code, message: "no" } } })
    const v = await verifyCandidate(f, jwtFor(7))
    assert.equal(v.state, "dead", `code=${JSON.stringify(code)}`)
  }
})

test("verify：200 信封其它业务码 → inconclusive（不是 dead，也不是 ok）", async () => {
  const f = mockFetch({ "/auth/me": { status: 200, body: { code: 1001, message: "rate limited" } } })
  assert.equal((await verifyCandidate(f, jwtFor(7))).state, "inconclusive")
})

test("verify：code 非 0（含 200）不算成功；无信封裸对象不算成功", async () => {
  for (const body of [{ code: 200, data: { id: 7 } }, { code: "200", data: { id: 7 } }, { code: 0, success: false, data: { id: 7 } }, { code: null, success: true, data: { id: 7 } }, { id: 7, email: "x@example.com" }]) {
    const f = mockFetch({ "/auth/me": { status: 200, body } })
    const v = await verifyCandidate(f, jwtFor(7))
    assert.equal(v.state, "inconclusive", JSON.stringify(body))
  }
})

test("verify：HTTP 401 dead；403/5xx/其它非 2xx inconclusive", async () => {
  for (const [status, want] of [[401, "dead"], [403, "inconclusive"], [500, "inconclusive"], [502, "inconclusive"], [429, "inconclusive"], [302, "inconclusive"]]) {
    const f = mockFetch({ "/auth/me": { status, body: { code: status, message: "x" } } })
    const v = await verifyCandidate(f, jwtFor(7))
    assert.equal(v.state, want, `status=${status}`)
  }
})

test("verify：成功信封但 id 不可信 → inconclusive", async () => {
  for (const data of [{ email: "x@example.com" }, { id: 0 }, { id: -3 }, { id: "abc" }, { id: 1.5 }, null, "str"]) {
    const f = mockFetch({ "/auth/me": { status: 200, body: { code: 0, data } } })
    const v = await verifyCandidate(f, jwtFor(7))
    assert.equal(v.state, "inconclusive", JSON.stringify(data))
  }
})

test("verify：data 缺失不 fallback 到 payload 本身", async () => {
  const f = mockFetch({ "/auth/me": { status: 200, body: { code: 0, id: 7, email: "x@example.com" } } })
  const v = await verifyCandidate(f, jwtFor(7))
  assert.equal(v.state, "inconclusive")
})

test("verify：网络错误 → inconclusive/network", async () => {
  const f = mockFetch({ "/auth/me": new Error("ECONNRESET") })
  const v = await verifyCandidate(f, jwtFor(7))
  assert.equal(v.state, "inconclusive")
  assert.equal(v.reason, "network")
})

test("verify：外部 abort（请求前）抛 AbortError", async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  const f = mockFetch({ "/auth/me": meOk(7) })
  await assert.rejects(() => verifyCandidate(f, jwtFor(7), { signal: ctrl.signal }), (e) => e.name === "AbortError")
  assert.equal(f.calls.length, 0)
})

test("verify：abort 贯穿 body 读取（mock 不理会 signal 也能立刻中止）", async () => {
  const ctrl = new AbortController()
  const impl = async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) }) // body 永远挂起
  const p = verifyCandidate(impl, jwtFor(7), { signal: ctrl.signal, timeoutMs: 5000 })
  setTimeout(() => ctrl.abort(), 20)
  await assert.rejects(() => p, (e) => e.name === "AbortError")
})

test("verify：超时 → inconclusive/timeout（请求挂起与 body 挂起两种）", async () => {
  const hangFetch = () => new Promise(() => {})
  const v1 = await verifyCandidate(hangFetch, jwtFor(7), { timeoutMs: 30 })
  assert.equal(v1.state, "inconclusive")
  assert.equal(v1.reason, "timeout")
  const hangBody = async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) })
  const v2 = await verifyCandidate(hangBody, jwtFor(7), { timeoutMs: 30 })
  assert.equal(v2.state, "inconclusive")
  assert.equal(v2.reason, "timeout")
})

// ---------- importSiteSession ----------

test("import：单账号通过 → ok，带 uid/email/expires/refresh", async () => {
  const token = jwtFor(7)
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token, refresh: "r".repeat(40), userExtra: { balance: 3.5 } })
  const f = mockFetch({ "/auth/me": meOk(7, { email: "seven@example.com", balance: 3.5 }) })
  const out = await importSiteSession({ fetchImpl: f, dirs: [dir] })
  assert.equal(out.ok, true)
  assert.equal(out.access, token)
  assert.equal(out.uid, 7)
  assert.equal(out.email, "seven@example.com")
  assert.equal(out.balance, 3.5)
  assert.equal(out.refresh, "r".repeat(40))
  assert.ok(out.expires > Date.now())
  assert.equal(out.source, "browser")
  assert.equal(f.calls.length, 1) // 无 expectedKey 时不调 /keys
})

test("import：refresh 形状不合格不输出；绝不调 /auth/refresh", async () => {
  for (const refresh of ["short", "has space in the middle of token"]) {
    const dir = fixtureProfile({ uid: 7, email: "seven@example.com", refresh })
    const f = mockFetch({ "/auth/me": meOk(7) })
    const out = await importSiteSession({ fetchImpl: f, dirs: [dir] })
    assert.equal(out.ok, true)
    assert.equal(out.refresh, undefined, `refresh=${JSON.stringify(refresh)}`)
    assert.ok(f.calls.every((c) => !c.url.includes("/auth/refresh")))
  }
})

test("import：多账号无明确选择 → ambiguous_accounts，摘要只给掩码", async () => {
  const t7 = jwtFor(7), t8 = jwtFor(8)
  const d1 = fixtureProfile({ uid: 7, email: "seven@example.com", token: t7 })
  const d2 = fixtureProfile({ uid: 8, email: "eight@example.com", token: t8 })
  const f = mockFetch({ "/auth/me": ({ auth }) => meOk(auth === t7 ? 7 : 8, { email: auth === t7 ? "seven@example.com" : "eight@example.com" }) })
  const out = await importSiteSession({ fetchImpl: f, dirs: [d1, d2] })
  assert.equal(out.ok, false)
  assert.equal(out.reason, "ambiguous_accounts")
  assert.equal(out.access, undefined)
  assert.deepEqual(out.accounts.map((a) => a.uid).sort(), [7, 8])
  for (const a of out.accounts) assert.ok(a.email.includes("***"))
  const serialized = JSON.stringify(out)
  assert.ok(!serialized.includes("seven@example.com"))
  assert.ok(!serialized.includes(t7) && !serialized.includes(t8))
})

test("import：同账号多 profile 不算多账号", async () => {
  const d1 = fixtureProfile({ uid: 7, email: "seven@example.com" })
  const d2 = fixtureProfile({ uid: 7, email: "seven@example.com", token: makeJwt({ exp: futureExp(), sub: "7", jti: "other-profile" }) })
  const f = mockFetch({ "/auth/me": meOk(7) })
  const out = await importSiteSession({ fetchImpl: f, dirs: [d1, d2] })
  assert.equal(out.ok, true)
  assert.equal(out.uid, 7)
})

test("import：expectedUid 指认账号；不匹配绝不采纳别的账号", async () => {
  const t7 = jwtFor(7), t8 = jwtFor(8)
  const d1 = fixtureProfile({ uid: 7, email: "seven@example.com", token: t7 })
  const d2 = fixtureProfile({ uid: 8, email: "eight@example.com", token: t8 })
  const f = mockFetch({ "/auth/me": ({ auth }) => meOk(auth === t7 ? 7 : 8) })
  const out = await importSiteSession({ fetchImpl: f, dirs: [d1, d2], expectedUid: 8 })
  assert.equal(out.ok, true)
  assert.equal(out.uid, 8)
  assert.equal(out.access, t8)
  const miss = await importSiteSession({ fetchImpl: f, dirs: [d1, d2], expectedUid: 999 })
  assert.equal(miss.ok, false)
  assert.equal(miss.reason, "expected_account_not_found")
  assert.equal(miss.access, undefined)
})

test("import：expectedEmail 大小写不敏感指认账号", async () => {
  const t7 = jwtFor(7), t8 = jwtFor(8)
  const d1 = fixtureProfile({ uid: 7, email: "seven@example.com", token: t7 })
  const d2 = fixtureProfile({ uid: 8, email: "eight@example.com", token: t8 })
  const f = mockFetch({ "/auth/me": ({ auth }) => meOk(auth === t7 ? 7 : 8, { email: auth === t7 ? "seven@example.com" : "eight@example.com" }) })
  const out = await importSiteSession({ fetchImpl: f, dirs: [d1, d2], expectedEmail: "EIGHT@example.com" })
  assert.equal(out.ok, true)
  assert.equal(out.uid, 8)
})

test("import：expectedKey 经 GET /keys 验证归属后合并；绝不 POST 创建", async () => {
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com" })
  const key = "sk-test-abcdefghijklmnop"
  const f = mockFetch({ "/auth/me": meOk(7), "/keys": keysOk([{ id: 3, key, status: "active", group_id: 2 }]) })
  const out = await importSiteSession({ fetchImpl: f, dirs: [dir], expectedKey: key })
  assert.equal(out.ok, true)
  assert.equal(out.key, key)
  assert.equal(out.keyRecord.id, 3)
  const keysCall = f.calls.find((c) => c.url === `${API}/keys`)
  assert.equal(keysCall.method, "GET")
  assert.ok(f.calls.every((c) => c.method === "GET"))
})

test("import：expectedKey 不在该账号名下 → expected_key_not_found，绝不采纳", async () => {
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com" })
  const f = mockFetch({ "/auth/me": meOk(7), "/keys": keysOk([{ id: 3, key: "sk-other-key-value", status: "active" }]) })
  const out = await importSiteSession({ fetchImpl: f, dirs: [dir], expectedKey: "sk-mine-abcdefghijklmnop" })
  assert.equal(out.ok, false)
  assert.equal(out.reason, "expected_key_not_found")
  assert.equal(out.access, undefined)
})

test("import：expectedKey 可在多账号中指认主人", async () => {
  const t7 = jwtFor(7), t8 = jwtFor(8)
  const d1 = fixtureProfile({ uid: 7, email: "seven@example.com", token: t7 })
  const d2 = fixtureProfile({ uid: 8, email: "eight@example.com", token: t8 })
  const key = "sk-test-abcdefghijklmnop"
  const f = mockFetch({
    "/auth/me": ({ auth }) => meOk(auth === t7 ? 7 : 8),
    "/keys": ({ auth }) => keysOk(auth === t8 ? [{ id: 9, key, status: "active" }] : [{ id: 3, key: "sk-other" }]),
  })
  const out = await importSiteSession({ fetchImpl: f, dirs: [d1, d2], expectedKey: key })
  assert.equal(out.ok, true)
  assert.equal(out.uid, 8)
  assert.equal(out.access, t8)
  assert.equal(out.key, key)
})

test("import：/keys 401 → session_expired；5xx → site_unreachable；都不采纳", async () => {
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com" })
  for (const [status, reason] of [[401, "session_expired"], [503, "site_unreachable"]]) {
    const f = mockFetch({ "/auth/me": meOk(7), "/keys": { status, body: { code: status, message: "x" } } })
    const out = await importSiteSession({ fetchImpl: f, dirs: [dir], expectedKey: "sk-mine-abcdefghijklmnop" })
    assert.equal(out.ok, false)
    assert.equal(out.reason, reason)
    assert.equal(out.access, undefined)
  }
})

test("import：origin 非本站直接拒绝，零网络调用", async () => {
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com" })
  const f = mockFetch({})
  const out = await importSiteSession({ fetchImpl: f, dirs: [dir], origin: "https://other.example" })
  assert.equal(out.ok, false)
  assert.equal(out.reason, "origin_not_allowed")
  assert.equal(f.calls.length, 0)
})

test("import：无 fetch / 无候选 / 全部过期", async () => {
  assert.equal((await importSiteSession({})).reason, "no_fetch")
  const f = mockFetch({})
  const emptyDir = trackTemp(mkdtempSync(join(tmpdir(), "omniai-bs-empty-")))
  assert.equal((await importSiteSession({ fetchImpl: f, dirs: [emptyDir] })).reason, "no_browser_session")
  const expired = fixtureProfile({ uid: 7, email: "seven@example.com", token: makeJwt({ exp: Math.floor(Date.now() / 1000) - 10 }) })
  const out = await importSiteSession({ fetchImpl: f, dirs: [expired] })
  assert.equal(out.ok, false)
  assert.equal(out.reason, "session_expired")
  assert.equal(out.tried, 0)
  assert.equal(f.calls.length, 0)
})

test("import：401 候选淘汰后采用下一枚；5xx 不判死", async () => {
  const t7 = jwtFor(7), t8 = jwtFor(8)
  const dDead = fixtureProfile({ uid: 7, email: "seven@example.com", token: t7 })
  const dGood = fixtureProfile({ uid: 8, email: "eight@example.com", token: t8 })
  const f = mockFetch({ "/auth/me": ({ auth }) => auth === t7 ? { status: 401, body: { code: 401 } } : meOk(8) })
  const out = await importSiteSession({ fetchImpl: f, dirs: [dDead, dGood] })
  assert.equal(out.ok, true)
  assert.equal(out.uid, 8)

  const dFlaky = fixtureProfile({ uid: 9, email: "nine@example.com" })
  const f2 = mockFetch({ "/auth/me": { status: 503, body: { code: 503 } } })
  const out2 = await importSiteSession({ fetchImpl: f2, dirs: [dFlaky] })
  assert.equal(out2.ok, false)
  assert.equal(out2.reason, "site_unreachable")
})

test("import：外部 abort 抛 AbortError；失败结果不含 token/完整邮箱", async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  const token = jwtFor(7)
  const dir = fixtureProfile({ uid: 7, email: "seven@example.com", token })
  const f = mockFetch({ "/auth/me": meOk(7) })
  await assert.rejects(() => importSiteSession({ fetchImpl: f, dirs: [dir], signal: ctrl.signal }), (e) => e.name === "AbortError")

  const f2 = mockFetch({ "/auth/me": { status: 401, body: { code: "AUTH_UNAUTHORIZED", message: "bad" } } })
  const out = await importSiteSession({ fetchImpl: f2, dirs: [dir] })
  assert.equal(out.ok, false)
  const serialized = JSON.stringify(out)
  assert.ok(!serialized.includes(token))
  assert.ok(!serialized.includes("seven@example.com"))
})