// audit2-relay —— 0.3.1 独立审计复现（只 import 真实源码；全部本地 stub / loopback，零外网）
// 断言写的是「应有行为」：在当前源码上跑红 = 缺陷复现；修复后应转绿。
// 覆盖：SSE 跨 chunk 错误帧漏检 / 流背压 / 200 业务码信封与 body 读取取消出口 /
//       redirect 与路径归一逃逸（Key 目标泄漏）/ 目录无界读体与 stale 标记污染、force 合流。
import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { createRelay, scanSseError } from "../src/relay.mjs"
import { createCatalogReader, parseModelsPayload, isStaleCatalog } from "../src/catalog.mjs"
import { modelEntry } from "../src/provider.mjs"
import { asApiError } from "../src/errors.mjs"

// 环境免疫：loopback 请求绝不走宿主代理
for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy", "NODE_USE_ENV_PROXY"]) {
  delete process.env[k]
}

const enc = new TextEncoder()
const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } })
const relayWith = (impl, key = "sk-audit2-key-0001") => createRelay({
  fetchImpl: impl,
  getAuth: async () => ({ type: "api", key }),
  tokenOf: (a) => a.key,
  baseURL: "https://sub.omniai.cc/v1",
  getHeaders: () => ({ "user-agent": "audit2" }),
})
const sse = (chunks) => new Response(new ReadableStream({
  start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close() },
}), { status: 200, headers: { "content-type": "text/event-stream" } })
const rows = (list) => json({ object: "list", data: list })
const parse = (j) => parseModelsPayload(j, modelEntry)
const ENDPOINT = "https://sub.omniai.cc/v1/models"

// ---------- 1. SSE 跨 chunk 错误帧：carry 重组顺序颠倒 → 错误被当正文吞掉 ----------

test("1a scanSseError 跨 chunk carry 必须保持行序（partial 在前、tail 在后）", () => {
  const first = scanSseError("", 'event: error\ndata: {"error":{"code":"INVALID_API_KEY",')
  assert.ok(
    first.carry.startsWith("event: error\n"),
    `carry 重组顺序颠倒（tail 拼到了 block 前面）：${JSON.stringify(first.carry.slice(0, 60))}`,
  )
  const second = scanSseError(first.carry, '"message":"bad"}}\n\n')
  assert.ok(second.error, "跨 chunk 的 error 事件被漏检（重组后 JSON 解析失败）")
})

test("1b relay 端到端：error 事件拆三块（块尾断在 data 行中间）必须以流内错误终止", async () => {
  const chunks = [
    "event: err",
    'or\ndata: {"error":{"code":"INVALID_API_KEY",',
    '"message":"bad"}}\n\n',
  ]
  const res = await relayWith(async () => sse(chunks))("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  // 现有 tests/relay.test.mjs:102 同名场景却断言正文含 "error"（把漏检锁成绿灯）——此处断言应有行为
  await assert.rejects(() => res.text(), /INVALID_API_KEY|bad/)
})

// ---------- 2. streamThrough 无背压：消费者不读时上游仍被抽干、队列无界 ----------

test("2 下游未消费时上游 pull 必须被背压停住（HWM 量级，而非抽干）", async () => {
  let pulls = 0
  const frame = enc.encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n')
  // 上游用宏任务节奏供数：否则 relay 的 microtask pump 会饿死事件循环（首轮实测直接 OOM 700MB）
  const src = new ReadableStream({
    pull(c) {
      pulls += 1
      if (pulls > 5000) { c.close(); return }
      setTimeout(() => { try { c.enqueue(frame) } catch { /* 已取消 */ } }, 0)
    },
  })
  const res = await relayWith(async () => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }))
    ("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  await new Promise((r) => setTimeout(r, 150))
  const seen = pulls
  await res.body.cancel()
  assert.ok(seen <= 8, `下游 0 读取，上游却被 pull 了 ${seen} 次（pump 循环无视 desiredSize，队列无界增长）`)
})

// ---------- 3. 错误信封缺口：200 顶层业务码被当成功；body 读取中取消裸抛 ----------

