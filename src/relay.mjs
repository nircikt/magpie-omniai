// 请求转发 —— 直连 Sub2API 网关（/v1），SSE 首帧错误守卫 + 流式看门狗 + 业务码归一
//
// 关键事实：
//   - 网关会把 Claude/Gemini 统一转成 OpenAI 形状；流式是标准 SSE，末尾透传 usage 帧
//   - 错误也可能出现在 HTTP 200 的 SSE 里：`event: error` + data {"error":{type,code,message}}
//     —— 必须在下发 200 之前 peek 首帧，否则宿主会把错误当正文（A1 头号灾难）
//   - 静态 Key 的 401 = Key 失效；不重试 POST（重发 = 双倍计费）
import {
  ApiError, asApiError, errorResponse, errorResponseOf, retryAfterSeconds, CODES,
} from "./errors.mjs"

const TTFB_TIMEOUT_MS = Number(process.env.OMNIAI_TTFB_MS) || 60_000   // 等响应头的上限
const IDLE_TIMEOUT_MS = Number(process.env.OMNIAI_IDLE_MS) || 120_000  // 两帧真实数据之间
const PEEK_TIMEOUT_MS = Number(process.env.OMNIAI_PEEK_MS) || 20_000   // 首帧错误侦察预算
const IDLE_POLL_MS = 5_000
const PEEK_MAX_BYTES = 64 * 1024

const BINARY_CT = /(image|audio|video|octet-stream|application\/pdf)/i

function mappedFromHeaders(res, payload) {
  return asApiError(res.status, payload, { retryAfter: retryAfterSeconds(res.headers.get("retry-after")) })
}

async function readJsonLoose(res) {
  const text = await res.text().catch(() => "")
  try { return JSON.parse(text) } catch { return { message: text.slice(0, 800) } }
}

// 只在 200 的非流式路径用：解业务错误信封（OpenAI 形状的 {error:{...}}）
async function sniffJson(res) {
  const text = await res.text().catch(() => "")
  const headers = new Headers(res.headers)
  headers.delete("content-encoding")
  headers.delete("content-length")
  headers.delete("transfer-encoding")
  const repack = () => new Response(text, { status: res.status, statusText: res.statusText, headers })
  let payload
  try { payload = JSON.parse(text) } catch { return repack() }
  if (payload && typeof payload === "object" && payload.error) {
    const msg = payload.error?.message ?? String(payload.error)
    if (msg) return mappedFromHeaders(res, payload)
  }
  return repack()
}

// 解析已收完的 SSE 事件块，找错误帧
// 两套协议都要认：
//   · Chat Completions：`event: error` + data {error:{...}}（旧接口，站点已停用但仍做护栏）
//   · Responses：`event: response.failed` + data {type:"response.failed",response:{error:{...}}}
//                以及 `event: error` + data {type:"error",error:{...}} / {code,message}
function errorFromSseBlock(block) {
  const lines = block.split(/\r?\n/)
  let eventName = ""
  const dataLines = []
  for (const line of lines) {
    if (/^event:/.test(line)) eventName = line.slice(6).trim()
    else if (/^data:/.test(line)) dataLines.push(line.slice(5).replace(/^ /, ""))
  }
  const raw = dataLines.join("\n")
  let payload = null
  try { payload = JSON.parse(raw) } catch { payload = null }
  const type = String(payload?.type ?? "")
  const isErrorEvent = /^error$/i.test(eventName) || /^error$/i.test(type)
  const isFailedEvent = /^response\.failed$/i.test(eventName) || type === "response.failed"
  // Responses 把错误藏在 payload.response.error 里
  const nested = payload && typeof payload === "object" ? (payload.response?.error ?? payload.error ?? null) : null
  const hasError = !!(nested && typeof nested === "object")
  if (!isErrorEvent && !isFailedEvent && !hasError) return null
  // 有正文的帧就不是错误帧（delta 帧常带 response 对象，但 status 仍是 in_progress）
  if (payload && (payload.choices || payload.delta)) return null
  if (payload && type === "response.completed") return null
  const shaped = {
    error: {
      type: String(nested?.type ?? (isFailedEvent ? "response_failed" : "stream_error")),
      code: String(nested?.code ?? (isFailedEvent ? "response_failed" : "stream_error")),
      message: String(nested?.message ?? raw.slice(0, 400)),
    },
  }
  return shaped
}

