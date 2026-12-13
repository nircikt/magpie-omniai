import { test, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTools } from "../src/tools.mjs"
const json = (data, status = 200) => new Response(JSON.stringify(data), { status })
const auth = { type: "api", key: "sk-fixture-key", access: "jwt-fixture-access", refresh: "refresh-fixture", expires: Date.now() + 3600000 }
// 兑换 claim 是持久且按账号+卡密去重的；每个测试用独立目录，既不串扰也不污染真实工作目录。
const claimRoot = mkdtempSync(join(tmpdir(), "omniai-redeem-test-"))
let claimSeq = 0
after(() => { try { rmSync(claimRoot, { recursive: true, force: true }) } catch { /* 已清 */ } })
const tools = (fetchImpl, extra = {}) => {
  const directory = join(claimRoot, String(++claimSeq))
  const instance = createTools({ fetchImpl, getAuth: () => auth, ...extra })
  const redeem = instance.omniai_redeem
  instance.omniai_redeem = { ...redeem, execute: (args, ctx = {}) => redeem.execute(args, { directory, ...ctx }) }
  return instance
}

test("redeem: only strict confirm true permits POST; trimmed code retains case", async () => {
  const calls = [], events = []
  const t = tools(async (url, init) => {
    calls.push({ url, init })
    return json({ code: 0, data: init.method === "POST" ? { amount: 4, code: "MiXeD-card", message: "MiXeD-card", access_token: auth.access } : { balance: 0, concurrency: 2 } })
  }, { onMutation: (event) => events.push(event) })
  for (const confirm of [undefined, false, "true", 1, null]) {
    const out = await t.omniai_redeem.execute({ code: " MiXeD-card ", confirm })
    assert.equal(out.needConfirm, true)
  }
  assert.equal(calls.length, 0)
  const ctrl = new AbortController()
  const out = await t.omniai_redeem.execute({ code: " MiXeD-card ", confirm: true, account: "work" }, { abort: ctrl.signal })
  assert.deepEqual(JSON.parse(calls[0].init.body), { code: "MiXeD-card" })
  assert.equal(calls[0].url, "https://sub.omniai.cc/api/v1/redeem")
  assert.equal(calls[1].url, "https://sub.omniai.cc/api/v1/auth/me")
  assert.equal(calls[1].init.method, "GET")
  assert.ok(calls.every((c) => c.init.signal))
  assert.deepEqual(out, { ok: true, result: { amount: 4 }, balance: 0, concurrency: 2 })
  assert.deepEqual(events, [{ kind: "redeem", account: "work" }])
  assert.ok(!JSON.stringify(out).includes("MiXeD-card"))
})

test("redeem: server and gateway errors remain ambiguous without retry", async () => {
  for (const status of [408, 500, 502, 503, 504]) {
    let hits = 0
    const api = tools(async () => { hits++; return json({code:status}, status) })
    const result = await api.omniai_redeem.execute({code:'fixture-card',confirm:true})
    assert.equal(result.ambiguous, true)
    assert.equal(hits, 1)
  }
})

test("redeem: slow successful POST retains success before host deadline", async (t) => {
  t.mock.timers.enable({apis:['setTimeout','Date']})
  let hits = 0
  const api = tools(async (_url, init) => {
    hits++
    if (init.method === 'POST') { await new Promise(resolve => setTimeout(resolve, 40000)); return json({code:0,data:{amount:2}}) }
    return new Promise(() => {})
  })
  const pending = api.omniai_redeem.execute({code:'fixture-card',confirm:true})
  for (let i=0;i<20;i++) await Promise.resolve()
  t.mock.timers.tick(40000)
  for (let i=0;i<50;i++) await Promise.resolve()
  assert.equal(hits, 2)
  t.mock.timers.tick(8000)
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(result.degraded, true)
})

test("redeem: malformed codes reject before requests", async () => {
  let hits = 0
  const t = tools(async () => { hits++; return json({ code: 0 }) })
  for (const code of [undefined, null, 7, {}, [], "  ", "x".repeat(201)]) {
    await assert.rejects(t.omniai_redeem.execute({ code, confirm: true }), { code: "invalid_args" })
  }
  assert.equal(hits, 0)
})

