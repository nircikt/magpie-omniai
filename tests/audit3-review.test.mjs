// audit3-review —— 独立复审（final-review 子代理）确证缺陷的回归门。
// 全部 import 真实源码；stub fetch / 临时目录，零外网、零宿主写回。
//   R1 兑换已派发后取消：claim 必须保留（pending），同码二调本地拦截，POST 恰 1 次。
//   R2 兑换 claim 身份：同一解析账号经 account 省略/槽位别名/邮箱别名不得分裂出多份 claim。
//   R3 catalog 发起方取消不得 error 掉无 signal 的搭车方（AC8 引用计数）。
//   R4 catalog 15s 超时走失败路径 → stale last-good，不得当用户取消重抛 AbortError。
//   R5 收养链跟随：R0→R1→R2 后新进程持 R0 必须追到链尖 R2，绝不重消费死票 R0（P1）。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTools } from "../src/tools.mjs"
import { createCatalogReader, parseModelsPayload, isStaleCatalog } from "../src/catalog.mjs"
import { modelEntry } from "../src/provider.mjs"
import { createSessionManager, resetSessionManager } from "../src/session-manager.mjs"

const tmp = () => mkdtempSync(join(tmpdir(), "omniai-audit3-"))
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })
const flush = () => new Promise((r) => setImmediate(r))
const jwtAuth = { type: "api", key: "sk-fixture-key", access: "jwt-fixture-access", refresh: "refresh-fixture", expires: Date.now() + 3600000 }
const parse = (p) => parseModelsPayload(p, modelEntry)
const rows = (data) => json({ object: "list", data })