// 首帧侦察：最多 64KB / PEEK_TIMEOUT_MS；命中错误帧 → 抛 ApiError；否则把已读前缀交还流式转发
async function peekSse(reader, res) {
  const decoder = new TextDecoder()
  let buf = ""
  let bytes = 0
  const deadline = Date.now() + PEEK_TIMEOUT_MS
  while (!buf.includes("\n\n")) {
    if (Date.now() > deadline) {
      const err = new ApiError(504, CODES.upstream, "上游事件流首帧超时")
      err.retryAfter = undefined
      throw err
    }
    const read = reader.read()
    const raced = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new ApiError(504, CODES.upstream, "上游事件流首帧超时")), Math.max(1, deadline - Date.now()))
      read.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
    }).catch(async (error) => {
      await reader.cancel().catch(() => {})
      throw error
    })
    if (raced.done) break
    buf += decoder.decode(raced.value, { stream: true })
    bytes += raced.value?.byteLength ?? 0
    if (bytes > PEEK_MAX_BYTES) break
    const complete = buf.slice(0, buf.lastIndexOf("\n\n") + 2)
    for (const block of complete.split(/\r?\n\r?\n/)) {
      if (!block.trim()) continue
      const payload = errorFromSseBlock(block)
      if (payload) {
        await reader.cancel().catch(() => {})
        throw asApiError(0, payload)
      }
    }
  }
  // 把已读到的完整事件里的错误也查一遍（buf 里可能有多个事件）
  const complete = buf.includes("\n\n") ? buf.slice(0, buf.lastIndexOf("\n\n") + 2) : ""
  for (const block of complete.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue
    const payload = errorFromSseBlock(block)
    if (payload) {
      await reader.cancel().catch(() => {})
      throw asApiError(0, payload)
    }
  }
  return { reader, prefix: buf }
}

// 透传流 + 空闲看门狗 + 调用方取消穿透（取消对象必须是持锁的 reader，不是 locked body）
function streamThrough(res, reader, prefix, signal) {
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.delete("transfer-encoding")
  const decoder = new TextDecoder()
  let lastDataAt = Date.now()
  let settled = false
  let ctrl
  let onAbort = null
  // 跨 chunk 的事件状态：mid-stream 的 `event: error` 也必须被发现（不能当正文透传）
  let carry = ""
  const watchdog = setInterval(() => {
    if (Date.now() - lastDataAt > IDLE_TIMEOUT_MS && !settled) {
      settled = true
      clearInterval(watchdog)
      reader.cancel().catch(() => {})
      ctrl?.error(new ApiError(504, CODES.upstream, "上游事件流空闲超时"))
    }
  }, IDLE_POLL_MS); watchdog.unref?.()

  const cleanup = () => {
    clearInterval(watchdog)
    if (onAbort && signal) signal.removeEventListener("abort", onAbort)
  }

  // 只在完整事件边界上找错误帧；返回 payload 或 null
  const takeError = (text) => {
    carry += text
    const cut = carry.lastIndexOf("\n\n")
    if (cut < 0) {
      if (carry.length > 256 * 1024) carry = carry.slice(-64 * 1024)
      return null
    }
    const complete = carry.slice(0, cut + 2)
    carry = carry.slice(cut + 2)
    for (const block of complete.split(/\r?\n\r?\n/)) {
      if (!block.trim()) continue
      const payload = errorFromSseBlock(block)
      if (payload) return payload
    }
    return null
  }

  const stream = new ReadableStream({
    start(controller) {
      ctrl = controller
      if (prefix) controller.enqueue(new TextEncoder().encode(prefix))
      onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        reader.cancel().catch(() => {})
        controller.error(new ApiError(499, CODES.requestCancelled, "请求已取消"))
      }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener("abort", onAbort, { once: true })
      ;(async () => {
        try {
          while (!settled) {
            const { value, done } = await reader.read()
            if (done) break
            const text = decoder.decode(value, { stream: true })
            // 只有真实数据帧续期；SSE 注释心跳（": ping"）不续期（否则半死流永不超时）
            if (/^(?:data|event|id|retry):/m.test(text)) lastDataAt = Date.now()
            const payload = takeError(text)
            if (payload) {
              settled = true
              cleanup()
              reader.cancel().catch(() => {})
              controller.error(asApiError(0, payload))
              return
            }
            controller.enqueue(value)
          }
          if (!settled) { settled = true; cleanup(); controller.close() }
        } catch (error) {
          if (!settled) {
            settled = true
            cleanup()
            reader.cancel().catch(() => {})
            controller.error(error)
          }
        }
      })()
    },
    cancel(reason) {
      settled = true
      cleanup()
      return reader.cancel(reason).catch(() => {})
    },
  })
  return new Response(stream, { status: res.status, statusText: res.statusText, headers })
}