test("redeem: network/body disconnect and timeout stay ambiguous with exactly one POST", async () => {
  for (const failure of ["network", "timeout", "body", "malformed"]) {
    let hits = 0, mutations = 0
    const t = tools(async () => {
      hits++
      if (failure === "body") return { ok: true, status: 200, text: async () => { throw new Error("disconnect MiXeD-card") } }
      if (failure === "malformed") return new Response("{partial")
      throw Object.assign(new Error("network MiXeD-card " + auth.access), { name: failure === "timeout" ? "TimeoutError" : "Error" })
    }, { onMutation: () => mutations++ })
    const out = await t.omniai_redeem.execute({ code: "MiXeD-card", confirm: true })
    assert.equal(out.ok, false)
    assert.equal(out.ambiguous, true)
    assert.match(out.message, /omniai_redeem_history/)
    assert.equal(hits, 1)
    assert.equal(mutations, 0)
    assert.ok(!JSON.stringify(out).includes("MiXeD-card"))
    assert.ok(!JSON.stringify(out).includes(auth.access))
  }
})

test("redeem: actual request deadline aborts one hung POST without retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let hits = 0, signal
  const api = tools(async (_url, init) => { hits++; signal = init.signal; return new Promise(() => {}) })
  const pending = api.omniai_redeem.execute({ code: "MiXeD-card", confirm: true })
  for (let i = 0; i < 12; i++) await Promise.resolve()
  assert.equal(hits, 1)
  t.mock.timers.tick(45000)
  const out = await pending
  assert.equal(out.ambiguous, true)
  assert.equal(signal.aborted, true)
  assert.equal(hits, 1)
})

test("redeem: observed success survives cancellation before GET and callback failure", async () => {
  const ctrl = new AbortController()
  let hits = 0
  const api = tools(async () => { hits++; return json({ code: 0, data: { amount: 1 } }) }, { onMutation: () => { ctrl.abort(); throw new Error(auth.access) } })
  const out = await api.omniai_redeem.execute({ code: "MiXeD-card", confirm: true }, { abort: ctrl.signal })
  assert.equal(out.ok, true)
  assert.equal(out.degraded, true)
  assert.equal(out.errors.length, 2)
  assert.equal(hits, 1)
  assert.ok(!JSON.stringify(out).includes(auth.access))
})

test("redeem: error envelopes reject or stay ambiguous with zero mutation, no retry and no code echo", async () => {
  // 明确终局 4xx → redeem_failed 释放可重试；200 信封无明确失败类别（success:false / 矛盾 code:0 / 坏形状）
  // 对非幂等写是结果未知 → ambiguous + do_not_retry 保留 claim，绝不判终局放行重提（第三轮 BUG-4）。
  for (const body of [{ code: 400 }, { code: 0, success: false }, { code: 0, ok: false }, { code: 0, error: { message: "failed" } }, { success: false }, []]) {
    let hits = 0, mutations = 0
    const t = tools(async () => { hits++; return json({ ...body, message: "MiXeD-card " + auth.access }) }, { onMutation: () => mutations++ })
    const out = await t.omniai_redeem.execute({ code: "MiXeD-card", confirm: true }).then((v) => ({ value: v }), (e) => ({ error: e }))
    if (body.code === 400) {
      assert.equal(out.error?.code, "redeem_failed")
      assert.ok(!out.error.message.includes("MiXeD-card"))
    } else {
      assert.equal(out.value?.ambiguous, true, JSON.stringify(out))
      assert.equal(out.value?.do_not_retry, true)
      assert.ok(!JSON.stringify(out.value).includes("MiXeD-card"))
    }
    assert.equal(hits, 1)
    assert.equal(mutations, 0)
  }
})

test("redeem: failed or cancelled post-success balance refresh never overturns success", async () => {
  for (const mode of ["network", "envelope", "missing", "cancel"]) {
    let hits = 0, mutations = 0
    const ctrl = new AbortController()
    const t = tools(async (_url, init) => {
      hits++
      if (init.method === "POST") {
        if (mode === "cancel") ctrl.abort()
        return json({ code: 0, data: { amount: 5 } })
      }
      if (mode === "network") throw new Error(auth.access)
      return json(mode === "envelope" ? { code: 500, message: auth.access } : { code: 0, data: {} })
    }, { onMutation: () => mutations++ })
    const out = await t.omniai_redeem.execute({ code: "MiXeD-card", confirm: true }, { abort: ctrl.signal })
    // Cancellation before the successful response is observed remains ambiguous.
    if (mode === "cancel") { assert.equal(out.ambiguous, true); continue }
    assert.equal(out.ok, true)
    assert.equal(out.degraded, true)
    assert.ok(out.errors.length)
    assert.equal(mutations, 1)
    assert.equal(hits, 2)
    assert.ok(!JSON.stringify(out).includes(auth.access))
  }
})

