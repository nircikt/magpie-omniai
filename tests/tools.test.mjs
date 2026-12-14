// 集成回归：包内工具（面板调用）与真实模块的**签名/凭据**必须对得上，单测绿不代表装配可用。
// 这两条各自钉死一个真实事故：
//   1) 工具曾用 `fn({fetchImpl, jwt, ...})` 调 `checkinStatus(fetchImpl, jwt, {signal})` —— 位置参数错位，
//      真机上 fetchImpl 收成对象、jwt 收成 undefined，签到工具必坏（单测因为桩函数宽松而全绿）。
//   2) 宿主 tool 的 ctx 只有 abort/directory，不保证注入 getAuth / client.auth.get —— 曾经全部工具
//      need_sign_in。兜底必须能直接读 plugin-auth.json。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { OmniAIPlugin } from "../index.mjs"
import { readAuthFile, pickRecord, recordsOf } from "../src/credstore.mjs"

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

function tempStore(store) {
  const dir = mkdtempSync(join(tmpdir(), "omniai-cred-"))
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(store), "utf8")
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) }
}

test("credstore：精确选择账号，多账号缺省报歧义而非默认最新", () => {
  const store = {
    other: { type: "api", key: "sk-other" },
    omniai: { type: "api", key: "sk-a", metadata: { savedAt: "2026-12-10T00:00:00Z" } },
    "omniai#work": { type: "api", key: "sk-b", accountId: "work", metadata: { savedAt: "2026-12-12T00:00:00Z" } },
    "omniai#old": { type: "api", key: "sk-c", metadata: { savedAt: "2026-12-01T00:00:00Z" } },
  }
  assert.deepEqual(recordsOf(store).map((r) => r.key), ["omniai", "omniai#work", "omniai#old"])
  assert.throws(() => pickRecord(store), (e) => e.code === "account_ambiguous" && e.ambiguous === true)
  assert.equal(pickRecord({ omniai: store.omniai }).key, "sk-a", "单账号缺省可用")
  assert.equal(pickRecord(store, "omniai#old").key, "sk-c")
  assert.equal(pickRecord(store, "old").key, "sk-c", "槽名精确匹配")
  assert.equal(pickRecord(store, "work").key, "sk-b", "accountId 精确匹配")
  assert.throws(() => pickRecord(store, "omniai"), (e) => e.code === "account_ambiguous")
  assert.equal(pickRecord(store, "omniai#missing"), null)
  assert.equal(pickRecord(store, "nobody"), null, "匹配不到绝不静默落到别的账号")
  assert.equal(pickRecord({}), null)
  assert.equal(pickRecord(null), null)
})

test("credstore：读不到/坏 JSON 一律 null，绝不抛、绝不回写", () => {
  assert.equal(readAuthFile({ dir: join(tmpdir(), "omniai-does-not-exist") }), null)
  const { dir, done } = tempStore({})
  try {
    assert.equal(readAuthFile({ dir }), null, "空 store")
    writeFileSync(join(dir, "plugin-auth.json"), "{ half", "utf8")
    assert.equal(readAuthFile({ dir }), null, "半写 JSON 静默 null")
  } finally { done() }
})

test("tool 凭据兜底：宿主不注入 getAuth 时从 plugin-auth.json 读登录态，工具不再 need_sign_in", async () => {
  const { dir, done } = tempStore({
    omniai: { type: "api", key: "sk-cred-9001", access: "jwt-cred-9001", expires: Date.now() + 3_600_000, metadata: { savedAt: "2026-12-12T00:00:00Z" } },
  })
  try {
    const seen = []
    const fetchImpl = async (url) => {
      seen.push(String(url))
      return json({ object: "list", data: [{ id: "gpt-6-astra", type: "model" }] })
    }
    const plugin = await OmniAIPlugin({ directory: dir }, { fetch: fetchImpl })
    const out = await plugin._internal.tools.omniai_models.execute({}, {})
    assert.equal(out.ok, true)
    assert.deepEqual(out.models, ["gpt-6-astra"])
    assert.ok(seen[0].includes("/v1/models"))
  } finally { done() }
})

test("tool 签到：位置参数契约与 src/checkin.mjs 对齐（fetchImpl, jwt, {signal}）", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "omniai-tool-checkin-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.authorization, signal: !!init?.signal })
    if (String(url).includes("/api/checkin/status")) {
      return json({ code: 0, data: { checked_in: false, streak: 2 } })
    }
    return json({ code: 0, data: { amount: 1.5 } })
  }
  const auth = { type: "api", key: "sk-checkin-1", access: "jwt-checkin-1", expires: Date.now() + 600_000 }
  const plugin = await OmniAIPlugin({ getAuth: async () => auth }, { fetch: fetchImpl, checkinDirectory: directory })

  const abort = new AbortController()
  const status = await plugin._internal.tools.omniai_checkin_status.execute({}, { abort: abort.signal })
  assert.equal(status.ok, true)
  assert.equal(calls[0].url, "https://sub.omniai.cc/api/checkin/status")
  assert.equal(calls[0].auth, "Bearer jwt-checkin-1", "JWT 必须真的传到 checkin 模块（位置参数错位会退化成 undefined）")
  assert.equal(calls[0].signal, true, "ctx.abort 必须透传")

  const claim = await plugin._internal.tools.omniai_checkin.execute({}, { abort: abort.signal })
  assert.equal(claim.ok, true)
  assert.equal(calls[1].url, "https://sub.omniai.cc/api/checkin/status", "共享核心必须先确认待领取状态")
  assert.equal(calls[2].url, "https://sub.omniai.cc/api/checkin")
  assert.equal(calls[2].signal, true)
  assert.equal(calls.length, 3)
})

test("tool 签到：ctx.abort 取消后不再打上游（取消绝不伪装成已签到）", async () => {
  const abort = new AbortController()
  abort.abort()
  let hits = 0
  const fetchImpl = async (url, init) => {
    hits += 1
    assert.equal(init?.signal?.aborted, true, "取消信号必须已经在下游 fetch 上生效")
    const e = new Error("aborted")
    e.name = "AbortError"
    throw e
  }
  const auth = { type: "api", key: "sk-checkin-2", access: "jwt-checkin-2", expires: Date.now() + 600_000 }
  const plugin = await OmniAIPlugin({ getAuth: async () => auth }, { fetch: fetchImpl })
  const out = await plugin._internal.tools.omniai_checkin.execute({}, { abort: abort.signal }).then(() => null, (e) => e)
  assert.ok(out, "取消要如实报错，不能返回 {ok:true}")
  assert.equal(hits, 0, "已取消先退出，零上游请求")
})

test("tool 签到：纯 Key（无 JWT）→ need_sign_in，且不打上游", async () => {
  let hits = 0
  const fetchImpl = async () => { hits += 1; return json({ code: 0, data: {} }) }
  const plugin = await OmniAIPlugin({ getAuth: async () => ({ type: "api", key: "sk-only-key" }) }, { fetch: fetchImpl })
  const err = await plugin._internal.tools.omniai_checkin.execute({}, {}).then(() => null, (e) => e)
  assert.equal(err?.code, "need_sign_in")
  assert.equal(hits, 0, "无 JWT 时不打上游")
})
