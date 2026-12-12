// v0.2.0 relay 韧性回归：CRLF / CR-only / EOF tail / 立即流式 / 头白名单 / 错误帧严格判定
import { splitSseFrames as split, collectSseEvents as collect, errorFromSseBlock as errBlock } from "../src/relay.mjs"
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

const dataFrame = (event, payload, sep) => `event: ${event}${sep}data: ${JSON.stringify(payload)}${sep}${sep}`
const errFrame = (sep, code, msg) => dataFrame("error", { error: { code, message: msg } }, sep)
const failedFrame = (sep, status = "failed", code = "INVALID_API_KEY") =>
  dataFrame("response.failed", { type: "response.failed", response: { status, error: { code, message: "bad" } } }, sep)
const okFrame = (sep, type, status) => dataFrame(type, { type, response: { status } }, sep)

test("splitSseFrames 共用状态机认 LF / CRLF / CR-only 与 EOF tail", () => {
  assert.deepEqual(split("a\nb\n").frames, ["a\n", "b\n"])
  assert.deepEqual(split("a\r\nb\r\n").frames, ["a\r\n", "b\r\n"])
  // CR-only：非 EOF 时末尾 \r 先扣住（可能是 CRLF 的前半），其余行立刻切出
  const crOnly = split("a\rb\r")
  assert.deepEqual(crOnly.frames, ["a\r"])
  assert.equal(crOnly.carry, "b\r")
  assert.deepEqual(split("a\rb\rc\r", true).frames, ["a\r", "b\r", "c\r"])
  const tail = split("event: error\rdata: x", true)
  assert.equal(tail.frames.length, 2)
  assert.equal(tail.carry, "")
})

test("CRLF 断在 \\r 与 \\n 之间：末尾 \\r 先扣住，不提前切断事件、不漏检错误帧", () => {
  // 未到 EOF：末尾 \r 必须进 carry，不能当行尾提交
  const held = split("event: error\r")
  assert.deepEqual(held.frames, [])
  assert.equal(held.carry, "event: error\r")
  // 下一块以 \n 开头：拼回去仍然是同一行，不是空行边界
  const joined = split(`${held.carry}\ndata: {"x":1}\r\n\r\n`)
  assert.equal(joined.frames.length, 3)
  assert.ok(joined.frames.join("").startsWith("event: error\r\ndata:"))
  // EOF 时扣住的 \r 必须被冲刷，不能吞掉尾部错误帧
  const eof = split("event: error\r", true)
  assert.deepEqual(eof.frames, ["event: error\r"])
  assert.equal(eof.carry, "")
})

test("CRLF 首帧 error 不得 504，流内错误终止", async () => {
  const res = await relayWith(async () => sse([errFrame("\r\n", "rate_limit_exceeded", "busy")]))
    ("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  await assert.rejects(() => res.text(), /rate_limit_exceeded|busy/)
})

test("CRLF 中途 response.failed 不得吞错", async () => {
  const chunks = [okFrame("\r\n", "response.created", "in_progress"), failedFrame("\r\n")]
  const res = await relayWith(async () => sse(chunks))
    ("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  await assert.rejects(() => res.text(), /INVALID_API_KEY|bad/)
})

test("CR-only 慢流不 504：响应头立即返回，首个数据帧晚到仍可正常收完", async () => {
  const chunks = [
    okFrame("\r", "response.created", "in_progress"),
    okFrame("\r", "response.output_text.delta", "in_progress"),
    okFrame("\r", "response.completed", "completed"),
  ]
  const res = await relayWith(async () => sse(chunks))
    ("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /response\.completed/)
  assert.doesNotMatch(text, /504/)
})

test("EOF tail：没有空行结尾的 CR-only error 帧也要触发错误", async () => {
  const tailFrame = dataFrame("error", { error: { code: "rate_limit_exceeded", message: "tail" } }, "\r")
  const res = await relayWith(async () => sse([tailFrame]))
    ("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  await assert.rejects(() => res.text(), /rate_limit_exceeded|tail/)
})

test("errorFromSseBlock 只认 event/type/status，嵌套 error 对象不误判完成帧", () => {
  const completedWithNested = dataFrame("response.completed", {
    type: "response.completed", response: { status: "completed", error: { code: "x" } },
  }, "\n")
  assert.equal(errBlock(completedWithNested), null)
  assert.ok(errBlock(failedFrame("\n", "failed", "rate_limit_exceeded")))
  assert.ok(errBlock(errFrame("\n", "rate_limit_exceeded", "busy")))
  assert.equal(collect("", "event: error\r\n\r\n").events.length, 1)
})

test("出站头白名单：宿主 cookie/origin/referer/x-forwarded-*/x-magpie-* 与宿主 Key 都不出站", async () => {
  let seen = null
  const relay = relayWith(async (_url, init) => {
    seen = init.headers
    return json({ ok: true })
  })
  await relay("https://sub.omniai.cc/v1/models", {
    method: "GET",
    headers: {
      cookie: "session=secret", origin: "http://127.0.0.1", referer: "http://127.0.0.1/",
      "x-forwarded-for": "1.2.3.4", "x-magpie-sign-in": "kept", authorization: "Bearer host-key",
      "content-type": "application/json", accept: "application/json", "accept-language": "zh-CN",
    },
  })
  for (const h of ["cookie", "origin", "referer", "x-forwarded-for", "x-magpie-sign-in"]) {
    assert.equal(seen.get(h), null, h)
  }
  assert.ok(!String(seen.get("authorization")).includes("host-key"))
  assert.equal(seen.get("content-type"), "application/json")
})
