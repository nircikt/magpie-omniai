// audit5-sse-boundary —— 超帽 SSE 帧的边界回归（release-review 确证 7 红 / 3 绿对照）。
// 全部 import 真实 src/relay.mjs；stub fetch + 内存流，零外网、零宿主写回。
// 断言写「应有行为」：修复前跑红 = 缺陷复现，修复后转绿。
//   R5-1  错误码距帧尾 >8KiB、终止符在下一 chunk：不得吞成 200（截断丢标记 + 尾窗取错区域）。
//   R5-2  同类帧在 EOF 无空行结束：EOF 分支必须同样裁决。
//   R5-3  CR-only 终止符：块界判定不得只认 LF。
//   R5-4  标准 CRLF 终止符但标记 >8KiB 之外：证明根因是窗口而非终止符正则。
//   R5-5  合法纯文本 SSE（规范允许非 JSON data）引用错误形状：不得伪造错误。
//   R5-6  response.completed 内嵌 mcp_call status:failed：顶层裁决不得被嵌套字段误伤。
//   R5-7  CR-only 超帽帧后接 completed 帧：截断标记不得泄漏到后续帧。
//   R5-8/9/10 对照：窗口内数字码仍映射 401；转义内容与无超帽帧仍原样透传。
import test from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"

const enc = new TextEncoder()
const URL_CHAT = "https://fixture.invalid/v1/responses"
const KEY = "sk-fixture-sse-boundary"
const relayWith = (impl) => createRelay({
  fetchImpl: impl, getAuth: async () => ({ key: KEY }), tokenOf: (a) => a.key,
  baseURL: "https://fixture.invalid", getHeaders: () => ({}),
})
// 看门狗定时器必须在竞速落定后立即清除：留着会让矩阵每例多等一个完整超时窗口。
const guard = async (p, ms, label) => {
  let timer
  try {
    return await Promise.race([
      p,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`WATCHDOG: ${label} not settled in ${ms}ms`)), ms) }),
    ])
  } finally { clearTimeout(timer) }
}
function chunksRes(parts) {
  const bufs = parts.map((c) => (typeof c === "string" ? enc.encode(c) : c))
  let at = 0
  return new Response(new ReadableStream({
    pull(c) { if (at >= bufs.length) { c.close(); return } c.enqueue(bufs[at++]) },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
}
function sliceRes(text, chunk = 524288) {
  const b = enc.encode(text)
  const parts = []
  for (let i = 0; i < b.length; i += chunk) parts.push(b.subarray(i, Math.min(i + chunk, b.length)))
  return chunksRes(parts)
}
async function settle(res) {
  const reader = res.body.getReader()
  let bytes = 0
  try {
    for (;;) { const { value, done } = await reader.read(); if (done) break; bytes += value.byteLength }
    return { terminated: false, status: res.status, bytes }
  } catch (error) {
    return { terminated: true, status: error?.status ?? null, code: error?.code ?? null, bytes }
  }
}
const open = async (makeRes, label) =>
  guard(relayWith(async () => makeRes())(URL_CHAT, { method: "POST", body: "{}" }), 8000, `${label} headers`)

const X = "x".repeat(1_200_000)      // > CARRY_MAX，触发截断
const PAD = "y".repeat(20_000)       // 把错误标记推出 8KiB 尾窗

test("R5-1: late numeric code with terminator in a later chunk maps to 401", { timeout: 30000 }, async () => {
  const head = `data: {"delta":"${X}","code":401,"message":"${PAD}`
  const out = await guard(settle(await open(() => chunksRes([head, '"}\n\n']), "R5-1")), 25000, "R5-1 drain")
  assert.equal(out.terminated, true, `401 错误帧被吞成 200 正文（${out.bytes} 字节）`)
  assert.equal(out.status, 401, `期望 401，实际 ${out.status}`)
})

test("R5-2: oversized error frame ending at EOF without a blank line still terminates", { timeout: 30000 }, async () => {
  const out = await guard(settle(await open(() => sliceRes(`data: {"delta":"${X}","type":"error","message":"${PAD}"}`), "R5-2")), 25000, "R5-2 drain")
  assert.equal(out.terminated, true, `EOF 无空行的错误帧被吞成 200（${out.bytes} 字节）`)
  assert.ok(out.status >= 400, `期望映射错误，实际 ${out.status}`)
})

test("R5-3: CR-only delimiter ends the oversized frame and terminates the error", { timeout: 30000 }, async () => {
  const out = await guard(settle(await open(() => sliceRes(`data: {"delta":"${X}","type":"error","message":"${PAD}"}\r\r`), "R5-3")), 25000, "R5-3 drain")
  assert.equal(out.terminated, true, `CR-only 终止符的错误帧被吞成 200（${out.bytes} 字节）`)
  assert.ok(out.status >= 400, `期望映射错误，实际 ${out.status}`)
})

test("R5-4: CRLF delimiter with the marker beyond the tail window still terminates", { timeout: 30000 }, async () => {
  const out = await guard(settle(await open(() => sliceRes(`data: {"delta":"${X}","type":"error","message":"${PAD}"}\r\n\r\n`), "R5-4")), 25000, "R5-4 drain")
  assert.equal(out.terminated, true, `合法 CRLF 下标记在窗口外仍被吞成 200（${out.bytes} 字节）`)
  assert.ok(out.status >= 400, `期望映射错误，实际 ${out.status}`)
})

test("R5-5: legitimate plain-text SSE quoting an error shape passes through untouched", { timeout: 30000 }, async () => {
  const text = `data: ${"z".repeat(1_200_000)} here is the doc example {"status":"failed","code":404}\n\n`
  const expected = enc.encode(text).byteLength
  const out = await guard(settle(await open(() => sliceRes(text), "R5-5")), 25000, "R5-5 drain")
  assert.equal(out.terminated, false, `合法纯文本被伪造错误终止：status=${out.status} code=${out.code}`)
  assert.equal(out.bytes, expected, "正文必须完整透传")
})

test("R5-6: completed response with a nested failed item is not a stream error", { timeout: 30000 }, async () => {
  const text = `data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"mcp_call","arguments":"${X}","status":"failed"}]}}\n\n`
  const expected = enc.encode(text).byteLength
  const out = await guard(settle(await open(() => sliceRes(text), "R5-6")), 25000, "R5-6 drain")
  assert.equal(out.terminated, false, `嵌套 status:failed 误伤成功响应：status=${out.status} code=${out.code}`)
  assert.equal(out.bytes, expected)
})

test("R5-7: truncation state does not leak into the next frame (CR-only oversized frame)", { timeout: 30000 }, async () => {
  const first = `data: {"type":"response.output_text.delta","delta":"${X}"}\r\r`
  const second = `data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"mcp_call","status":"failed"}]}}\n\n`
  const expected = enc.encode(first + second).byteLength
  const out = await guard(settle(await open(() => chunksRes([first, second]), "R5-7")), 25000, "R5-7 drain")
  assert.equal(out.terminated, false, `截断标记泄漏到后续帧：status=${out.status} code=${out.code}`)
  assert.equal(out.bytes, expected)
})

test("R5-8 control: numeric code inside the final window still maps to 401", { timeout: 30000 }, async () => {
  const head = `data: {"delta":"${X}","message":"${PAD}`
  const out = await guard(settle(await open(() => chunksRes([head, '","code":401}\n\n']), "R5-8")), 25000, "R5-8 drain")
  assert.equal(out.terminated, true)
  assert.equal(out.status, 401, `期望 401，实际 ${out.status}`)
})

test("R5-9 control: escaped inner error JSON inside a legit delta passes through", { timeout: 30000 }, async () => {
  const text = `data: {"type":"response.output_text.delta","delta":"${X} shape {\\"status\\":\\"failed\\",\\"code\\":404}"}\n\n`
  const expected = enc.encode(text).byteLength
  const out = await guard(settle(await open(() => sliceRes(text), "R5-9")), 25000, "R5-9 drain")
  assert.equal(out.terminated, false, `转义内容被误判：status=${out.status}`)
  assert.equal(out.bytes, expected)
})

test("R5-10 control: small completed frame with a nested failed item passes through", { timeout: 30000 }, async () => {
  const text = `data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"mcp_call","status":"failed"}]}}\n\n`
  const out = await guard(settle(await open(() => sliceRes(text), "R5-10")), 25000, "R5-10 drain")
  assert.equal(out.terminated, false)
  assert.equal(out.bytes, enc.encode(text).byteLength)
})