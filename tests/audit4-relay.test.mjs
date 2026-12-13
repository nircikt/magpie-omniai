// audit4-relay —— 第三轮独立审计（转发/目录/门禁方向）确证缺陷的回归门。
// 只 import 真实源码；全部 mock fetch / 内存流，零外网、零宿主写回。
// 断言写的是「应有行为」：在当前源码（HEAD 4d8b11b = v0.3.2）上跑红 = 缺陷复现，修复后转绿。
//   B1 跨路径信封口径分叉：sniffJson 把 code:200 当成功，站点侧 envelopeOk 判失败。
//   B2 readErrorBody 截断损坏：单块超帽返回空、跨块超帽 NUL 填充、恰帽完整体误判 truncated。
//   B3 sniffJson 用 64KB 错误体帽读「所有」非 SSE 200 JSON：大成功响应被毁成空/残缺正文。
import test from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import { readErrorBody } from "../src/errors.mjs"
import { me } from "../src/omniai-api.mjs"
import { createCatalogReader, parseModelsPayload } from "../src/catalog.mjs"
import { modelEntry } from "../src/provider.mjs"

const enc = new TextEncoder()
const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } })
const KEY = "k-a4-fixture"   // 明显假 Key：非 sk- 长串，过 check.mjs 禁扫
const relayWith = (impl) => createRelay({
  fetchImpl: impl,
  getAuth: async () => ({ type: "api", key: KEY }),
  tokenOf: (a) => a.key,
  baseURL: "https://sub.omniai.cc/v1",
  getHeaders: () => ({}),
})
// 单块内存流：保证整段 body 作为一个 chunk 到达（确定性触发超帽分支）
const oneChunk = (text) => new Response(new ReadableStream({
  start(c) { c.enqueue(enc.encode(text)); c.close() },
}), { status: 200, headers: { "content-type": "application/json" } })
const parse = (j) => parseModelsPayload(j, modelEntry)
const ENDPOINT = "https://sub.omniai.cc/v1/models"

// ---------- B3（头号）：大非流式 200 JSON 响应必须原样透传，不得被 64KB 错误体帽毁掉 ----------

test("B3a 非流式 chat.completion 大正文（>64KB）必须完整透传且可解析", { timeout: 15000 }, async () => {
  const payload = {
    id: "chatcmpl-a4", object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "A".repeat(90000) }, finish_reason: "stop" }],
  }
  const full = JSON.stringify(payload)
  const res = await relayWith(async () => oneChunk(full))("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  const out = await res.text()
  assert.equal(out, full, "大成功响应被 sniffJson 的 64KB 错误体帽截断/清空（正文长度 " + out.length + "）")
  assert.doesNotThrow(() => JSON.parse(out), "透传正文必须是合法 JSON")
})

test("B3b 非流式 /v1/responses 大输出（>64KB）必须完整透传", { timeout: 15000 }, async () => {
  const payload = { object: "response", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "B".repeat(90000) }] }] }
  const full = JSON.stringify(payload)
  const res = await relayWith(async () => oneChunk(full))("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  const out = await res.text()
  assert.equal(out, full, "大 responses 成功体被毁（正文长度 " + out.length + "）")
})

test("B3c 对照（绿）：小 200 JSON 正常透传", { timeout: 15000 }, async () => {
  const small = '{"id":"c1","object":"chat.completion","choices":[]}'
  const res = await relayWith(async () => new Response(small, { status: 200, headers: { "content-type": "application/json" } }))
    ("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  assert.equal(await res.text(), small)
})

// ---------- B1：code:200 失败信封口径分叉（relay 透传 vs 站点客户端判失败） ----------

test("B1a 200 + {code:200,message} 失败信封必须归一为错误，不得当回答正文透传", { timeout: 15000 }, async () => {
  // 站点教义（envelopeOk / audit2-session F5c）：code:200 不是成功码，失败信封可带 200。
  // sniffJson 既已归一 INVALID_API_KEY 等顶层业务码，同族的 code:200 失败信封也必须归一。
  const res = await relayWith(async () => json({ code: 200, message: "会话已失效" }))
    ("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  assert.ok(res.status >= 400, "code:200 失败信封被当 200 成功正文透传（实际 " + res.status + "）")
  const body = await res.json()
  assert.ok(body.error, "归一后应是 OpenAI 形状错误信封")
})

test("B1b 对照（绿）：omniai-api me() 对同 payload 判失败（锁定站点口径）", { timeout: 15000 }, async () => {
  const fetchImpl = async () => json({ code: 200, message: "会话已失效", data: { id: null } })
  await assert.rejects(() => me(fetchImpl, "fixture-jwt"), "站点客户端必须拒绝 code:200 失败信封")
})

test("B1c 对照（绿）：code:0 成功信封 relay 原样透传", { timeout: 15000 }, async () => {
  const res = await relayWith(async () => json({ code: 0, message: "success", data: { ok: 1 } }))
    ("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
})

// ---------- B2：readErrorBody 截断必须保留真实字节，不得清空/NUL 填充 ----------

test("B2a 单块超帽（cap+1）必须返回前 cap 个真实字节，而非空串", { timeout: 15000 }, async () => {
  const cap = 64
  const res = new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode("y".repeat(cap + 1))); c.close() } }))
  const out = await readErrorBody(res, { timeoutMs: 2000, maxBytes: cap })
  assert.equal(out.truncated, true)
  assert.equal(out.text, "y".repeat(cap), "单块超帽返回空/损坏（实际长度 " + out.text.length + "）")
})

test("B2b 跨块超帽必须用真实字节填满 cap，不得 NUL 填充", { timeout: 15000 }, async () => {
  const cap = 64
  const res = new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode("a".repeat(32))); c.enqueue(enc.encode("b".repeat(64))); c.close() } }))
  const out = await readErrorBody(res, { timeoutMs: 2000, maxBytes: cap })
  assert.equal(out.truncated, true)
  assert.ok(!out.text.includes("\u0000"), "超帽截断出现 NUL 填充")
  assert.equal(out.text, "a".repeat(32) + "b".repeat(32), "超帽截断未用当前块真实字节填满 cap")
})

test("B2c 恰好 1MiB 的合法目录不得被误判 too large 而丢弃", { timeout: 15000 }, async () => {
  const head = '{"object":"list","data":[{"id":"gpt-a4","display_name":"'
  const tail = '"}]}'
  const big = head + "x".repeat(1024 * 1024 - head.length - tail.length) + tail
  assert.equal(Buffer.byteLength(big), 1024 * 1024)
  const bytes = enc.encode(big)
  let served = 0
  const src = new ReadableStream({ pull(c) { const s = bytes.subarray(served, served + 65536); served += s.length; if (s.length) c.enqueue(s); if (served >= bytes.length) c.close() } })
  const reader = createCatalogReader({ fetchImpl: async () => new Response(src, { status: 200, headers: { "content-type": "application/json" } }), endpoint: ENDPOINT, parse })
  const models = await reader.read("k-a4-cap-0001")
  assert.ok(Object.keys(models).includes("gpt-a4"), "恰帽完整目录被 truncated 误判丢弃（得到 " + JSON.stringify(Object.keys(models)) + "）")
})

test("B2d 对照（绿）：小于帽的完整体 truncated=false 且内容完整", { timeout: 15000 }, async () => {
  const res = new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode("z".repeat(10))); c.close() } }))
  const out = await readErrorBody(res, { timeoutMs: 2000, maxBytes: 64 })
  assert.equal(out.truncated, false)
  assert.equal(out.text, "z".repeat(10))
})