// audit5-relay —— 第四轮独立对抗审计（R4-01..R4-09）确证缺陷的回归门。
// 只 import 真实 src/relay.mjs 与 src/errors.mjs；全部 mock fetch / 内存流，零外网、零宿主写回。
// 断言写「应有行为」：修复前跑红 = 缺陷复现，修复后转绿；DISPROVED 对照一并绿锁。
// 临时根用 mkdtempSync 建、after() 精确删除（绝不 wildcard Remove-Item）。
process.env.OMNIAI_ERROR_BODY_MS = "40"
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRelay } from "../src/relay.mjs"
import { asApiError } from "../src/errors.mjs"

const root = mkdtempSync(join(tmpdir(), "omniai-a5-relay-"))
after(() => { rmSync(root, { recursive: true, force: true }) })

const enc = new TextEncoder()
const KEY = "k-a5-fixture" // 明显假 Key，非 sk- 长串，过 check.mjs 禁扫
const URL_CHAT = "https://fixture.invalid/v1/responses"
const relayWith = (impl) => createRelay({
  fetchImpl: impl,
  getAuth: async () => ({ key: KEY }),
  tokenOf: (a) => a.key,
  baseURL: "https://fixture.invalid",
  getHeaders: () => ({}),
})
const call = (impl, init = {}) => relayWith(impl)(URL_CHAT, { method: "POST", body: "{}", ...init })
const jsonHeaders = { "content-type": "application/json" }
const jsonRes = (payload, status = 200, headers = {}) =>
  new Response(JSON.stringify(payload), { status, headers: { ...jsonHeaders, ...headers } })