test("tools: pre-abort makes zero requests and account errors are preserved", async () => {
  let hits = 0
  const ctrl = new AbortController(); ctrl.abort()
  const t = tools(async () => { hits++; return json({ code: 0 }) })
  for (const [name, args] of [["omniai_redeem", { code: "x", confirm: true }], ["omniai_redeem_history", {}], ["omniai_checkin", {}], ["omniai_checkin_status", {}]]) {
    await assert.rejects(t[name].execute(args, { abort: ctrl.signal }), { name: "AbortError" })
  }
  assert.equal(hits, 0)
  const seen = []
  const t2 = tools(async () => json({ code: 0, data: [] }), { getAuth: (account, ctx) => { seen.push([account, ctx.directory]); if (!account) throw Object.assign(new Error("select account"), { code: "account_ambiguous" }); return auth } })
  await assert.rejects(t2.omniai_redeem_history.execute({}), { code: "account_ambiguous" })
  await t2.omniai_redeem_history.execute({ account: "work" }, { directory: "fixture" })
  assert.deepEqual(seen[1], ["work", "fixture"])
  assert.ok(Object.values(t2).every((tool) => tool.args.properties.account))
})

test("history: bounded pagination, defaults, redaction and malformed arguments", async () => {
  const calls = []
  const t = tools(async (url) => { calls.push(url); return json({ code: 0, data: { total: 2, items: [{ id: 1, code: "hidden-card", message: "hidden-card", status: "used", amount: 3, key: auth.key }, { id: 2, type: "hidden-card", status: "hidden-card" }] } }) })
  const out = await t.omniai_redeem_history.execute({})
  assert.equal(calls[0], "https://sub.omniai.cc/api/v1/redeem/history?page=1&page_size=20")
  assert.deepEqual(out.history, [{ id: 1, status: "used", amount: 3 }, { id: 2 }])
  assert.ok(!JSON.stringify(out).includes("hidden-card"))
  assert.equal((await t.omniai_redeem_history.execute({ page: 10000, page_size: 1 })).count, 1)
  // null/空串回落默认（第四轮 R4-T9）：Number(null)=0 陷阱不得把缺省参数判成非法。
  const defaulted = await t.omniai_redeem_history.execute({ page: null, page_size: "" })
  assert.equal(defaulted.ok, true)
  assert.equal(defaulted.page, 1)
  assert.equal(defaulted.page_size, 20)
  const before = calls.length
  for (const args of [null, [], { page: "1" }, { page: 0 }, { page: 10001 }, { page: 1.2 }, { page: NaN }, { page_size: 0 }, { page_size: 101 }, { page_size: "20" }, { extra: 1 }, { account: {} }]) {
    await assert.rejects(t.omniai_redeem_history.execute(args), { code: "invalid_args" })
  }
  assert.equal(calls.length, before)
  const malformed = await tools(async () => json({ code: 0, data: {} })).omniai_redeem_history.execute({})
  assert.equal(malformed.degraded, true)
  assert.equal(malformed.ok, false)
})

test("checkin: month validates and forwards, successful mutation invalidates once", async () => {
  const calls = [], events = []
  const t = tools(async (url, init) => {
    calls.push({ url, init })
    return json({ code: 0, data: init.method === "GET" ? { month: "2026-11", checked_in: false, can_checkin: true, month_count: 2 } : { amount: 1 } })
  }, { onMutation: (event) => events.push(event) })
  const out = await t.omniai_checkin_status.execute({ month: "2026-11" })
  assert.equal(out.ok, true)
  assert.equal(out.status.summary.month, "2026-11")
  assert.equal(calls[0].url, "https://sub.omniai.cc/api/checkin/status?month=2026-11")
  for (const month of ["2026-13", "2026-00", "2026-1", null, 202611]) await assert.rejects(t.omniai_checkin_status.execute({ month }), { code: "invalid_args" })
  const claim = await t.omniai_checkin.execute({})
  assert.equal(claim.ok, true)
  assert.deepEqual(events, [{ kind: "checkin", account: undefined }])
  assert.equal(calls[1].init.method, "POST")
})

test("checkin: failed envelopes never advertise success or invalidate cache", async () => {
  let mutated = 0
  const t = tools(async () => json({ code: 400, message: "fixture failure" }), { onMutation: () => mutated++ })
  assert.equal((await t.omniai_checkin.execute({})).ok, false)
  assert.equal((await t.omniai_checkin_status.execute({})).ok, false)
  assert.equal(mutated, 0)
})
