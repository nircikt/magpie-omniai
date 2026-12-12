// relay 行为 —— 只 stub fetch，不联网
import test from "node:test"
import assert from "node:assert/strict"
import { createRelay, errorFromSseBlock, splitSseFrames, collectSseEvents } from "../src/relay.mjs"

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } })

const relayWith = (impl, key = "sk-test-0123456789") => createRelay({
  fetchImpl: impl,
  getAuth: async () => ({ type: "api", key }),
  tokenOf: (a) => a.key,
  baseURL: "https://sub.omniai.cc/v1",
  getHeaders: () => ({ "user-agent": "test-agent" }),
})

function sse(chunks, status = 200) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c))
      controller.close()
    },
  }), { status, headers: { "content-type": "text/event-stream" } })
}

test("转发到站点基址并换成站点 Key（宿主自带 authorization 必须丢弃）", async () => {
  let seen = null
  const relay = relayWith(async (url, init) => {
    seen = { url: String(url), auth: init.headers.get("authorization"), ua: init.headers.get("user-agent") }
    return json({ id: "x", object: "chat.completion", choices: [{ message: { content: "hi" } }] })
  })
  const res = await relay("http://127.0.0.1:3425/v1/chat/completions", {
    method: "POST", body: "{}", headers: { authorization: "Bearer host-gateway-key" },
  })
  assert.equal(seen.url, "https://sub.omniai.cc/v1/chat/completions")
  assert.equal(seen.auth, "Bearer sk-test-0123456789")
  assert.equal(seen.ua, "test-agent")
  assert.equal(res.status, 200)
})

test("非 /v1 路径自动补 /v1 前缀", async () => {
  let seen = ""
  const relay = relayWith(async (url) => { seen = String(url); return json({ data: [] }) })
  await relay("https://sub.omniai.cc/models", { method: "GET" })
  assert.equal(seen, "https://sub.omniai.cc/v1/models")
})

