// 第四轮工具面回归（R4-T1…T14，T11 归 auth 侧 jwtUsable）：
// 每条都对应一条实测确证缺陷，修复前全红、修复后全绿。
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTools } from "../src/tools.mjs"
import { login } from "../src/omniai-api.mjs"

const json = (data, status = 200) => new Response(JSON.stringify(data), { status })
const root = mkdtempSync(join(tmpdir(), "omniai-audit5-tools-"))
let seq = 0
after(() => { try { rmSync(root, { recursive: true, force: true }) } catch { /* 已清 */ } })
const dir = () => join(root, String(++seq))
const auth = { type: "api", key: "sk-audit5-fixture", access: "jwt-audit5", refresh: "refresh-audit5", expires: Date.now() + 3600_000 }
const tools = (fetchImpl, extra = {}) => {
  const directory = dir()
  const instance = createTools({ fetchImpl, getAuth: () => auth, claimDirectory: directory, ...extra })
  const wrap = (name) => {
    const tool = instance[name]
    instance[name] = { ...tool, execute: (args, ctx = {}) => tool.execute(args, { directory, ...ctx }) }
  }
  for (const name of ["omniai_redeem", "omniai_redeem_history"]) wrap(name)
  return instance
}

test("R4-T1: 裸 /v1/usage（无 code/success 信封）HTTP200 即数据，不得判失败", async () => {
  const plain = { mode: "unrestricted", isValid: true, planName: "Pro", balance: 1601.76, remaining: 1601.76, unit: "USD", quota: { limit: 0, used: 0, remaining: 0 }, rate_limits: [], expires_at: null, days_until_expiry: null }
  const t = tools(async () => json(plain))
  const out = await t.omniai_usage.execute({}, {})
  assert.equal(out.ok, true)
  assert.equal(out.usage.balance, 1601.76)
  const full = await t.omniai_usage.execute({ detail: true }, {})
  assert.equal(full.usage.mode, "unrestricted")
  assert.equal(full.usage.isValid, true)
  // 信封路径不变：{code:0,data} 仍取 data；失败信封仍按业务码上抛。
  const enveloped = await tools(async () => json({ code: 0, data: { balance: 12.5 } })).omniai_usage.execute({}, {})
  assert.deepEqual(enveloped, { ok: true, usage: { balance: 12.5 } })
  await assert.rejects(tools(async () => json({ code: 401, message: "登录已失效" })).omniai_usage.execute({}, {}), { code: "session_expired" })
})

test("R4-T2: 对象型 message 不得退化成 [object Object]（工具与 API 客户端两处）", async () => {
  const payload = { code: 400, message: { detail: "卡密已被使用", hint: "请查兑换记录" } }
  const t = tools(async () => json(payload))
  const err = await t.omniai_announcements.execute({}, {}).then(() => null, (e) => e)
  assert.ok(err, "失败信封必须上抛")
  assert.ok(!String(err.message).includes("[object Object]"), err.message)
  assert.match(err.message, /卡密已被使用/)
  const apiErr = await login(async () => json(payload), { email: "a@b.c", password: "x" }).then(() => null, (e) => e)
  assert.ok(apiErr)
  assert.ok(!String(apiErr.message).includes("[object Object]"), apiErr.message)
  assert.match(apiErr.message, /卡密已被使用/)
})

test("R4-T3/T4: key_update 手工校验 + 严格 confirm 闸，非法参数零请求", async () => {
  const calls = []
  const t = tools(async (url, init) => { calls.push([url, init.method]); return json({ code: 0, data: { ok: true } }) })
  const bad = [
    { id: null, name: "n" }, { id: "", name: "n" }, { id: "   ", name: "n" },
    { id: true, name: "n" }, { id: {}, name: "n" }, { id: [], name: "n" },
    { id: 7, name: {} }, { id: 7, name: "" }, { id: 7, group_id: {} },
  ]
  for (const args of bad) {
    await assert.rejects(t.omniai_key_update.execute({ ...args, confirm: true }, {}), { code: "invalid_args" }, JSON.stringify(args))
  }
  assert.equal(calls.length, 0)
  const unconfirmed = await t.omniai_key_update.execute({ id: 7, name: "renamed" }, {})
  assert.equal(unconfirmed.needConfirm, true)
  assert.equal(unconfirmed.ok, false)
  assert.equal(calls.length, 0)
  const ok = await t.omniai_key_update.execute({ id: 7, name: "renamed", confirm: true }, {})
  assert.equal(ok.ok, true)
  assert.deepEqual(calls, [["https://sub.omniai.cc/api/v1/keys/7", "PUT"]])
})