function streamOf(bytes, { chunk = 16 * 1024, onCancel, stalled = false } = {}) {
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
const sseRes = (text, opts = {}) =>
  new Response(streamOf(enc.encode(text), opts), { status: 200, headers: { "content-type": "text/event-stream" } })
async function bounded(promise, ms, label) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`WATCHDOG: ${label} 未在 ${ms}ms 内 settle`)), ms)
    })])
  } finally { clearTimeout(timer) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function drain(res) {
  const reader = res.body.getReader()
  const parts = []
  for (;;) { const { value, done } = await reader.read(); if (done) break; parts.push(value) }
  return Buffer.concat(parts)
}
// 真实 AbortSignal + 实例级监听计数（undici Request 构造要求 instanceof AbortSignal）。
function trackingSignal() {
  const ctrl = new AbortController()
  const sig = ctrl.signal
  const fns = new Set()
  const origAdd = sig.addEventListener.bind(sig)
  const origRemove = sig.removeEventListener.bind(sig)
  sig.addEventListener = (type, fn, opts) => { if (type === "abort") fns.add(fn); return origAdd(type, fn, opts) }
  sig.removeEventListener = (type, fn, opts) => { fns.delete(fn); return origRemove(type, fn, opts) }
  Object.defineProperty(sig, "listenerCount", { get: () => fns.size })
  sig.abort = (reason) => ctrl.abort(reason)
  return sig
}
const errorFrame = (msgBytes) =>
  'event: error\ndata: {"error":{"code":"INVALID_API_KEY","message":"' + "x".repeat(msgBytes) + '"}}\n\n'
const DELTA = 'data: {"type":"response.output_text.delta","delta":"hi"}\n\n'
const okSse = () => new Response(streamOf(enc.encode(DELTA)), { status: 200, headers: { "content-type": "text/event-stream" } })

// ---------- R4-01：SSE carry 护栏超限必须 error-first 终止，合法大正文仍完整透传 ----------

test("R4-01a 对照：100KB 错误帧（<1MiB）归一 401 流内错误", { timeout: 15000 }, async () => {
  const res = await bounded(call(async () => sseRes(errorFrame(100_000), { chunk: 65536 })), 5000, "01a headers")
  assert.equal(res.status, 200)
  await assert.rejects(bounded(drain(res), 10000, "01a drain"), (e) => e?.status === 401)
})

test("R4-01b 2MiB 错误帧必须按映射错误终止流（不得吞成 200 正文）", { timeout: 30000 }, async () => {
  let cancelled = false
  const res = await bounded(call(async () => sseRes(errorFrame(2 * 1048576), { chunk: 524288, onCancel: () => { cancelled = true } })), 5000, "01b headers")
  assert.equal(res.status, 200)
  let drained = null
  let threw = null
  try { drained = await bounded(drain(res), 20000, "01b drain") } catch (e) { threw = e }
  assert.ok(threw, `错误帧被吞：drain 完成 ${drained?.length} 字节 200 正文（upstreamCancelled=${cancelled}）`)
  assert.equal(threw?.status, 401, `期望 401 映射错误，实际 ${threw?.status}`)
  assert.equal(cancelled, true, "错误终止必须 cancel 上游 reader")
})

test("R4-01c 2MiB 合法正文必须完整透传（2097222 字节）且不 cancel 上游", { timeout: 30000 }, async () => {
  const text = "data: " + "y".repeat(2097214) + "\n\n"
  assert.equal(enc.encode(text).length, 2097222)
  let cancelled = false
  const res = await bounded(call(async () => sseRes(text, { chunk: 524288, onCancel: () => { cancelled = true } })), 5000, "01c headers")
  assert.equal(res.status, 200)
  const buf = await bounded(drain(res), 20000, "01c drain")
  assert.equal(buf.length, 2097222, "合法大正文被截断")
  assert.equal(cancelled, false, "合法正文不得 cancel 上游")
})

// ---------- R4-02：403 + API_KEY_EXPIRED 保留 403 kept，不标账号过期 ----------

test("R4-02a asApiError(403, API_KEY_EXPIRED) → 403 kept（直调）", () => {
  const err = asApiError(403, { code: "API_KEY_EXPIRED", message: "key expired" })
  assert.equal(err.status, 403)
  assert.equal(err.signIn, "kept")
})

test("R4-02b relay HTTP 403 + API_KEY_EXPIRED → 403 + x-magpie-sign-in: kept", { timeout: 5000 }, async () => {
  const res = await bounded(call(async () => jsonRes({ code: "API_KEY_EXPIRED", message: "key expired" }, 403)), 3000, "02b")
  assert.equal(res.status, 403)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("R4-02c 对照：GROUP_NOT_ALLOWED 403 kept；401 认证码仍 expired；SSE 无状态 API_KEY_EXPIRED 仍 401", { timeout: 5000 }, async () => {
  const grp = await bounded(call(async () => jsonRes({ code: "GROUP_NOT_ALLOWED", message: "no" }, 403)), 3000, "02c grp")
  assert.equal(grp.status, 403)
  assert.equal(grp.headers.get("x-magpie-sign-in"), "kept")
  const auth = asApiError(401, { code: "API_KEY_EXPIRED", message: "x" })
  assert.equal(auth.status, 401)
  assert.equal(auth.signIn, "expired")
  const sse = asApiError(0, { error: { code: "API_KEY_EXPIRED", message: "x" } })
  assert.equal(sse.status, 401, "SSE 无 HTTP 状态时按 code 推断仍 401")
})

// ---------- R4-03：二进制/音频重建 Response 必须剥压缩头 ----------

test("R4-03 二进制三 MIME 重建必须剥 content-encoding/content-length，正文完整", { timeout: 10000 }, async () => {
  const payload = enc.encode("B".repeat(4096))
  for (const ct of ["image/png", "audio/mpeg", "application/octet-stream"]) {
    const res = await bounded(call(async () => new Response(streamOf(payload, { chunk: 1024 }), {
      status: 200,
      headers: { "content-type": ct, "content-encoding": "gzip", "content-length": "99999" },
    })), 3000, `03 ${ct}`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), ct)
    assert.equal(res.headers.get("content-encoding"), null, `${ct} 残留 content-encoding`)
    assert.equal(res.headers.get("content-length"), null, `${ct} 残留 content-length`)
    const buf = await bounded(drain(res), 3000, `03 drain ${ct}`)
    assert.equal(buf.length, payload.length)
  }
})

// ---------- R4-04：上游 204 null-body + JSON ct 必须原样转发 ----------

test("R4-04 上游 204（null body + JSON ct）必须转发 204，不得抛 TypeError", { timeout: 5000 }, async () => {
  const res = await bounded(call(async () => new Response(null, { status: 204, headers: jsonHeaders })), 3000, "04")
  assert.equal(res.status, 204)
  assert.equal(res.body, null)
})

// ---------- R4-05：非 UTF-8 请求体字节必须原样到达上游 ----------

test("R4-05 非 UTF-8 POST body 字节原样转发（ff fe 00 41 80 c0 af）", { timeout: 5000 }, async () => {
  const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x80, 0xc0, 0xaf])
  let sent = null
  const res = await bounded(relayWith(async (_url, init) => {
    sent = init.body
    return jsonRes({ ok: true })
  })(URL_CHAT, { method: "POST", body: bytes, headers: { "content-type": "application/octet-stream" } }), 3000, "05")
  assert.equal(res.status, 200)
  assert.ok(sent != null, "上游未收到 body")
  const got = Buffer.isBuffer(sent) || sent instanceof Uint8Array ? Buffer.from(sent) : Buffer.from(String(sent), "utf8")
  assert.deepEqual([...got], [...bytes], `请求体字节被改写：${got.toString("hex")}`)
})