test("无效 Key 401 → 401 expired", async () => {
  const relay = relayWith(async () => json({ code: "INVALID_API_KEY", message: "Invalid API key" }, 401))
  const res = await relay("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("分组无权限 403 → 保留 403 kept", async () => {
  const relay = relayWith(async () => json({ code: "GROUP_NOT_ALLOWED", message: "group not allowed" }, 403))
  const res = await relay("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 403)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("429 无 Retry-After → 回退 60（数字 0 → 1 秒，单独在 errors 测试锁）", async () => {
  const relay = relayWith(async () => json({ error: { code: "rate_limit_exceeded", message: "slow" } }, 429))
  const res = await relay("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "60")
})

test("503 billing_service_error → 503 kept", async () => {
  const relay = relayWith(async () => json({ code: "billing_service_error", message: "billing down" }, 503))
  const res = await relay("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("200 JSON 里的 model_not_found 信封 → 404，不原样透传", async () => {
  const relay = relayWith(async () => json({
    error: { type: "invalid_request_error", code: "model_not_found", message: "Model \"x\" does not exist or is not available for this group" },
  }))
  const res = await relay("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 404)
})

test("200 正常 chat.completion 原样透传且删压缩头", async () => {
  const relay = relayWith(async () => new Response('{"id":"c1","object":"chat.completion","choices":[]}', {
    status: 200, headers: { "content-type": "application/json", "content-encoding": "gzip", "content-length": "64" },
  }))
  const res = await relay("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-encoding"), null)
  assert.equal(await res.text(), '{"id":"c1","object":"chat.completion","choices":[]}')
})

test("SSE 首帧 event:error（HTTP 200）→ 流内错误终止（响应头不阻塞）", async () => {
  const payload = "event: error\ndata: {\"error\":{\"type\":\"rate_limit_error\",\"code\":\"rate_limit_exceeded\",\"message\":\"busy\"}}\n\n"
  const res = await relayWith(async () => sse([payload]))
    ("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  await assert.rejects(() => res.text(), /rate_limit_exceeded|上游限流|busy/)
})

test("SSE 首帧错误跨 chunk 拆分也能识别（流内错误终止）", async () => {
  const parts = ["event: err", "or\ndata: {\"error\":{\"code\":\"INVALID_API_KEY\",", "\"message\":\"bad\"}}\n\n"]
  const res = await relayWith(async () => sse(parts))
    ("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /"error"/)
})
test("正常 SSE（含 keepalive 注释）完整透传", async () => {
  const chunks = [
    ": keepalive\n\n",
    "data: {\"choices\":[{\"delta\":{\"content\":\"he\"}}]}\n\n",
    "data: {\"choices\":[{\"delta\":{\"content\":\"llo\"}}]}\n\n",
    "data: [DONE]\n\n",
  ]
  const res = await relayWith(async () => sse(chunks))
    ("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /keepalive/)
  assert.match(text, /"hello"|he/)
  assert.match(text, /\[DONE\]/)
})

test("调用方取消 → 499，且不打上游", async () => {
  let calls = 0
  const relay = relayWith(async () => { calls++; return json({}) })
  const ctrl = new AbortController(); ctrl.abort()
  const res = await relay(new Request("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}", signal: ctrl.signal }))
  assert.equal(res.status, 499)
  assert.equal(calls, 0)
})

test("连接层失败 → 503 kept 且只发一次（POST 绝不重试）", async () => {
  let calls = 0
  const res = await relayWith(async () => { calls++; throw new Error("ECONNRESET") })
    ("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(calls, 1)
})

test("HEAD/GET 不带 body 时也能转发", async () => {
  let body = "unset"
  const relay = relayWith(async (_u, init) => { body = init.body; return json({ object: "list", data: [] }) })
  await relay("https://sub.omniai.cc/v1/models", { method: "GET" })
  assert.equal(body, undefined)
})

test("SSE 首帧正常、第二个事件才是 error → 流以错误收尾（不以正文吞掉）", async () => {
  const chunks = [
    "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n",
    "event: error\ndata: {\"error\":{\"code\":\"API_KEY_DISABLED\",\"message\":\"key disabled\"}}\n\n",
  ]
  const relay = createRelay({
    fetchImpl: async () => sse(chunks),
    getAuth: async () => ({ type: "api", key: "sk-mid-0001" }),
    tokenOf: (a) => a.key,
    baseURL: "https://sub.omniai.cc/v1",
  })
  const res = await relay("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)          // 头已经发出，改不了状态
  await assert.rejects(() => res.text()) // 但正文必须以错误结束，不能静默当回答
})

// ---- Responses API 协议族（站点 2026-12-13 停用 chat/completions，只留 /v1/responses）----

test("宿主 /v1/responses 原样打到站点的 /v1/responses（不重复拼 v1、body 不动）", async () => {
  let seen = null
  const relay = relayWith(async (url, init) => {
    seen = { url: String(url), body: init.body }
    return json({ object: "response", status: "completed", output: [] })
  })
  const body = JSON.stringify({ model: "gpt-6.1-sol", input: "hi", stream: false })
  const res = await relay("http://127.0.0.1:3425/v1/responses", { method: "POST", body })
  assert.equal(seen.url, "https://sub.omniai.cc/v1/responses")
  assert.equal(seen.body, body)
  assert.equal(res.status, 200)
})

test("Responses 首帧 event: response.failed → 归一为错误，不当正文下发", async () => {
  const chunks = [
    "event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"id\":\"resp_1\",\"status\":\"failed\",\"error\":{\"code\":\"rate_limit_exceeded\",\"message\":\"slow down\"}}}\n\n",
  ]
  const relay = createRelay({
    fetchImpl: async () => sse(chunks),
    getAuth: async () => ({ type: "api", key: "sk-resp-0001" }),
    tokenOf: (a) => a.key,
    baseURL: "https://sub.omniai.cc/v1",
  })
  const res = await relay("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  await assert.rejects(() => res.text(), /rate_limit_exceeded|slow down/)
  // 头不阻塞：错误在流内终止
})

test("Responses 正常帧（in_progress / completed）绝不能被当成错误帧", async () => {
  const chunks = [
    "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_2\",\"status\":\"in_progress\"}}\n\n",
    "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n",
    "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_2\",\"status\":\"completed\"}}\n\n",
  ]
  const relay = createRelay({
    fetchImpl: async () => sse(chunks),
    getAuth: async () => ({ type: "api", key: "sk-resp-0002" }),
    tokenOf: (a) => a.key,
    baseURL: "https://sub.omniai.cc/v1",
  })
  const res = await relay("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /response\.completed/)
})