test("R4-T5: 同账号 uid 有/无两种形状共享 claim，同卡密只发一次 POST", async () => {
  const directory = dir()
  let posts = 0
  const fetchImpl = async (url, init = {}) => {
    if (init.method === "POST") { posts++; return json({ code: 0, data: { amount: 4 } }) }
    return json({ code: 0, data: { balance: 1, concurrency: 2 } })
  }
  const withUid = { ...auth, uid: "42" }
  const noUid = { ...auth }
  const a = createTools({ fetchImpl, getAuth: () => withUid, claimDirectory: directory })
  const b = createTools({ fetchImpl, getAuth: () => noUid, claimDirectory: directory })
  const first = await a.omniai_redeem.execute({ code: "SAME-CARD", confirm: true }, { directory })
  assert.equal(first.ok, true)
  const second = await b.omniai_redeem.execute({ code: "SAME-CARD", confirm: true }, { directory })
  assert.equal(second.ok, false)
  assert.equal(second.do_not_retry, true)
  assert.equal(posts, 1)
})

test("R4-T6: data:null / 形状漂移一律 degraded，不伪装空成功", async () => {
  const nullData = async () => json({ code: 0, data: null })
  for (const [name, stage] of [["omniai_usage", "usage"], ["omniai_announcements", "announcements"], ["omniai_key_list", "keys"], ["omniai_points_summary", "points"]]) {
    const out = await tools(nullData)[name].execute({}, {})
    assert.equal(out.ok, false, name)
    assert.equal(out.degraded, true, name)
    assert.equal(out.errors[0].stage, stage, name)
    assert.equal(out.errors[0].code, "invalid_shape", name)
  }
})

test("R4-T7/T9: total 数字串保留；page/page_size 的 null 与空串回落默认", async () => {
  const t = tools(async () => json({ code: 0, data: { total: "21", items: [{ id: 1, status: "used" }] } }))
  const out = await t.omniai_redeem_history.execute({}, {})
  assert.equal(out.total, 21)
  const defaults = await t.omniai_redeem_history.execute({ page: null, page_size: "" }, {})
  assert.equal(defaults.page, 1)
  assert.equal(defaults.page_size, 20)
  const missing = await tools(async () => json({ code: 0, data: { items: [] } })).omniai_redeem_history.execute({}, {})
  assert.equal(Object.hasOwn(missing, "total"), false)
})

test("R4-T8: compact 只剥真凭据，tokens/token_balance/tokens_used 等计数必须保留", async () => {
  const payload = { code: 0, data: { points: 3, tokens: 1200, tokens_used: 40, token_balance: 1160, access_token: "jwt-audit5", api_key: "sk-audit5-fixture" } }
  const out = await tools(async () => json(payload)).omniai_points_summary.execute({}, {})
  assert.equal(out.ok, true)
  assert.deepEqual(out.summary, { points: 3, tokens: 1200, tokens_used: 40, token_balance: 1160 })
})

test("R4-T10: 无 catalog 时 omniai_models 给明确错误码，不是裸 TypeError", async () => {
  const t = createTools({ fetchImpl: async () => json({ data: [] }), getAuth: () => auth })
  const err = await t.omniai_models.execute({}, {}).then(() => null, (e) => e)
  assert.ok(err)
  assert.equal(err.code, "catalog_unavailable")
})

test("R4-T12: 超大响应体有界拒绝并 cancel，不整块缓冲 8MiB", async () => {
  let cancelled = false
  const big = "x".repeat(8 * 1024 * 1024)
  const stream = new ReadableStream({
    start(controller) {
      const bytes = new TextEncoder().encode(`{"code":0,"data":{"blob":"${big}"}}`)
      for (let i = 0; i < bytes.length; i += 65536) controller.enqueue(bytes.subarray(i, i + 65536))
      controller.close()
    },
    cancel() { cancelled = true },
  })
  const t = tools(async () => new Response(stream, { status: 200, headers: { "content-type": "application/json" } }))
  const err = await t.omniai_usage.execute({}, {}).then(() => null, (e) => e)
  assert.ok(err, "超限必须报错而不是静默截断")
  assert.equal(err.code, "response_too_large")
  assert.equal(cancelled, true)
})

test("R4-T13: 兑换 401 保留 session_expired，且错误文案不回显卡密", async () => {
  const t = tools(async (url, init = {}) => {
    if (init.method === "POST") return json({ code: "UNAUTHORIZED", message: "登录已失效：SAME-CARD-401" }, 401)
    return json({ code: 0, data: {} })
  })
  const err = await t.omniai_redeem.execute({ code: "SAME-CARD-401", confirm: true }, {}).then(() => null, (e) => e)
  assert.ok(err)
  assert.equal(err.status, 401)
  assert.equal(err.code, "session_expired")
  assert.ok(!String(err.message).includes("SAME-CARD-401"), err.message)
})

test("R4-T14: 兑换记录超时映射 504、401 保留 session_expired", async () => {
  const timeoutTools = tools(async () => { throw Object.assign(new Error("站点请求超时"), { code: "timeout" }) })
  const err = await timeoutTools.omniai_redeem_history.execute({}, {}).then(() => null, (e) => e)
  assert.ok(err)
  assert.equal(err.status, 504)
  assert.equal(err.code, "history_timeout")
  const expired = await tools(async () => json({ code: "TOKEN_EXPIRED", message: "登录已过期" }, 401)).omniai_redeem_history.execute({}, {}).then(() => null, (e) => e)
  assert.equal(expired.status, 401)
  assert.equal(expired.code, "session_expired")
})