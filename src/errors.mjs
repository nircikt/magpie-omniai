// 错误层 —— Sub2API 网关/用户面的错误归一集中在这里
//
// 事实（源码 Wei-Shaw/sub2api + 站点实测）：
//   - 网关 /v1 错误是 OpenAI/Anthropic 原生信封：{error:{type,code,message,param?}}，无 code/message/data 外壳
//   - 用户面 /api/v1 错误是 {code:<HTTP码或字符串>,message,reason?}；无 token 时 "UNAUTHORIZED"，伪 JWT 时 "INVALID_TOKEN"
//   - 网关 401 码：API_KEY_REQUIRED / INVALID_API_KEY / API_KEY_DISABLED / USER_INACTIVE / USER_NOT_FOUND
//   - 403 码：ACCESS_DENIED / GROUP_DELETED / GROUP_DISABLED / GROUP_NOT_ALLOWED / SUBSCRIPTION_*
//            / API_KEY_EXPIRED / INSUFFICIENT_BALANCE
//   - 429 码：INVALID_AUTH_RATE_LIMITED / USAGE_LIMIT_EXCEEDED / API_KEY_QUOTA_EXHAUSTED
//            / rate_limit_exceeded / gateway_queue_full / gateway_concurrency_limit
//   - 503 码：API_KEY_AUTH_OVERLOADED / billing_service_error
//   - 模型不存在：404 {error:{type:"invalid_request_error",code:"model_not_found"}}
//
// 铁律：静态 Key 的 401 只代表「Key 失效/被禁用」，不代表站点账号过期；
//       但本插件的登录态就是这把 Key，所以对宿主表现为 signIn:expired（重新登录=换 Key）。

export const CODES = {
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  rateLimited: "rate_limited",
  modelUnavailable: "model_unavailable",
  forbidden: "forbidden",
  upstream: "upstream_error",
  invalidRequest: "invalid_request",
  requestCancelled: "request_cancelled",
  protocolMismatch: "protocol_mismatch",
}

// O9：Retry-After 鲁棒解析——0 = 1 秒；数字封顶 60；非数字才试 HTTP-date；缺失/负/非法回退 60
export function retryAfterSeconds(value, nowMs = Date.now(), fallback = 60) {
  const s = String(value ?? "").trim()
  const DEFAULT_FALLBACK = Number.isFinite(fallback) && fallback >= 0 ? Math.round(fallback) : 60
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s)
    if (Number.isFinite(n) && n >= 0) return Math.min(60, Math.max(1, Math.round(n)))
  } else if (s && /[A-Za-z]{3}/.test(s)) {
    const t = Date.parse(s)
    if (Number.isFinite(t)) {
      const sec = Math.ceil((t - nowMs) / 1000)
      if (sec > 0) return Math.min(60, Math.max(1, sec))
    }
  }
  return DEFAULT_FALLBACK
}

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code)
    this.status = status
    this.code = code
    Object.assign(this, extra)
  }
}

// OpenAI 形状错误体（loader.fetch 失败时返回）
export function errorResponse(status, code, message, headers = {}) {
  const safe = status >= 400 && status < 600 ? status : 502
  return new Response(
    JSON.stringify({ error: { message: message || code, type: "api_error", code, status: safe } }),
    { status: safe, headers: { "content-type": "application/json", ...headers } },
  )
}

export function errorResponseOf(error) {
  const headers = {}
  if (error.retryAfter) headers["retry-after"] = String(error.retryAfter)
  if (error.signIn === "expired") headers["x-magpie-sign-in"] = "expired"
  if (error.signIn === "kept") headers["x-magpie-sign-in"] = "kept"
  return errorResponse(error.status, error.code, error.message, headers)
}

const AUTH_FAIL = new Set([
  "API_KEY_REQUIRED", "INVALID_API_KEY", "API_KEY_DISABLED", "USER_NOT_FOUND",
  "API_KEY_EXPIRED", "UNAUTHORIZED", "INVALID_TOKEN", "session_expired", "invalid_api_key",
])
const RATE_CODES = new Set([
  "INVALID_AUTH_RATE_LIMITED", "USAGE_LIMIT_EXCEEDED", "API_KEY_QUOTA_EXHAUSTED",
  "rate_limit_exceeded", "gateway_queue_full", "gateway_concurrency_limit",
  "rate_limit_error", "insufficient_quota",
])
const BALANCE_CODES = new Set(["INSUFFICIENT_BALANCE", "SUBSCRIPTION_NOT_FOUND", "SUBSCRIPTION_INVALID"])
const TRANSIENT_CODES = new Set(["API_KEY_AUTH_OVERLOADED", "billing_service_error"])
// 站点停用旧协议：说明插件/客户端用错了接口族（Responses vs Chat Completions），不是用户请求有错
const PROTOCOL_CODES = new Set(["chat_completions_disabled", "responses_disabled", "messages_disabled"])
const MODEL_TEXT = /model\s+"?[^"]+"?\s+(?:does not exist|is not available|not available)|not available for this group|model[_ ]not[_ ]found|模型不存在|模型不可用|unsupported model|model not supported/i