test("3a 200 + 顶层 {code:INVALID_API_KEY}（无 error 包裹）必须归一 401 expired", async () => {
  const res = await relayWith(async () => json({ code: "INVALID_API_KEY", message: "Invalid API key" }))
    ("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  assert.equal(res.status, 401, "sniffJson 只认 payload.error，顶层业务码信封被当成功正文透传")
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("3b 200 + 顶层 {code:USAGE_LIMIT_EXCEEDED} 必须归一 429 且带 Retry-After", async () => {
  const res = await relayWith(async () => json({ code: "USAGE_LIMIT_EXCEEDED", message: "quota" }))
    ("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  assert.equal(res.status, 429)
  assert.ok(res.headers.get("retry-after"))
})

test("3c 映射器本身支持顶层码（对照绿：缺口在 sniffJson 的判定门，不在 asApiError）", () => {
  assert.equal(asApiError(200, { code: "INVALID_API_KEY", message: "x" }).status, 401)
  assert.equal(asApiError(200, { code: "USAGE_LIMIT_EXCEEDED", message: "x" }).status, 429)
})

test("3d Request 形输入的活体 abort 必须穿透（new Request(input) 不继承 signal → 取消全失效、relay 挂起）", async () => {
  const slowBody = new ReadableStream({ start(c) { c.enqueue(enc.encode('{"input":')) /* 后续字节永不到达 */ } })
  const ctrl = new AbortController()
  const req = new Request("https://sub.omniai.cc/v1/responses", { method: "POST", body: slowBody, duplex: "half", signal: ctrl.signal })
  const relay = relayWith(async () => json({}))
  setTimeout(() => ctrl.abort(), 30)
  const outcome = await Promise.race([
    relay(req).then((r) => ({ done: true, status: r.status }), (e) => ({ done: true, error: e?.name })),
    new Promise((r) => setTimeout(() => r({ done: false }), 300)),
  ])
  assert.ok(outcome.done, "宿主 abort 后 relay 既不回 499 也不结束（复制 Request 丢了活体体 signal，body 读取永挂）")
  assert.equal(outcome.status, 499)
})

test("3e init 带 signal 时 body 读取途中取消：必须回 499 信封（当前 abort 被 body 读取忽略、永挂）", async () => {
  const slowBody = new ReadableStream({ start(c) { c.enqueue(enc.encode('{"input":')) } })
  const ctrl = new AbortController()
  let calls = 0
  const relay = relayWith(async () => { calls += 1; return json({}) })
  setTimeout(() => ctrl.abort(), 30)
  const outcome = await Promise.race([
    relay("https://sub.omniai.cc/v1/responses", { method: "POST", body: slowBody, duplex: "half", signal: ctrl.signal })
      .then((r) => ({ done: true, status: r.status }), (e) => ({ done: true, error: e?.name })),
    new Promise((r) => setTimeout(() => r({ done: false }), 300)),
  ])
  assert.ok(outcome.done, "abort 后 request.text() 不 reject 也不 resolve，relay 永挂（无 499、无超时出口）")
  assert.equal(outcome.status, 499)
  assert.equal(calls, 0)
})

test("3f body 读取 45s 预算耗尽：必须 504（不是 499），且取消未完成读取", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let cancelled = false
  const slowBody = new ReadableStream({
    start(c) { c.enqueue(enc.encode('{"input":')) },
    cancel() { cancelled = true },
  })
  let calls = 0
  const relay = relayWith(async () => { calls += 1; return json({}) })
  const pending = relay("https://sub.omniai.cc/v1/responses", { method: "POST", body: slowBody, duplex: "half" })
  for (let i = 0; i < 10; i++) await Promise.resolve()
  t.mock.timers.tick(45_000)
  const res = await pending
  assert.equal(res.status, 504, `body 读取超时应 504，得 ${res.status}`)
  assert.equal(calls, 0)
  assert.equal(cancelled, true, "超时后未 cancel 未完成的 body 读取（孤儿流）")
})

// ---------- 4. Key 目标泄漏：%2e%2e 路径归一逃逸 + redirect 默认跟随 ----------

test("4a 对照（绿）：%2e%2e 在 Request 构造期已归一，relay 补 /v1 前缀恰好挡住路径逃逸", async () => {
  let seen = ""
  let auth = ""
  const relay = relayWith(async (url, init) => { seen = String(url); auth = init.headers.get("authorization"); return rows([]) })
  await relay("https://sub.omniai.cc/v1/%2e%2e/api/v1/keys", { method: "GET" })
  const u = new URL(seen)
  assert.ok(u.pathname.startsWith("/v1/"), `目标逃逸 /v1：${u.pathname}（authorization=${auth.slice(0, 16)}… 一并送达）`)
})

test("4b 出站必须显式禁止 redirect（manual/error），不得默认 follow", async () => {
  let policy = "unset"
  const relay = relayWith(async (_url, init) => { policy = init.redirect; return rows([]) })
  await relay("https://sub.omniai.cc/v1/models", { method: "GET" })
  assert.ok(policy === "manual" || policy === "error", `init.redirect=${policy}（默认 follow，3xx 会把 Key/请求体带往重定向目标）`)
})

test("4c loopback 实证：307 重定向把站点 Key 与用户请求体带出 /v1（零外网）", async () => {
  const hits = []
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (d) => { body += d })
    req.on("end", () => {
      hits.push({ url: req.url, auth: req.headers.authorization ?? "", body })
      if (req.url === "/v1/responses") { res.writeHead(307, { location: "/api/v1/keys" }); res.end() }
      else { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ object: "list", data: [] })) }
    })
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const port = server.address().port
  try {
    const relay = createRelay({
      fetchImpl: (...a) => fetch(...a),
      getAuth: async () => ({ type: "api", key: "sk-audit2-key-R" }),
      tokenOf: (a) => a.key,
      baseURL: `http://127.0.0.1:${port}/v1`,
    })
    const res = await relay(`http://127.0.0.1:${port}/v1/responses`, { method: "POST", body: '{"input":"private prompt"}' })
    await res.text().catch(() => {})
    const escaped = hits.filter((h) => !h.url.startsWith("/v1/"))
    assert.equal(
      escaped.length, 0,
      `重定向把请求带出 /v1：${JSON.stringify(escaped.map((h) => ({ url: h.url, auth: h.auth.slice(0, 16), body: h.body.slice(0, 30) })))}`,
    )
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})

