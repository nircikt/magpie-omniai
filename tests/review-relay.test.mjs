// review-relay —— lead 转派的独立 scoped 回归：只测真实 src/relay.mjs。
// 全部内存流；env 缩短 peek deadline 以覆盖「超时也真实退出」；零外网、零宿主写回。
process.env.OMNIAI_ERROR_BODY_MS = "40"
const { test } = await import("node:test")
const assert = (await import("node:assert/strict")).default
const { createRelay } = await import("../src/relay.mjs")

const enc = new TextEncoder()
const KEY = "k-review-relay"
const URL_CHAT = "https://fixture.invalid/v1/chat/completions"
const relayWith = (impl) => createRelay({
  fetchImpl: impl,
  getAuth: async () => ({ key: KEY }),
  tokenOf: (a) => a.key,
  baseURL: "https://fixture.invalid",
  getHeaders: () => ({}),
})
const call = (impl, init = {}) => relayWith(impl)(URL_CHAT, { method: "POST", body: "{}", ...init })
const jsonHeaders = { "content-type": "application/json" }

function streamOf(text, { chunk = 16 * 1024, onCancel, stalled = false } = {}) {
  const bytes = enc.encode(text)
  let at = 0
  return new ReadableStream({
    pull(c) {
      if (stalled && at > 0) return
      if (at >= bytes.length) { c.close(); return }
      const size = Math.min(chunk, bytes.length - at)
      c.enqueue(bytes.subarray(at, at + size))
      at += size
    },
    cancel() { onCancel?.() },
  })
}
async function bounded(promise, ms, label) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`WATCHDOG: ${label} 未在 ${ms}ms 内 settle`)), ms)
    })])
  } finally { clearTimeout(timer) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function spySignal(signal) {
  const stats = { add: 0, remove: 0 }
  const origAdd = signal.addEventListener.bind(signal)
  const origRemove = signal.removeEventListener.bind(signal)
  signal.addEventListener = (...args) => { stats.add++; return origAdd(...args) }
  signal.removeEventListener = (...args) => { stats.remove++; return origRemove(...args) }
  return stats
}

test("R1 超过探测帽的成功正文原样完整透传（16KB 分块）", { timeout: 5000 }, async () => {
  const full = JSON.stringify({
    object: "chat.completion",
    choices: [{ message: { role: "assistant", content: "S".repeat(320 * 1024) } }],
  })
  assert.ok(enc.encode(full).length > 256 * 1024)
  const res = await bounded(call(async () => new Response(streamOf(full), { headers: jsonHeaders })), 3000, "R1 relay")
  assert.equal(res.status, 200)
  const body = await bounded(res.text(), 3000, "R1 body")
  assert.equal(body, full)
})

test("R2 帽内错误信封分类与 chunk size 无关（单块 / 16KB / 1KB 一致 401）", { timeout: 5000 }, async () => {
  const full = JSON.stringify({ error: { code: "INVALID_API_KEY", message: "bad key", detail: "x".repeat(70 * 1024) } })
  const statuses = []
  for (const chunk of [full.length, 16 * 1024, 1024]) {
    const res = await bounded(call(async () => new Response(streamOf(full, { chunk }), { headers: jsonHeaders })), 3000, `R2 chunk=${chunk}`)
    statuses.push(res.status)
    const body = await res.json()
    assert.ok(body?.error, `chunk=${chunk} 未归一错误信封`)
  }
  assert.deepEqual(statuses, [401, 401, 401])
})

test("R3 严格切片：单块中帽外尾缀不得进入解析；超帽信封 chunk 无关", { timeout: 5000 }, async () => {
  // 完整 JSON 远大于帽：单块到达时旧实现会 parse 整块误判 401。
  const full = `{"error":{"message":"${"e".repeat(300 * 1024)}"}}`
  const statuses = []
  for (const chunk of [full.length, 16 * 1024]) {
    const res = await bounded(call(async () => new Response(streamOf(full, { chunk }), { headers: jsonHeaders })), 3000, `R3 chunk=${chunk}`)
    statuses.push(res.status)
  }
  assert.deepEqual(statuses, [200, 200], "超过有界探测帽的信封必须一致按不可判透传，不得由 chunk size 决定")
})

test("R4 peek 阶段取消：立即 499、上游 body cancel、监听清理", { timeout: 3000 }, async () => {
  let cancelled = false
  const ctrl = new AbortController()
  const stats = spySignal(ctrl.signal)
  const resP = call(async () => new Response(streamOf('{"error":{"message":"slow"', { stalled: true, onCancel: () => { cancelled = true } }), { headers: jsonHeaders }), { signal: ctrl.signal })
  await sleep(5)
  ctrl.abort()
  const res = await bounded(resP, 500, "R4 abort")
  assert.equal(res.status, 499)
  assert.equal(cancelled, true, "peek 取消未 cancel 上游 body")
  assert.equal(stats.remove, stats.add, "abort 后仍有未清理的 signal 监听")
})

test("R5 转发阶段取消：下游 read 结束、上游 cancel、监听清理", { timeout: 3000 }, async () => {
  let cancelled = false
  const ctrl = new AbortController()
  const stats = spySignal(ctrl.signal)
  const full = JSON.stringify({ choices: [{ message: { content: "F".repeat(320 * 1024) } }] })
  const res = await bounded(call(async () => new Response(streamOf(full, { chunk: 4096, onCancel: () => { cancelled = true } }), { headers: jsonHeaders }), { signal: ctrl.signal }), 1000, "R5 headers")
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  const first = await bounded(reader.read(), 1000, "R5 first read")
  assert.equal(first.done, false)
  ctrl.abort()
  const next = await bounded(reader.read().then((r) => ({ done: r.done }), (e) => ({ error: e?.name ?? String(e) })), 500, "R5 read after abort")
  assert.ok(next.done === true || next.error === "AbortError", `下游 read 未结束：${JSON.stringify(next)}`)
  assert.equal(cancelled, true, "转发取消未 cancel 上游 body")
  assert.equal(stats.remove, stats.add, "转发结束后 signal 监听未清理")
})

test("R6 真实 deadline：慢前缀 40ms 内退出 peek，转发继续可用且可取消", { timeout: 3000 }, async () => {
  let cancelled = false
  const ctrl = new AbortController()
  const stats = spySignal(ctrl.signal)
  const began = Date.now()
  const res = await bounded(call(async () => new Response(streamOf('{"error":{"message":"slow"', { stalled: true, onCancel: () => { cancelled = true } }), { headers: jsonHeaders }), { signal: ctrl.signal }), 1000, "R6 peek deadline")
  const elapsed = Date.now() - began
  assert.ok(elapsed >= 30 && elapsed < 600, `deadline 未生效或过慢：${elapsed}ms`)
  assert.equal(res.status, 200, "慢信封不可判时应原样透传")
  const reader = res.body.getReader()
  const first = await bounded(reader.read(), 500, "R6 first forwarded read")
  assert.equal(first.done, false)
  ctrl.abort()
  await bounded(reader.read().catch(() => {}), 500, "R6 read after abort")
  assert.equal(cancelled, true)
  assert.equal(stats.remove, stats.add)
})

test("R7 二进制路径在响应头后仍可取消并清理监听", { timeout: 3000 }, async () => {
  let cancelled = false
  const ctrl = new AbortController()
  const stats = spySignal(ctrl.signal)
  const res = await bounded(call(async () => new Response(streamOf("P".repeat(128 * 1024), { chunk: 2048, onCancel: () => { cancelled = true } }), { headers: { "content-type": "image/png" } }), { signal: ctrl.signal }), 1000, "R7 headers")
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  assert.equal((await bounded(reader.read(), 500, "R7 first read")).done, false)
  ctrl.abort()
  await bounded(reader.read().catch(() => {}), 500, "R7 read after abort")
  assert.equal(cancelled, true)
  assert.equal(stats.remove, stats.add)
})

test("R9 错误体读取阶段取消：499 且 cancel 上游 reader、监听清理", { timeout: 3000 }, async () => {
  let cancelled = false
  const ctrl = new AbortController()
  const stats = spySignal(ctrl.signal)
  const resP = call(async () => new Response(
    new ReadableStream({ start(c) { c.enqueue(enc.encode('{"code":500,"message":"slow"')) }, cancel() { cancelled = true } }),
    { status: 500, headers: jsonHeaders },
  ), { signal: ctrl.signal })
  await sleep(5)
  ctrl.abort()
  const res = await bounded(resP, 500, "R9 abort")
  assert.equal(res.status, 499)
  assert.equal(cancelled, true, "错误体读取取消未 cancel 上游 reader")
  assert.equal(stats.remove, stats.add)
})

test("R10 无 signal 的 HTTP 错误：错误体不被预先 lock，文案完整保留", { timeout: 3000 }, async () => {
  const detail = "upstream-boom-detail-keep-this"
  const res = await bounded(call(async () => new Response(
    streamOf(JSON.stringify({ code: 500, message: detail }), { chunk: 7 }),
    { status: 500, headers: jsonHeaders },
  )), 1000, "R10 headers")
  assert.equal(res.status, 500)
  const body = await bounded(res.json(), 1000, "R10 body")
  assert.ok(String(body?.error?.message ?? "").includes(detail), JSON.stringify(body))
})

test("R11 增量扫描跨 chunk 的转义引号/反斜杠不误闭合（1 字节分块）", { timeout: 3000 }, async () => {
  const full = JSON.stringify({ error: { code: "INVALID_API_KEY", message: 'bad \\"key\\" and \\\\ path' } })
  const res = await bounded(call(async () => new Response(streamOf(full, { chunk: 1 }), { headers: jsonHeaders })), 1000, "R11 headers")
  assert.equal(res.status, 401)
  assert.ok((await res.json())?.error)
})

test("R8 小错误信封与成功信封绿锁", { timeout: 3000 }, async () => {
  const bad = await bounded(call(async () => new Response(streamOf(JSON.stringify({ code: 200, message: "会话已失效" }), { chunk: 8 }), { headers: jsonHeaders })), 1000, "R8 bad")
  assert.ok(bad.status >= 400)
  assert.ok((await bad.json())?.error)
  const good = await bounded(call(async () => new Response(streamOf('{"code":0,"data":{"ok":1}}', { chunk: 4 }), { headers: jsonHeaders })), 1000, "R8 good")
  assert.equal(good.status, 200)
  assert.equal(await good.text(), '{"code":0,"data":{"ok":1}}')
})
