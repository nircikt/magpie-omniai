// 目录解析与缓存 —— 原型名 id、stale last-good、type 过滤、跨实例共享
import test from "node:test"
import assert from "node:assert/strict"
import { createCatalogReader, parseModelsPayload, isStaleCatalog, STALE_SYMBOL } from "../src/catalog.mjs"
import { modelEntry, isSafeModelId, capabilitiesOf } from "../src/provider.mjs"

const ENDPOINT = "https://sub.omniai.cc/v1/models"

const reply = (body, status) =>
  new Response(JSON.stringify(body), {
    status: status ?? 200,
    headers: { "content-type": "application/json" },
  })

const rows = (list) => reply({ object: "list", data: list })
const parse = (j) => parseModelsPayload(j, modelEntry)

test("capabilitiesOf 家族表：真实 id 的多模态/推理/工具与保守默认", () => {
  const expect = {
    "gpt-6-astra": { image: true, reasoning: true, toolcall: true },
    "gpt-6.1-sol": { image: true, reasoning: true, toolcall: true },
    "gpt-5.6-sol": { image: true, reasoning: true, toolcall: true },
    "gpt-4o": { image: true, reasoning: false, toolcall: true },
    "gpt-4.1": { image: true, reasoning: false, toolcall: true },
    "claude-sonnet-4-5": { image: true, reasoning: true, toolcall: true },
    "gemini-3-pro@001": { image: true, reasoning: true, toolcall: true },
    "grok-4": { image: true, reasoning: true, toolcall: true },
    "totally-unknown-model": { image: false, reasoning: false, toolcall: false },
  }
  for (const [id, want] of Object.entries(expect)) {
    const got = capabilitiesOf(id)
    assert.equal(got.input.image, want.image, id)
    assert.equal(got.reasoning, want.reasoning, id)
    assert.equal(got.toolcall, want.toolcall, id)
    assert.equal(got.attachment, false, id + " attachment 不与 image 同源")
  }
})

test("模型条目双形态测试锁：config modalities/tool_call + dynamic capabilities/toolcall", () => {
  const def = { id: "gpt-6-astra", name: "GPT-6 Astra", free: true }
  const staticEntry = modelEntry(def)
  const dynEntry = modelEntry(def, { dynamic: true })
  assert.deepEqual(staticEntry.modalities, { input: ["text", "image"], output: ["text"] })
  assert.deepEqual(dynEntry.capabilities.input, {
    text: true, image: true, audio: false, video: false, pdf: false,
  })
  assert.equal(staticEntry.tool_call, true)
  assert.equal(staticEntry.toolcall, undefined)
  assert.equal(dynEntry.toolcall, true)
  assert.equal(dynEntry.tool_call, undefined)
  assert.equal(dynEntry.capabilities.toolcall, true)
  assert.equal(dynEntry.free, true)
  assert.equal(staticEntry.capabilities.attachment, false)
  assert.deepEqual(staticEntry.capabilities.output, {
    text: true, image: false, audio: false, video: false, pdf: false,
  })
})

test("isSafeModelId 拒绝原型名与空串", () => {
  const bad = ["", "__proto__", "constructor", "toString", "hasOwnProperty", "a b", "-x"]
  for (const id of bad) assert.equal(isSafeModelId(id), false, id)
  const good = ["gpt-5.6-sol", "claude-sonnet-4-5", "gemini-3-pro@001", "org/model:free"]
  for (const id of good) assert.equal(isSafeModelId(id), true, id)
})

test("parseModelsPayload 过滤危险 id 与非聊天 type，保留 sourceType 诊断", () => {
  const list = [
    { id: "__proto__" },
    { id: "toString" },
    { id: "gpt-5", type: "chat" },
    { id: "image-gen", type: "image" },
    { id: "embed", type: "embedding" },
    { id: "tts-1", type: "tts" },
    { id: "whisper-1", type: "whisper" },
    { id: "video-1", type: "video" },
  ]
  const out = parseModelsPayload({ data: list }, modelEntry)
  assert.deepEqual(Object.keys(out), ["gpt-5"])
  assert.equal(Object.getPrototypeOf(out), Object.prototype)
  assert.equal({}.polluted, undefined)
  assert.equal(out["gpt-5"].sourceType, "chat")
  assert.equal(out["gpt-5"].capabilities.output.text, true)
})