export function createRelay({ fetchImpl, getAuth, tokenOf, baseURL, getHeaders = () => ({}) }) {
  async function rawFetch(url, init, token) {
    const headers = new Headers(init?.headers ?? {})
    for (const [k, v] of Object.entries(getHeaders())) headers.set(k, v)
    // 宿主可能带自己的 authorization（网关 key），必须换成站点 Key
    headers.delete("authorization")
    headers.delete("x-api-key")
    headers.delete("x-goog-api-key")
    if (token) headers.set("authorization", `Bearer ${token}`)
    headers.delete("content-length")   // body 已被重读为字符串，长度由 fetch 重算
    const outer = init?.signal
    const ctrl = new AbortController()
    const onOuterAbort = () => ctrl.abort(outer.reason)
    if (outer?.aborted) ctrl.abort(outer.reason)
    else if (outer) outer.addEventListener("abort", onOuterAbort, { once: true })
    let timer
    const abortPromise = new Promise((_, reject) => {
      ctrl.signal.addEventListener("abort", () => reject(ctrl.signal.reason ?? new Error("aborted")), { once: true })
      timer = setTimeout(() => ctrl.abort(new Error("upstream TTFB timeout")), TTFB_TIMEOUT_MS); timer.unref?.()
    })
    try {
      return await Promise.race([
        fetchImpl(url, { ...init, headers, signal: ctrl.signal }),
        abortPromise,
      ])
    } finally {
      clearTimeout(timer)
      if (outer) outer.removeEventListener("abort", onOuterAbort)
    }
  }

  return async function relay(input, init) {
    const auth = await getAuth()
    const token = tokenOf(auth)
    let request
    try { request = new Request(input, init) } catch {
      return errorResponse(400, CODES.invalidRequest, "请求无法构造")
    }
    if (request.signal?.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")

    // 统一到站点基址：宿主可能给出任意 origin（baseURL/模型 api.url 都可能）
    const incoming = new URL(request.url)
    const path = incoming.pathname.startsWith("/v1/") ? incoming.pathname : `/v1${incoming.pathname}`
    const target = new URL(path + incoming.search, baseURL)
    const method = request.method
    const body = method === "GET" || method === "HEAD" ? undefined : await request.text()
    const outbound = { method, headers: request.headers, body, signal: request.signal }

    let res
    try {
      res = await rawFetch(target, outbound, token)
    } catch (error) {
      if (request.signal?.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
      if (/timeout/i.test(String(error?.message ?? ""))) {
        return errorResponse(504, CODES.upstream, "上游响应头超时", { "x-magpie-sign-in": "kept" })
      }
      return errorResponse(503, CODES.upstream, `连接 OmniAI 失败：${error?.message ?? error}`, { "x-magpie-sign-in": "kept" })
    }

    if (!res.ok) {
      const payload = await readJsonLoose(res)
      return errorResponseOf(mappedFromHeaders(res, payload))
    }

    const ct = (res.headers.get("content-type") ?? "").toLowerCase()
    if (ct.includes("text/event-stream")) {
      if (!res.body) return res
      const reader = res.body.getReader()
      try {
        const { reader: r, prefix } = await peekSse(reader, res)
        return streamThrough(res, r, prefix, request.signal)
      } catch (error) {
        if (error instanceof ApiError) return errorResponseOf(error)
        return errorResponse(502, CODES.upstream, `上游事件流异常：${error?.message ?? error}`, { "x-magpie-sign-in": "kept" })
      }
    }
    if (BINARY_CT.test(ct)) return res
    return sniffJson(res)
  }
}