// ---------- 5. catalog：无界 res.json() / stale 标记污染共享缓存 / force 并发不合流 ----------

test("5a 目录读体必须有字节上限（当前 res.json() 无界抽干 2MiB）", async () => {
  let served = 0
  const big = enc.encode(JSON.stringify({ object: "list", data: [{ id: "gpt-6-astra", display_name: "x".repeat(2 * 1024 * 1024) }] }))
  const src = new ReadableStream({
    pull(c) {
      const slice = big.subarray(served, served + 65536)
      served += slice.length
      if (slice.length) c.enqueue(slice)
      if (served >= big.length) c.close()
    },
  })
  const reader = createCatalogReader({
    fetchImpl: async () => new Response(src, { status: 200, headers: { "content-type": "application/json" } }),
    endpoint: ENDPOINT, parse,
  })
  await reader.read("sk-audit2-big-0001")
  assert.ok(served <= 1024 * 1024 + 2 * 65536, `catalog 无界读体：实际抽干 ${served} 字节（应 ≤1MiB 帽并 cancel）`)
})

test("5b stale 标记不得写进共享 last-good 本体（后续新鲜缓存命中被误判 stale）", async () => {
  let n = 0
  const reader = createCatalogReader({
    fetchImpl: async () => { n += 1; return n === 1 ? rows([{ id: "gpt-6-astra" }]) : new Response("{}", { status: 503 }) },
    endpoint: ENDPOINT, parse,
  })
  const tok = "sk-audit2-stale-0001"
  const fresh = await reader.read(tok)
  assert.equal(isStaleCatalog(fresh), false)
  const stale = await reader.read(tok, { force: true })
  assert.equal(isStaleCatalog(stale), true)
  const again = await reader.read(tok) // TTL 内的新鲜缓存命中
  assert.equal(isStaleCatalog(again), false, "markStale 直接 defineProperty 在缓存对象上，新鲜命中被永久污染（跨实例共享放大）")
})

test("5c 并发 force 必须合流（当前各自重打上游）", async () => {
  let calls = 0
  let release
  const gate = new Promise((r) => { release = r })
  const reader = createCatalogReader({
    fetchImpl: async () => { calls += 1; await gate; return rows([{ id: "gpt-6-astra" }]) },
    endpoint: ENDPOINT, parse,
  })
  const tok = "sk-audit2-force-0001"
  const p1 = reader.read(tok, { force: true })
  const p2 = reader.read(tok, { force: true })
  release()
  await Promise.all([p1, p2])
  assert.equal(calls, 1, `并发 force 重打上游 ${calls} 次（force 跳过 inflight 且 finally 无条件删键，会互删在途登记）`)
})