// Real runner + protocol regressions. No network or host state; all files stay in tracked temp roots.
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCheckinRunner, stopAutoCheckin, accountKeyOf, lockKeyOf, statePath, readState, writeState, nextBeijingMidnight } from "../src/scheduler.mjs"
import { checkinStatus, claimCheckin, beijingDay } from "../src/checkin.mjs"
import { resetSessionManager } from "../src/session-manager.mjs"
import { OmniAIPlugin } from "../index.mjs"
import { createTools } from "../src/tools.mjs"

// 跟随真实时钟：插件内部的 runner 用 Date.now()，写死日期会让夹具与插件落在不同日桶，
// 跨过那一天后「三通道共享一次领取」会被误判成双发（2026-12-14 实测 2 !== 1）。
const NOW = Date.now()
const DAY = beijingDay(NOW)
const RESET = new Date(nextBeijingMidnight(NOW)).toISOString()
const dirs = []
function temp() { const dir = mkdtempSync(join(tmpdir(), "omniai-review-checkin-")); dirs.push(dir); return dir }
after(() => {
  stopAutoCheckin()
  resetSessionManager()
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true })
    assert.equal(existsSync(dir), false)
  }
})
const json = (data) => new Response(JSON.stringify({ code: 0, data }), { headers: { "content-type": "application/json" } })
const auth = (key = "fixture-review-key", uid = 7001) => ({ key, access: "fixture-session", ...(uid === null ? {} : { metadata: { uid } }) })
function fixture(directory = temp()) {
  const calls = { gets: 0, posts: 0 }
  // Intentionally stale forever: the local ledger, not a changing mock, must prevent duplicates.
  const fetchImpl = async (_url, init) => {
    if (init.method === "POST") {
      calls.posts++
      await new Promise((resolve) => setTimeout(resolve, 35))
      return json({ amount: 10, streak: 7, period_key: DAY, next_reset_at: RESET, message: "fixture claimed" })
    }
    calls.gets++
    return json({ enabled: true, checked_in: false, can_checkin: true, period_key: DAY, next_reset_at: RESET })
  }
  const runner = (record, extra = {}) => createCheckinRunner({ directory, now: () => NOW, getAuth: () => record, jwtStillValid: () => true, fetchImpl, status: checkinStatus, claim: claimCheckin, ...extra })
  return { calls, runner, directory, fetchImpl }
}

test("review sequential same-day repeat returns done without another GET/POST", async () => {
  const f = fixture()
  const r = f.runner(auth())
  assert.equal((await r.tick()).outcome, "claimed")
  const second = await r.tick()
  assert.equal(second.skipped, "not_due")
  assert.equal(second.outcome, "done")
  assert.deepEqual(f.calls, { gets: 1, posts: 1 })
})

for (const order of ["uid-first", "key-first"]) {
  test(`review shared-key ${order} runners with permanently pending status issue one POST`, async () => {
    const f = fixture()
    const withUid = auth()
    const withoutUid = auth("fixture-review-key", null)
    const records = order === "uid-first" ? [withUid, withoutUid] : [withoutUid, withUid]
    const results = await Promise.all(records.map((a, i) => f.runner(a, { scope: `review-${i}` }).tick()))
    assert.equal(f.calls.posts, 1)
    assert.equal(f.calls.gets, 1)
    assert.deepEqual(results.map((r) => r.outcome).sort(), ["claimed", "done"])
    const state = readState(statePath(f.directory))
    assert.equal(state[accountKeyOf(withUid)].lastClaimDay, DAY)
    assert.equal(state[lockKeyOf(withUid)].lastClaimDay, DAY)
    // A freshly constructed runner has no process-local completion cache.
    assert.equal((await f.runner(withoutUid).tick()).outcome, "done")
    assert.equal(f.calls.posts, 1)
  })
}

test("review claimed preserves streak, reset deadline and upstream message", async () => {
  const f = fixture()
  const out = await f.runner(auth()).tick()
  assert.equal(out.outcome, "claimed")
  assert.equal(out.credit, 10)
  assert.equal(out.streak, 7)
  assert.equal(out.until, RESET)
  assert.equal(out.periodKey, DAY)
  assert.equal(out.message, "fixture claimed")
})

test("review legacy uid-only completion migrates its stable key alias before a no-uid caller", async () => {
  const f = fixture()
  const record = auth()
  writeState(statePath(f.directory), { [accountKeyOf(record)]: { lastClaimDay: DAY, nextAttemptAt: Date.parse(RESET) } })
  assert.equal((await f.runner(record).tick()).outcome, "done")
  assert.equal((await f.runner(auth(record.key, null)).tick()).outcome, "done")
  assert.deepEqual(f.calls, { gets: 0, posts: 0 })
})

test("review distinct keys sharing a uid retain account-level mutual exclusion", async () => {
  const f = fixture()
  const outputs = await Promise.all([f.runner(auth("fixture-key-A")).tick(), f.runner(auth("fixture-key-B")).tick()])
  assert.equal(f.calls.posts, 1)
  assert.deepEqual(outputs.map((o) => o.outcome).sort(), ["claimed", "done"])
})

test("review stable credential backoff blocks changed record shape without reporting done", async () => {
  const f = fixture()
  const first = await f.runner(auth(), { status: async () => ({ outcome: "failed", message: "offline" }) }).tick()
  assert.equal(first.outcome, "failed")
  const second = await f.runner(auth("fixture-review-key", null)).tick()
  assert.equal(second.skipped, "not_due")
  assert.notEqual(second.outcome, "done")
  assert.deepEqual(f.calls, { gets: 0, posts: 0 })
})

