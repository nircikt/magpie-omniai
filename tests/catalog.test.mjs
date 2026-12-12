// 目录解析与缓存 —— 原型名 id、失败兜底、按 Key 隔离
import test from "node:test"
import assert from "node:assert/strict"
import { createCatalogReader, parseModelsPayload } from "../src/catalog.mjs"
import { modelEntry, isSafeModelId } from "../src/provider.mjs"

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

test("isSafeModelId 拒绝原型名与空串", () => {
  for (const bad of ["", "__proto__", "constructor", "toString", "hasOwnProperty", "a b", "-x"]) {
    assert.equal(isSafeModelId(bad), false, bad)
  }
  for (const good of ["gpt-5.6-sol", "claude-sonnet-4-5", "gemini-3-pro@001", "org/model:free"]) {
    assert.equal(isSafeModelId(good), true, good)
  }
})

test("parseModelsPayload 过滤危险 id 且不污染原型", () => {
  const out = parseModelsPayload({ data: [{ id: "__proto__" }, { id: "toString" }, { id: "gpt-5" }] }, modelEntry)
  assert.deepEqual(Object.keys(out), ["gpt-5"])
  assert.equal(Object.getPrototypeOf(out), Object.prototype)
  assert.equal({}.polluted, undefined)
})

test("动态条目用 display_name 与 owned_by", () => {
  const out = parseModelsPayload({ data: [{ id: "gpt-5", display_name: "GPT-5", owned_by: "openai" }] }, modelEntry)
  assert.equal(out["gpt-5"].name, "GPT-5")
  assert.equal(out["gpt-5"].owned_by, "openai")
  assert.equal(out["gpt-5"].toolcall, true)
  assert.equal(out["gpt-5"].limit, undefined)     // 网关不给上下文，不编造
})

test("目录失败 → 静态兜底（空目录）且日志不含 Key", async () => {
  const logs = []
  const reader = createCatalogReader({
    fetchImpl: async () => json({ message: "nope" }, 503),
    endpoint: "https://sub.omniai.cc/v1/models",
    parse: (j) => parseModelsPayload(j, modelEntry),
    log: (m) => logs.push(m),
  })
  const key = "sk-secret-value-0123456789"
  const models = await reader.read(key)
  assert.deepEqual(models, {})
  assert.ok(!logs.join("\n").includes(key))
})

test("成功目录按 Key 隔离，第二次命中缓存", async () => {
  let calls = 0
  const reader = createCatalogReader({
    fetchImpl: async (_u, init) => {
      calls++
      const token = init.headers.authorization
      return json({ data: [{ id: token.endsWith("A") ? "model-a" : "model-b" }] })
    },
    endpoint: "https://sub.omniai.cc/v1/models",
    parse: (j) => parseModelsPayload(j, modelEntry),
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
    fetchImpl: async () => { calls++; return json({ object: "list", data: [] }) },
    endpoint: "https://sub.omniai.cc/v1/models",
    parse: (j) => parseModelsPayload(j, modelEntry),
  })
  await reader.read("sk-empty")
  await reader.read("sk-empty")
  assert.equal(calls, 1)              // 失败短 TTL 内不重打
  assert.equal(reader.peek("sk-empty"), 0)
})
