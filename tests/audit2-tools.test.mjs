// Independent audit of magpie-omniai 0.3.1 (tools.mjs / omniai-api.mjs / usage-key.mjs / index usage).
// Imports REAL source only; stub fetch; zero network / zero host writes / zero product edits.
// Each test asserts the CORRECT behavior, so it is RED on 0.3.1 and proves the defect.
//
// Confirmed high-impact bugs:
//   BUG-1 redeem double-submit / cross-reload: no persistent claim, no concurrency dedup,
//         ambiguous result lacks machine do_not_retry (AO1/AO2/AO5).
//   BUG-2 HTTP 200 + business code 5xx/408 envelope is classified as DEFINITIVE redeem failure
//         (readEnvelope uses res.status=200, redeem catch only inspects .status) -> double spend.
//   BUG-3 usage rider cancellation poisons the shared success cache AND the rider is not
//         immediately cancellable (entry.riderAbort is owner-level; AC8).
//   BUG-4 omniai_usage returns ok:true on empty / non-JSON 200 body (null payload bypasses every
//         guard) and reads res.text() OUTSIDE the 45s tool budget.
//   BUG-5 omniai_models never propagates ctx.abort to the catalog fetch (catalog.read has no
//         signal param); user cancellation is ignored up to the catalog's own 15s timeout.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTools } from "../src/tools.mjs"
import { createCatalogReader, parseModelsPayload } from "../src/catalog.mjs"
import { modelEntry } from "../src/provider.mjs"
import { OmniAIPlugin } from "../index.mjs"

// 持久 claim 必须落在隔离临时目录：缺省会写真实插件工作目录，跨运行互相拦截（测试必须隔离）。
const claimRoot = mkdtempSync(join(tmpdir(), "omniai-audit2-claims-"))
const claimCtx = { directory: claimRoot }
after(() => { try { rmSync(claimRoot, { recursive: true, force: true }) } catch { /* 已清 */ } })

const json = (data, status = 200) => new Response(JSON.stringify(data), { status })
const flush = () => new Promise((resolve) => setImmediate(resolve))
const jwtAuth = { type: "api", key: "sk-fixture-key", access: "jwt-fixture-access", refresh: "refresh-fixture", expires: Date.now() + 3600000 }
const keyAuth = { type: "api", key: "sk-fixture-key" }
const mkTools = (fetchImpl, extra = {}) => createTools({ fetchImpl, getAuth: () => jwtAuth, ...extra })

// ---------------------------------------------------------------- BUG-1
test("BUG-1a redeem: concurrent confirm:true must not double-POST the same code", async () => {
  let posts = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const t = mkTools(async (_url, init) => {
    if (init.method === "POST") { posts++; await gate; return json({ code: 0, data: { amount: 1 } }) }
    return json({ code: 0, data: { balance: 1, concurrency: 1 } })
  })
  const p1 = t.omniai_redeem.execute({ code: "CARD-1", confirm: true }, claimCtx)
  const p2 = t.omniai_redeem.execute({ code: "CARD-1", confirm: true }, claimCtx)
  await flush(); await flush()
  release()
  await Promise.all([p1, p2])
  // Correct: a claim/dedup gate lets exactly one POST through; the other is blocked.
  assert.equal(posts, 1)
})

test("BUG-1b redeem: a plugin reload must not re-POST an already-submitted code (persistent claim)", async () => {
  let posts = 0
  const fetchImpl = async (_url, init) => {
    if (init.method === "POST") { posts++; return json({ code: 500 }, 500) } // 5xx -> ambiguous
    return json({ code: 0, data: {} })
  }
  const inst1 = mkTools(fetchImpl)
  const out1 = await inst1.omniai_redeem.execute({ code: "CARD-2", confirm: true }, claimCtx)
  assert.equal(out1.ambiguous, true)
  // Simulate plugin reload: a brand-new createTools with no shared memory.
  const inst2 = mkTools(fetchImpl)
  await inst2.omniai_redeem.execute({ code: "CARD-2", confirm: true }, claimCtx)
  // Correct: a persistent (wx+fsync) claim survives reload and blocks the second POST.
  assert.equal(posts, 1)
})

test("BUG-1c redeem: ambiguous result must carry machine do_not_retry", async () => {
  const t = mkTools(async () => json({ code: 500 }, 500))
  const out = await t.omniai_redeem.execute({ code: "CARD-3", confirm: true }, claimCtx)
  assert.equal(out.ambiguous, true)
  assert.equal(out.do_not_retry, true)
})