// 把上游 code 映射到 HTTP 状态（SSE 里的 event:error 也需要它，因为那里没有 HTTP 状态）
export function statusForCode(code, fallback = 0) {
  const c = String(code ?? "")
  if (AUTH_FAIL.has(c)) return 401
  if (RATE_CODES.has(c) || BALANCE_CODES.has(c)) return 429
  if (c === "model_not_found" || /model_not_found/i.test(c)) return 404
  if (c === "ACCESS_DENIED" || /^GROUP_/.test(c)) return 403
  if (TRANSIENT_CODES.has(c)) return 503
  if (PROTOCOL_CODES.has(c)) return 400
  if (/rate_limit/i.test(c)) return 429
  return fallback
}

// 脱敏：上游文案可能回显 Key / Bearer / JWT / 密码片段，进 GUI 或日志前必须洗一遍
export function redact(text) {
  return String(text ?? "")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "Bearer ***")
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, "***JWT***")
    .replace(/("?password"?\s*[:=]\s*)"[^"]*"/gi, "$1\"***\"")
    .slice(0, 600)
}

// 先模型级、再认证、再额度/限流、再服务端
export function asApiError(status, payload, { retryAfter } = {}) {
  const errObj = payload && typeof payload.error === "object" && payload.error ? payload.error : null
  const code = String(
    (errObj && (errObj.code ?? errObj.type)) ?? payload?.code ?? payload?.error_code ?? "",
  )
  const msg = redact(
    (errObj && errObj.message) ?? payload?.message ?? payload?.error_msg ?? (typeof payload?.error === "string" ? payload.error : "") ?? "",
  )
  const text = `${code} ${msg}`

  // 认证失败必须是第一判据：401 的错误文案里偶尔也带 "model ... not available"，
  // 若先判模型级，会把失效 Key 当成模型问题 → 账号不换号、无限 401。
  if (code === "USER_INACTIVE") {
    return new ApiError(403, code, msg || "账号未激活", { signIn: "kept" })
  }

  // 200/无状态信封的数字业务码（400–599）升格为同名 HTTP 状态（R4-06）：
  // {code:429}→429+Retry-After、{code:401}→401+expired，与字符串码同族同口径；
  // code:200 不在升格区间，仍按失败信封归一（B1 口径不变）。必须先于认证分支，
  // 升格出的 401 才能走 expired 语义。
  if ((status === 200 || status === 0) && /^\d{3}$/.test(code)) {
    const n = Number(code)
    if (n >= 400 && n < 600) status = n
  }

  // 403 是 Key/分组/订阅的状态错误：保留 403 kept，不升格 401（R4-02，README 行 2）；
  // API_KEY_EXPIRED 等认证码只在真 401 / 无 HTTP 状态（SSE）时才标 expired。
  if (status === 401 || (AUTH_FAIL.has(code) && status !== 404 && status !== 403)) {
    return new ApiError(401, CODES.sessionExpired, msg || "API Key 已失效，请重新登录 OmniAI", { signIn: "expired" })
  }
  if (status === 400 && MODEL_TEXT.test(text)) {
    return new ApiError(404, CODES.modelUnavailable, msg || "模型不可用", { signIn: "kept" })
  }
  if (status === 404 || status === 0 || status === 200) {
    if (MODEL_TEXT.test(text)) return new ApiError(404, CODES.modelUnavailable, msg || "模型不可用")
  }

  // 协议族用错（站点只留 Responses）：原样透出上游指引，别让用户看到笼统 "请求无效"
  if (PROTOCOL_CODES.has(code)) {
    return new ApiError(400, CODES.protocolMismatch, msg || "站点已停用该协议，请改用 Responses API")
  }

  if (BALANCE_CODES.has(code)) {
    return new ApiError(429, CODES.rateLimited, msg || "订阅额度或余额不足", { retryAfter: retryAfter ?? 60 })
  }
  if (status === 429 || RATE_CODES.has(code)) {
    return new ApiError(429, CODES.rateLimited, msg || "上游限流", { retryAfter: retryAfter ?? 60 })
  }
  if (status === 403) {
    // 403 是 Key/分组/订阅的状态错误：保留状态码，不标账号过期（换 Key 才有意义）
    return new ApiError(403, code || CODES.forbidden, msg || "无权访问该模型", { signIn: "kept" })
  }
  if (TRANSIENT_CODES.has(code) || status === 503) {
    return new ApiError(503, CODES.upstream, msg || "上游暂时不可用", { signIn: "kept" })
  }
  if (status >= 500) return new ApiError(status, CODES.upstream, msg || "上游错误")
  if (status === 400) return new ApiError(400, CODES.invalidRequest, msg || "请求无效")
  if (status > 0) return new ApiError(status, code || CODES.invalidRequest, msg || "请求失败")
  // 无 HTTP 状态（SSE error 帧）：按 code 推断
  const mapped = statusForCode(code, 502)
  if (mapped === 401) return new ApiError(401, CODES.sessionExpired, msg || "API Key 已失效", { signIn: "expired" })
  if (mapped === 429) return new ApiError(429, CODES.rateLimited, msg || "上游限流", { retryAfter: retryAfter ?? 60 })
  if (mapped === 404) return new ApiError(404, CODES.modelUnavailable, msg || "模型不可用")
  if (mapped === 403) return new ApiError(403, code || CODES.forbidden, msg || "无权访问", { signIn: "kept" })
  if (mapped === 503) return new ApiError(503, CODES.upstream, msg || "上游暂时不可用", { signIn: "kept" })
  return new ApiError(502, code || CODES.upstream, msg || "上游错误")
}

