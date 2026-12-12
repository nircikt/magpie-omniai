// 错误映射表 —— 状态码是宿主 failover 的唯一依据
import test from "node:test"
import assert from "node:assert/strict"
import { asApiError, retryAfterSeconds, statusForCode, readErrorBody, CODES } from "../src/errors.mjs"

test("Retry-After：数字封顶 60、0→1、HTTP-date 换算、缺失/负/垃圾回退 60", () => {
  assert.equal(retryAfterSeconds("12"), 12)
  assert.equal(retryAfterSeconds("120"), 60)
  assert.equal(retryAfterSeconds("0"), 1)
  assert.notEqual(retryAfterSeconds("0"), 60)
  assert.equal(retryAfterSeconds("-3"), 60)
  assert.equal(retryAfterSeconds("abc"), 60)
  assert.equal(retryAfterSeconds(null), 60)
  const future = new Date(Date.now() + 20_000).toUTCString()
  const sec = retryAfterSeconds(future)
  assert.ok(sec >= 1 && sec <= 21, String(sec))
})

test("401 认证码集合覆盖站点真实码", () => {
  for (const code of ["API_KEY_REQUIRED", "INVALID_API_KEY", "API_KEY_DISABLED", "USER_NOT_FOUND", "API_KEY_EXPIRED"]) {
    const err = asApiError(401, { code, message: "x" })
    assert.equal(err.status, 401, code)
    assert.equal(err.signIn, "expired", code)
  }
})

test("模型级错误 → 404，绝不动账号", () => {
  const a = asApiError(404, { error: { type: "invalid_request_error", code: "model_not_found", message: "Model \"x\" does not exist" } })
  assert.equal(a.status, 404)
  assert.equal(a.code, CODES.modelUnavailable)
  const b = asApiError(0, { error: { code: "model_not_found", message: "nope" } })
  assert.equal(b.status, 404)
})

test("额度/限流统一 429 + Retry-After；订阅无效也算额度问题", () => {
  for (const code of ["rate_limit_exceeded", "USAGE_LIMIT_EXCEEDED", "API_KEY_QUOTA_EXHAUSTED", "gateway_queue_full", "gateway_concurrency_limit"]) {
    const err = asApiError(429, { code, message: "x" })
    assert.equal(err.status, 429, code)
    assert.ok(err.retryAfter >= 1, code)
  }
  const sub = asApiError(403, { code: "SUBSCRIPTION_INVALID", message: "订阅无效" })
  assert.equal(sub.status, 429)
})

test("403 分组/权限类保留 403 且 kept（换 Key 才有意义，不标账号过期）", () => {
  const err = asApiError(403, { code: "GROUP_NOT_ALLOWED", message: "no" })
  assert.equal(err.status, 403)
  assert.equal(err.signIn, "kept")
})

test("503 瞬时降级 → 503 kept；5xx 不当账号问题", () => {
  const a = asApiError(503, { code: "billing_service_error", message: "down" })
  assert.equal(a.status, 503)
  assert.equal(a.signIn, "kept")
  const b = asApiError(502, { message: "bad gateway" })
  assert.equal(b.status, 502)
})

test("400 透传 invalid_request", () => {
  const err = asApiError(400, { error: { message: "bad json", type: "invalid_request_error" } })
  assert.equal(err.status, 400)
  assert.equal(err.code, CODES.invalidRequest)
})

test("SSE 无 HTTP 状态时按 code 推断", () => {
  assert.equal(statusForCode("USAGE_LIMIT_EXCEEDED"), 429)
  assert.equal(statusForCode("model_not_found"), 404)
  assert.equal(statusForCode("API_KEY_DISABLED"), 401)
  assert.equal(statusForCode("GROUP_DISABLED"), 403)
  assert.equal(statusForCode("billing_service_error"), 503)
  const err = asApiError(0, { error: { code: "rate_limit_exceeded", message: "busy" } })
  assert.equal(err.status, 429)
})

test("401 文案里出现 model 字样仍按认证失败处理（不能当模型级）", () => {
  const err = asApiError(401, { code: "INVALID_API_KEY", message: "Invalid API key for model gpt-5" })
  assert.equal(err.status, 401)
  assert.equal(err.signIn, "expired")
  const err2 = asApiError(401, { code: "API_KEY_DISABLED", message: "model foo does not exist" })
  assert.equal(err2.status, 401)
})

test("错误文案脱敏：Key/Bearer/JWT/密码片段不外泄", async () => {
  const { redact } = await import("../src/errors.mjs")
  const fakeKey = "sk-" + "a".repeat(24)
  const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "c2lnbmF0dXJl"].join(".")
  const dirty = `auth failed key=${fakeKey} header="Bearer abcdefghijk" jwt=${fakeJwt} password:"hunter2"`
  const clean = redact(dirty)
  assert.ok(!clean.includes(fakeKey))
  assert.ok(!clean.includes("Bearer abcdefghijk"))
  assert.ok(!clean.includes("eyJhbGciOiJIUzI1NiJ9"))
  assert.ok(!clean.includes("hunter2"))
})
test("站点停用 chat/completions（chat_completions_disabled）→ 400 protocol_mismatch，文案保留上游指引", () => {
  const e = asApiError(400, { error: { code: "chat_completions_disabled", message: "本站已停用 /v1/chat/completions 接口，请改用 /v1/responses（Responses API）", type: "invalid_request_error" } })
  assert.equal(e.status, 400)
  assert.equal(e.code, CODES.protocolMismatch)
  assert.match(e.message, /\/v1\/responses/)
})

test("协议码无 HTTP 状态时（SSE 帧）也按 400 推断，不落 502", () => {
  assert.equal(statusForCode("chat_completions_disabled"), 400)
})

test("USER_INACTIVE → 403 kept，不再误判账号过期", () => {
  const err = asApiError(401, { code: "USER_INACTIVE", message: "inactive" })
  assert.equal(err.status, 403)
  assert.equal(err.signIn, "kept")
})

test("400 + model not available 文案 → 404 模型级", () => {
  const err = asApiError(400, { error: { code: "invalid_request_error", message: "model xxx is not available in this group" } })
  assert.equal(err.status, 404)
  assert.equal(err.code, CODES.modelUnavailable)
})

test("readErrorBody 有 64KB 上限并截断", async () => {
  const big = "x".repeat(70 * 1024)
  const res = new Response(big, { status: 500, headers: { "content-type": "text/plain" } })
  const result = await readErrorBody(res, { timeoutMs: 5_000, maxBytes: 64 * 1024 })
  assert.equal(result.truncated, true)
  assert.ok(result.text.length <= 64 * 1024)
})