// ---------------------------------------------------------------- BUG-2
test("BUG-2 redeem: HTTP 200 + business 5xx/408 envelope is result-UNKNOWN, not definitive failure", async () => {
  for (const code of [408, 500, 502, 503, 504]) {
    let posts = 0
    const t = mkTools(async (_url, init) => { if (init?.method === "POST") posts++; return json({ code, message: "internal" }, 200) })
    // 每个业务码用独立卡密：共用 CARD-4 时首个 408 留 pending，后续全被本地 claim 拦截，
    // readEnvelope/effectiveStatus 根本没跑（假绿）。并断言 POST 恰 1 次证明真打到上游。
    const out = await t.omniai_redeem.execute({ code: `CARD-4-${code}`, confirm: true }, claimCtx).then((v) => v, (e) => ({ thrown: e }))
    // Correct: a 200 envelope carrying a 5xx/408 business code means the write may have landed.
    assert.equal(out.ambiguous, true, `business code ${code} must stay ambiguous, got ${JSON.stringify(out)}`)
    assert.equal(out.ok, false)
    assert.equal(posts, 1, `business code ${code} 必须真发一次 POST（被本地 claim 拦截 = 覆盖盲区）`)
  }
})

// ---------------------------------------------------------------- BUG-3
test("BUG-3 usage: a rider cancel must not suppress the owner's success cache, and must cancel the rider promptly", async () => {
  let fetchCount = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const counting = await OmniAIPlugin({ client: {} }, {
    fetch: async (url) => {
      fetchCount++
      if (String(url).endsWith("/v1/usage")) { await gate; return json({ mode: "unrestricted", balance: 5, remaining: 5, unit: "USD" }) }
      return json({})
    },
  })
  counting._internal.resetUsageCache()
  const getAuth = async () => keyAuth
  const owner = counting.auth.usage(getAuth, {}, {})           // initiator, no signal
  await flush(); await flush()
  const riderCtrl = new AbortController()
  const rider = counting.auth.usage(getAuth, {}, { signal: riderCtrl.signal }) // joins inflight
  await flush(); await flush()
  riderCtrl.abort()
  await flush(); await flush()
  let riderSettled = false
  rider.then(() => { riderSettled = true }, () => { riderSettled = true })
  await flush()
  // Correct: the rider's own signal cancels its wait immediately (AC8).
  assert.equal(riderSettled, true, "rider must settle on its own abort without waiting for the owner")
  release()
  const ownerOut = await owner
  await rider
  assert.ok(!ownerOut.error, JSON.stringify(ownerOut))
  // Correct: owner success is cached regardless of a rider's cancel; next read is a cache hit.
  await counting.auth.usage(getAuth, {}, {})
  assert.equal(fetchCount, 1, "rider cancel must not poison the shared success cache")
})

// ---------------------------------------------------------------- BUG-4
test("BUG-4a omniai_usage: empty / non-JSON 200 body must NOT be a pseudo-success", async () => {
  for (const body of ["", "<html>login</html>", "{partial"]) {
    const t = createTools({ fetchImpl: async () => new Response(body, { status: 200 }), getAuth: () => keyAuth })
    // Correct: an unparseable body is invalid_response, never ok:true usage:{}.
    await assert.rejects(t.omniai_usage.execute({}), { code: "invalid_response" })
  }
})

test("BUG-4b omniai_usage: the 45s tool budget must cover the body read (200-then-hang)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const tools = createTools({
    fetchImpl: async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) }),
    getAuth: () => keyAuth,
  })
  const pending = tools.omniai_usage.execute({})
  let settled = false
  pending.then(() => { settled = true }, () => { settled = true })
  await flush()
  t.mock.timers.tick(46000)
  await flush()
  // Correct: timedFetch's consume must read the body inside the race so the deadline aborts it.
  assert.equal(settled, true, "body read must be bounded by the tool deadline")
})

// ---------------------------------------------------------------- BUG-5
test("BUG-5 omniai_models: ctx.abort must propagate to the catalog fetch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const ctrl = new AbortController()
  let fetchSignal
  const fetchImpl = (_url, init) => { fetchSignal = init.signal; return new Promise(() => {}) }
  const catalog = createCatalogReader({
    fetchImpl, endpoint: "https://sub.omniai.cc/v1/models",
    parse: (p) => parseModelsPayload(p, modelEntry), getHeaders: () => ({}),
  })
  const tools = createTools({ fetchImpl, getAuth: () => keyAuth, catalog })
  const pending = tools.omniai_models.execute({}, { abort: ctrl.signal })
  // 取消会以 AbortError 拒绝；先挂 catch 再 abort，避免断言前的未处理拒绝（产品行为正确）。
  pending.catch(() => {})
  try {
    await flush(); await flush()
    ctrl.abort()
    await flush()
    // Correct: the in-flight catalog fetch observes ctx.abort and aborts.
    assert.equal(fetchSignal.aborted, true, "ctx.abort must reach the catalog fetch signal")
  } finally {
    t.mock.timers.tick(15000) // let the catalog's own timeout settle the pending call
    await flush()
    await pending.catch(() => {})
  }
})