test("review done status preserves contract fields without copying arbitrary secret fields", async () => {
  const f = fixture()
  const summary = { periodKey: DAY, nextResetAt: RESET, streak: 7, checkedIn: true }
  const out = await f.runner(auth(), { status: async () => ({ outcome: "done", streak: 7, until: RESET, message: "already claimed", summary, access: "must-not-copy" }) }).tick()
  assert.equal(out.streak, 7)
  assert.equal(out.until, RESET)
  assert.equal(out.message, "already claimed")
  assert.deepEqual(out.summary, summary)
  assert.equal(out.access, undefined)
  const raw = readFileSync(statePath(f.directory), "utf8")
  assert.equal(raw.includes("fixture-review-key"), false)
  assert.equal(raw.includes("fixture-session"), false)
  assert.equal(raw.includes("must-not-copy"), false)
})

test("review plugin tool/hook/scheduler share one claim under permanently pending status", async () => {
  const f = fixture()
  const record = auth()
  const plugin = await OmniAIPlugin({ getAuth: () => record }, { fetch: f.fetchImpl, checkinDirectory: f.directory })
  const runner = f.runner(record, { scope: "review-cross" })
  const [tool, hook, sch] = await Promise.all([
    plugin._internal.tools.omniai_checkin.execute({}, {}),
    plugin.auth.checkin(() => record, {}, {}),
    runner.tick(),
  ])
  assert.equal(f.calls.posts, 1, "tool/hook/scheduler 三通道并发领取 POST 应恰一次")
  assert.equal(f.calls.gets, 1, "共享账本应让后手不再发 status")
  assert.equal(tool.ok, true)
  assert.ok(["claimed", "done"].includes(tool.result?.outcome))
  assert.ok(["claimed", "done"].includes(hook?.outcome))
  assert.ok(["claimed", "done"].includes(sch?.outcome))
  const again = await plugin._internal.tools.omniai_checkin.execute({}, {})
  assert.equal(again.ok, true, "已领的工具结论必须是成功 done，而非失败")
  assert.equal(again.result?.outcome, "done")
  assert.equal(f.calls.posts, 1)
})

test("review plugin tool reports backoff honestly as non-success without requests", async () => {
  const f = fixture()
  const record = auth()
  writeState(statePath(f.directory), { [accountKeyOf(record)]: { lastOutcome: "failed", lastAttemptAt: Date.now(), nextAttemptAt: Date.now() + 3600_000 } })
  const plugin = await OmniAIPlugin({ getAuth: () => record }, { fetch: f.fetchImpl, checkinDirectory: f.directory })
  const out = await plugin._internal.tools.omniai_checkin.execute({}, {})
  assert.equal(out.ok, false, "退避窗口内不得把 skipped 包装成成功")
  assert.equal(out.result?.skipped, "not_due")
  assert.notEqual(out.result?.outcome, "done")
  assert.deepEqual(f.calls, { gets: 0, posts: 0 })
})

test("review standalone createTools without callback keeps direct claim contract", async () => {
  const calls = []
  const mutations = []
  const record = auth()
  const tools = createTools({
    fetchImpl: async (url, init) => { calls.push({ url: String(url), method: init.method }); return json({ amount: 3, streak: 7 }) },
    getAuth: async () => record,
    onMutation: async (m) => { mutations.push(m) },
  })
  const out = await tools.omniai_checkin.execute({}, {})
  assert.equal(out.ok, true)
  assert.equal(out.result?.outcome, "claimed")
  assert.deepEqual(calls, [{ url: "https://sub.omniai.cc/api/checkin", method: "POST" }])
  assert.deepEqual(mutations, [{ kind: "checkin", account: undefined }])
})

test("review plugin tool cancel detaches caller while shared core persists and invalidates usage", async () => {
  const directory = temp()
  const jwt = `t.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url")}.s`
  const record = { key: "fixture-tool-cancel", access: jwt, metadata: { uid: "tool-cancel" } }
  let reads = 0
  let entered, release
  const started = new Promise((resolve) => { entered = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes("/v1/usage")) {
      reads++
      return new Response(JSON.stringify({ object: "list", data: [{ id: "k", balance: 100 }] }), { headers: { "content-type": "application/json" } })
    }
    if (init.method === "POST") {
      entered()
      await gate
      return json({ amount: 2, streak: 7, period_key: DAY, next_reset_at: RESET })
    }
    return json({ enabled: true, checked_in: false, can_checkin: true, period_key: DAY, next_reset_at: RESET })
  }
  try {
    const plugin = await OmniAIPlugin({ getAuth: () => record }, { fetch: fetchImpl, checkinDirectory: directory })
    await plugin.auth.usage(() => record, {})
    const baseline = reads
    const ctrl = new AbortController()
    const toolP = plugin._internal.tools.omniai_checkin.execute({}, { abort: ctrl.signal })
    toolP.catch(() => {})
    await started
    ctrl.abort()
    await assert.rejects(toolP, { name: "AbortError" })
    release()
    const deadline = Date.now() + 2000
    for (;;) {
      if (readState(statePath(directory))[accountKeyOf(record)]?.lastOutcome === "claimed") break
      if (Date.now() >= deadline) throw new Error("取消后共享核心未落盘")
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await new Promise((resolve) => setImmediate(resolve))
    await plugin.auth.usage(() => record, {})
    assert.equal(reads, baseline + 1, "late claim success 必须失效旧额度缓存")
  } finally { release?.() }
})