// ---------- R4-06：200 信封数字业务码必须与字符串码同口径升格 ----------

test("R4-06a 200 + {code:429,message} → 429 + Retry-After（默认 60）", { timeout: 5000 }, async () => {
  const res = await bounded(call(async () => jsonRes({ code: 429, message: "rate limited" })), 3000, "06a")
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "60")
})

test("R4-06b 200 + {code:401,message} → 401 + expired", { timeout: 5000 }, async () => {
  const res = await bounded(call(async () => jsonRes({ code: 401, message: "unauthorized" })), 3000, "06b")
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("R4-06c 200 + {code:429} 上游 Retry-After:12 必须透传", { timeout: 5000 }, async () => {
  const res = await bounded(call(async () => jsonRes({ code: 429, message: "slow" }, 200, { "retry-after": "12" })), 3000, "06c")
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "12")
})

test("R4-06d 对照：字符串码 rate_limit_exceeded 仍 429；code:200 失败信封仍 >=400；code:0 成功仍 200", { timeout: 5000 }, async () => {
  const str = await bounded(call(async () => jsonRes({ code: "rate_limit_exceeded", message: "busy" })), 3000, "06d str")
  assert.equal(str.status, 429)
  assert.ok(str.headers.get("retry-after"))
  const b1 = await bounded(call(async () => jsonRes({ code: 200, message: "会话已失效" })), 3000, "06d b1")
  assert.ok(b1.status >= 400)
  const ok = await bounded(call(async () => jsonRes({ code: 0, message: "success", data: { ok: 1 } })), 3000, "06d ok")
  assert.equal(ok.status, 200)
})

// ---------- R4-07：error 对象空 message 不得豁免 error-first ----------

test("R4-07a 200 + {error:{code:INVALID_API_KEY,message:''}} 必须归一 401", { timeout: 5000 }, async () => {
  const res = await bounded(call(async () => jsonRes({ error: { code: "INVALID_API_KEY", message: "" } })), 3000, "07a")
  assert.equal(res.status, 401)
  assert.ok((await res.json())?.error)
})

test("R4-07b 对照：非空 message 仍 401；BOM 前缀错误信封仍归一", { timeout: 5000 }, async () => {
  const nonEmpty = await bounded(call(async () => jsonRes({ error: { code: "INVALID_API_KEY", message: "bad key" } })), 3000, "07b nonEmpty")
  assert.equal(nonEmpty.status, 401)
  const bomBody = "\uFEFF" + JSON.stringify({ error: { code: "INVALID_API_KEY", message: "bad" } })
  const bom = await bounded(call(async () => new Response(bomBody, { status: 200, headers: jsonHeaders })), 3000, "07b bom")
  assert.equal(bom.status, 401)
})

// ---------- R4-08：连接失败 503 文案必须脱敏 ----------

test("R4-08 连接失败 503 文案不得回显 Key（redact）", { timeout: 5000 }, async () => {
  const fakeKey = "sk-" + "a".repeat(40) // 合成夹具 Key，绝非真实令牌
  const res = await bounded(call(async () => { throw new Error(`connect failed while sending ${fakeKey}`) }), 3000, "08")
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  const body = await res.text()
  assert.ok(!body.includes(fakeKey), `503 文案泄漏 Key：${body.slice(0, 200)}`)
  assert.ok(body.includes("sk-***"), "应替换为 sk-***")
})

// ---------- R4-09：不得把 caller signal 钉进 undici Request（每请求一个永久监听） ----------

test("R4-09a 共享长寿命 signal 上 25 个完成请求后残留监听必须为 0", { timeout: 20000 }, async () => {
  const sig = trackingSignal()
  for (let i = 0; i < 25; i++) {
    const res = await bounded(call(async () => okSse(), { signal: sig }), 3000, `09a h${i}`)
    await bounded(drain(res), 3000, `09a d${i}`)
    assert.equal(sig.listenerCount, 0, `第 ${i + 1} 个请求后残留 ${sig.listenerCount} 个监听`)
  }
  writeFileSync(join(root, "listener-evidence.txt"), "25 completed requests, residual listeners = 0\n")
})

test("R4-09b 预 abort → 499 且不触达上游", { timeout: 5000 }, async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  let fetched = false
  const res = await bounded(call(async () => { fetched = true; return okSse() }, { signal: ctrl.signal }), 3000, "09b")
  assert.equal(res.status, 499)
  assert.equal(fetched, false)
})