test("动态条目用 display_name 与 owned_by，不编造 limit", () => {
  const list = [{ id: "gpt-5", display_name: "GPT-5", owned_by: "openai" }]
  const out = parseModelsPayload({ data: list }, modelEntry)
  assert.equal(out["gpt-5"].name, "GPT-5")
  assert.equal(out["gpt-5"].owned_by, "openai")
  assert.equal(out["gpt-5"].toolcall, true)
  assert.equal(out["gpt-5"].limit, undefined)
})

test("目录失败 → stale last-good；从未成功才回静态（空目录）", async () => {
  const logs = []
  let calls = 0
  const reader = createCatalogReader({
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) return rows([{ id: "gpt-5.6-sol" }])
      return reply({ message: "nope" }, 503)
    },
    endpoint: ENDPOINT,
    parse,
    log: (m) => logs.push(m),
  })
  const key = "sk-stale-test-0001"
  assert.deepEqual(Object.keys(await reader.read(key)), ["gpt-5.6-sol"])
  assert.deepEqual(Object.keys(await reader.forceRead(key)), ["gpt-5.6-sol"])
  assert.deepEqual(Object.keys(await reader.read(key)), ["gpt-5.6-sol"])
  assert.ok(!logs.join("\n").includes(key))

  const never = createCatalogReader({
    fetchImpl: async () => reply({}, 503),
    endpoint: ENDPOINT,
    parse,
  })
  const fresh = await never.read("sk-never-0001")
  assert.deepEqual(fresh, {})
  assert.equal(isStaleCatalog(fresh), false)
})

test("成功缓存后失败返回 stale 标记，且跨实例共享", async () => {
  let calls = 0
  const make = () => createCatalogReader({
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) return rows([{ id: "gpt-6-astra" }])
      return reply({}, 500)
    },
    endpoint: ENDPOINT,
    parse,
  })
  const a = make()
  const b = make()
  assert.deepEqual(Object.keys(await a.read("sk-shared-0001")), ["gpt-6-astra"])
  const stale = await b.read("sk-shared-0001", { force: true })
  assert.equal(isStaleCatalog(stale), true)
  assert.equal(stale[STALE_SYMBOL].status, 500)
  assert.deepEqual(Object.keys(stale), ["gpt-6-astra"])
})

test("成功目录按 Key 隔离，第二次命中缓存", async () => {
  let calls = 0
  const reader = createCatalogReader({
    fetchImpl: async (_url, init) => {
      calls += 1
      const token = String(init.headers.authorization || "")
      const id = token.endsWith("A") ? "model-a" : "model-b"
      return rows([{ id }])
    },
    endpoint: ENDPOINT,
    parse,
  })
  const a1 = await reader.read("sk-key-A")
  const b1 = await reader.read("sk-key-B")
  const a2 = await reader.read("sk-key-A")
  assert.deepEqual(Object.keys(a1), ["model-a"])
  assert.deepEqual(Object.keys(b1), ["model-b"])
  assert.deepEqual(Object.keys(a2), ["model-a"])
  assert.equal(calls, 2)
})

test("空目录当失败处理（不缓存成空成功）", async () => {
  let calls = 0
  const reader = createCatalogReader({
    fetchImpl: async () => {
      calls += 1
      return rows([])
    },
    endpoint: ENDPOINT,
    parse,
  })
  await reader.read("sk-empty-0002")
  await reader.read("sk-empty-0002")
  assert.equal(calls, 1)
  assert.equal(reader.peek("sk-empty-0002"), 0)
})