test("R1 redeem: cancel AFTER the POST was dispatched keeps the claim; second call is locally blocked", async () => {
  const directory = tmp()
  try {
    let posts = 0
    let dispatched
    const started = new Promise((r) => { dispatched = r })
    const ctrl = new AbortController()
    const tools = createTools({
      fetchImpl: (_url, init) => {
        if (init?.method === "POST") {
          posts++
          dispatched()
          // 请求已派发但响应永不回来：模拟在途用户取消。
          return new Promise((_res, rej) => {
            init.signal?.addEventListener("abort", () => rej(Object.assign(new Error("cancelled"), { name: "AbortError" })), { once: true })
          })
        }
        return json({ code: 0, data: {} })
      },
      getAuth: () => jwtAuth,
    })
    const p1 = tools.omniai_redeem.execute({ code: "R1-CARD", confirm: true }, { directory, abort: ctrl.signal })
    p1.catch(() => {})
    await started
    ctrl.abort()
    const out1 = await p1.then((v) => v, (e) => ({ thrown: e }))
    // 已派发后取消 = 结果未知：必须 ambiguous + do_not_retry，claim 保留。
    assert.equal(out1.ambiguous, true, `in-flight cancel must stay ambiguous, got ${JSON.stringify(out1)}`)
    assert.equal(out1.do_not_retry, true)
    const out2 = await tools.omniai_redeem.execute({ code: "R1-CARD", confirm: true }, { directory })
    assert.equal(out2.ok, false)
    assert.equal(out2.do_not_retry, true)
    assert.equal(posts, 1, `同码第二次调用必须被本地 claim 拦截（posts=${posts}）`)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("R2 redeem: account aliases of the SAME resolved account share one claim (one POST)", async () => {
  const directory = tmp()
  try {
    let posts = 0
    const tools = createTools({
      fetchImpl: (_url, init) => {
        if (init?.method === "POST") { posts++; return json({ code: 500, message: "unknown" }, 200) }
        return json({ code: 0, data: {} })
      },
      getAuth: () => ({ ...jwtAuth, uid: "77", accountId: "fixture@example.invalid", metadata: { uid: "77", email: "fixture@example.invalid" } }),
    })
    for (const account of [undefined, "omniai#fixture", "fixture@example.invalid"]) {
      const out = await tools.omniai_redeem.execute({ code: "R2-CARD", confirm: true, ...(account ? { account } : {}) }, { directory })
      assert.equal(out.ambiguous, true)
      assert.equal(out.do_not_retry, true)
    }
    assert.equal(posts, 1, `别名分裂 claim：POST 累计 ${posts} 次（应恰 1 次，其余本地拦截）`)
    // R4-T5 起 claim 按身份镜像落盘；复审 R4-1 再加邮箱镜像 → uid 键 + key 键 + email 键三份。
    // 同一账号形状漂移（uid 有/无、email-only）必须共享同一镜像组，别名只影响镜像子集不影响份数。
    const files = readdirSync(join(directory, "omniai-redeem-claims"))
    assert.equal(files.length, 3, `claim 镜像应恰 3 份（uid 键 + key 键 + email 键），实际 ${files.length}`)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("R3 catalog: owner cancel must not abort the shared fetch while a signal-less rider waits", async () => {
  const reader = createCatalogReader({
    fetchImpl: async (_url, init) => {
      await new Promise((r) => setTimeout(r, 60))
      if (init.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" })
      return rows([{ id: "gpt-6-astra" }])
    },
    endpoint: "https://sub.omniai.cc/v1/models", parse,
  })
  const tok = "sk-audit3-rider-0001"
  const owner = new AbortController()
  const pOwner = reader.read(tok, { signal: owner.signal })
  pOwner.catch(() => {})
  const pRider = reader.read(tok) // 无 signal 搭车方
  await flush()
  owner.abort()
  await assert.rejects(pOwner, { name: "AbortError" })
  const models = await pRider
  assert.ok(models["gpt-6-astra"], "发起方取消把无 signal 搭车方一起 error 掉（共享 fetch 带了发起方 signal）")
})

test("R4 catalog: 15s timeout falls back to stale last-good, not AbortError", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let hang = false
  const reader = createCatalogReader({
    fetchImpl: async () => {
      if (hang) return new Promise(() => {})
      return rows([{ id: "gpt-6-astra" }])
    },
    endpoint: "https://sub.omniai.cc/v1/models", parse,
  })
  const tok = "sk-audit3-timeout-0001"
  const seed = await reader.read(tok)
  assert.ok(seed["gpt-6-astra"])
  hang = true
  const pending = reader.read(tok, { force: true })
  pending.catch(() => {})
  await flush(); await flush()
  t.mock.timers.tick(15_000)
  await flush()
  const out = await pending.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }))
  assert.equal(out.ok, true, `超时被当用户取消重抛：${out.e?.name}（应回 stale last-good）`)
  assert.ok(out.v["gpt-6-astra"])
  assert.equal(isStaleCatalog(out.v), true)
})

test("R5 session: adoption must follow the rotation chain to its tip (R0 -> R1 -> R2)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  resetSessionManager()
  const directory = tmp()
  try {
    const identity = { key: "fixture-key", accountId: "fixture@example.invalid", metadata: { uid: "42", email: "fixture@example.invalid" } }
    const record = (access, refresh, expires) => ({ type: "oauth", ...identity, access, refresh, expires })
    const calls = []
    const refreshFn = async (_fetch, refresh) => {
      calls.push(refresh)
      if (refresh === "R0") return { access: "A1", refresh: "R1", expires: Date.now() + 3600_000 }
      if (refresh === "R1") return { access: "A2", refresh: "R2", expires: Date.now() + 3600_000 }
      throw Object.assign(new Error("invalid_grant: dead refresh consumed"), { code: "invalid_grant" })
    }
    const mk = () => createSessionManager({ directory, readAuth: async () => null, persist: async () => true, refreshFn })
    // 进程 A：R0→R1，随后时钟前进 2h（R1 access 过期）再 R1→R2。
    const a1 = await mk().ensure(record("A0", "R0", 1), { scope: "slotA" })
    assert.equal(a1.refresh, "R1")
    t.mock.timers.tick(2 * 3600_000)
    const a2 = await mk().ensure(record("A1", "R1", 1), { scope: "slotA" })
    assert.equal(a2.refresh, "R2")
    // 新进程 B 仍持死票 R0：必须沿索引链追到 R2 收养，绝不 POST R0。
    resetSessionManager()
    const b = await mk().ensure(record("A0", "R0", 1), { scope: "slotB" })
    assert.equal(b.access, "A2", `B 未追到链尖（access=${b.access}）`)
    assert.equal(b.refresh, "R2")
    assert.deepEqual(calls, ["R0", "R1"], `死票被重消费：calls=${JSON.stringify(calls)}`)
  } finally {
    resetSessionManager()
    rmSync(directory, { recursive: true, force: true })
  }
})

test("R5b session: expired chain tip + stale slot readAuth must re-key, not deadlock", { timeout: 8000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  resetSessionManager()
  const directory = tmp()
  try {
    const identity = { key: "fixture-key", accountId: "fixture@example.invalid", metadata: { uid: "42", email: "fixture@example.invalid" } }
    const record = (access, refresh, expires) => ({ type: "oauth", ...identity, access, refresh, expires })
    const calls = []
    const refreshFn = async (_fetch, refresh) => {
      calls.push(refresh)
      if (refresh === "R0") return { access: "A1", refresh: "R1", expires: Date.now() + 3600_000 }
      if (refresh === "R1") return { access: "A2", refresh: "R2", expires: Date.now() + 3600_000 }
      if (refresh === "R2") return { access: "A3", refresh: "R3", expires: Date.now() + 3600_000 }
      throw Object.assign(new Error("invalid_grant: dead refresh consumed"), { code: "invalid_grant" })
    }
    // B 槽宿主记录永远停在 R0（readAuth 返回旧槽快照，不是 null）。
    const mk = (readAuth) => createSessionManager({ directory, readAuth, persist: async () => true, refreshFn })
    const a1 = await mk(async () => null).ensure(record("A0", "R0", 1), { scope: "slotA" })
    assert.equal(a1.refresh, "R1")
    t.mock.timers.tick(2 * 3600_000)
    const a2 = await mk(async () => null).ensure(record("A1", "R1", 1), { scope: "slotA" })
    assert.equal(a2.refresh, "R2")
    t.mock.timers.tick(2 * 3600_000)   // R2 access 也过期，链尖不新鲜
    resetSessionManager()
    const staleSlot = async () => record("A0", "R0", 1)
    const b = await mk(staleSlot).ensure(record("A0", "R0", 1), { scope: "slotB" })
    // 链尖 R2 的 refresh 仍活：必须以 R2 续期（不得回退消费 R0，不得死锁）。
    assert.equal(b.refresh, "R3")
    assert.deepEqual(calls, ["R0", "R1", "R2"], `calls=${JSON.stringify(calls)}（R0 重消费或死锁）`)
  } finally {
    resetSessionManager()
    rmSync(directory, { recursive: true, force: true })
  }
})

test("R3b catalog: a fresh caller right after all-cancel must not join the aborted entry", async () => {
  let calls = 0
  let started
  const gate = new Promise((r) => { started = r })
  const reader = createCatalogReader({
    fetchImpl: async (_url, init) => {
      calls++
      started()
      await new Promise((r) => setTimeout(r, 40))
      if (init.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" })
      return rows([{ id: "gpt-6-astra" }])
    },
    endpoint: "https://sub.omniai.cc/v1/models", parse,
  })
  const tok = "sk-audit3-poison-0001"
  const ctrl = new AbortController()
  const p1 = reader.read(tok, { signal: ctrl.signal })
  p1.catch(() => {})
  await gate
  ctrl.abort()
  await assert.rejects(p1, { name: "AbortError" })
  // 紧随其后的无取消新调用：不得加入已 abort 的旧 entry（旧 entry 必须按身份摘掉）。
  const p2 = reader.read(tok)
  const models = await p2
  assert.ok(models["gpt-6-astra"], "全取消后的新调用被旧取消毒化")
  assert.equal(calls, 2, `新调用应另起 flight（calls=${calls}）`)
})