test("R4-09c 流中 abort → 下游 read 以 499 错误结束、上游 cancel、监听清零", { timeout: 5000 }, async () => {
  let cancelled = false
  const sig = trackingSignal()
  const res = await bounded(call(async () => sseRes(DELTA, { stalled: true, onCancel: () => { cancelled = true } }), { signal: sig }), 3000, "09c headers")
  const reader = res.body.getReader()
  assert.equal((await bounded(reader.read(), 1000, "09c first")).done, false)
  sig.abort()
  const next = await bounded(reader.read().then((r) => ({ done: r.done }), (e) => ({ status: e?.status, name: e?.name })), 1000, "09c after abort")
  assert.equal(next.status, 499, `流中 abort 未以 499 结束：${JSON.stringify(next)}`)
  assert.equal(cancelled, true, "上游 reader 未 cancel")
  assert.equal(sig.listenerCount, 0)
})

test("R4-09d Request 形输入：活体 signal 取消仍生效，relay 不得新增残留监听", { timeout: 5000 }, async () => {
  const sig = trackingSignal()
  const req = new Request(URL_CHAT, { method: "POST", body: "{}", signal: sig })
  const baseline = sig.listenerCount // 调用方自己构造 Request 钉的监听，非 relay 所加
  const res = await bounded(relayWith(async () => okSse())(req), 3000, "09d headers")
  await bounded(drain(res), 3000, "09d drain")
  assert.ok(sig.listenerCount <= baseline, `Request 形输入新增残留监听：${sig.listenerCount} > ${baseline}`)
  // 活体 signal 取消仍生效：流中 abort → 499 + 上游 cancel
  const sig2 = trackingSignal()
  let cancelled = false
  const req2 = new Request(URL_CHAT, { method: "POST", body: "{}", signal: sig2 })
  const base2 = sig2.listenerCount
  const res2 = await bounded(relayWith(async () => sseRes(DELTA, { stalled: true, onCancel: () => { cancelled = true } }))(req2), 3000, "09d2 headers")
  const reader = res2.body.getReader()
  assert.equal((await bounded(reader.read(), 1000, "09d2 first")).done, false)
  sig2.abort()
  const next = await bounded(reader.read().then((r) => ({ done: r.done }), (e) => ({ status: e?.status })), 1000, "09d2 after abort")
  assert.equal(next.status, 499, `Request 形活体 signal 取消失效：${JSON.stringify(next)}`)
  assert.equal(cancelled, true)
  assert.ok(sig2.listenerCount <= base2)
})