// 统一错误体读取：5s 空闲/总量上限 + 64KB 体积上限，任何路径不走裸 res.text()
export async function readErrorBody(res, {
  timeoutMs = 5_000,
  maxBytes = 64 * 1024,
} = {}) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5_000
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 64 * 1024
  const reader = res?.body?.getReader?.()
  if (!reader) return { text: "", truncated: false }
  const chunks = []
  let size = 0
  let timer = null
  let armed = false
  let timedOut = false
  const arm = () => {
    if (armed) return
    armed = true
    timedOut = false
    timer = setTimeout(() => {
      timedOut = true
      reader.cancel().catch(() => {})
    }, ms)
    // 看门狗必须持住事件循环（不 unref）：Node22 上挂起的 reader.read() 不持引用，
    // unref 后循环先于护栏退出，整个读取永挂（第四轮 Node22 矩阵 9 例取消实证）。
    // finally/读毕都会 clearTimeout，不会拖住正常退出。
  }
  try {
    while (true) {
      arm()
      const { value, done } = await reader.read()
      const readTimedOut = timedOut
      if (timer) { clearTimeout(timer); timer = null; armed = false }
      if (readTimedOut) {
        await reader.cancel().catch(() => {})
        return { text: Buffer.concat(chunks, size).toString("utf8"), truncated: true }
      }
      if (done) break
      if (!value?.byteLength) continue
      const prev = size
      size += value.byteLength
      if (size > cap) {
        // 超帽：用当前块真实字节填满 cap（单块超帽不清空、跨块不 NUL 填充）。
        chunks.push(value.subarray(0, cap - prev))
        await reader.cancel().catch(() => {})
        return { text: Buffer.concat(chunks, cap).toString("utf8"), truncated: true }
      }
      chunks.push(value)
      // 恰好达到上限需一次有时限的 EOF 探测；仅保存 cap 字节，不聚合探测块。
      if (size === cap) {
        // 恰帽多读一次判 EOF：完整体恰好等于帽不得误判 truncated（恰 1MiB 合法目录实证）。
        arm()
        const nxt = await reader.read()
        const probeTimedOut = timedOut
        if (timer) { clearTimeout(timer); timer = null; armed = false }
        await reader.cancel().catch(() => {})
        // 超时 cancel 会让 read() 以 done:true 收尾：这不是真 EOF，仍标 truncated。
        return { text: Buffer.concat(chunks, cap).toString("utf8"), truncated: probeTimedOut || !nxt.done }
      }
    }
    return { text: Buffer.concat(chunks, size).toString("utf8"), truncated: false }
  } catch {
    await reader.cancel().catch(() => {})
    return { text: Buffer.concat(chunks).toString("utf8"), truncated: true }
  } finally {
    if (timer) clearTimeout(timer)
  }
}
