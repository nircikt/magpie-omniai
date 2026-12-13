// 请求转发 —— 直连 Sub2API 网关（/v1）：立即返回响应头，SSE 错误在流内归一终止。
// 关键事实：
//   - 网关统一输出 OpenAI/Responses 形状；SSE 帧错误可能在 HTTP 200 里。
//   - 不 peek 首帧：慢流/空流不会 504；错误帧在 streamThrough 内 controller.error()。
//   - POST 不重试（重发 = 双倍计费）；出站头白名单，宿主 Key 绝不出站。
import { ApiError, asApiError, errorResponse, errorResponseOf, retryAfterSeconds, readErrorBody, CODES } from "./errors.mjs"

const timeoutEnv = (name, fallback) => {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n >= 0 ? n : fallback
}
const TTFB_TIMEOUT_MS = timeoutEnv("OMNIAI_TTFB_MS", 60_000)     // 0 = 禁用
const IDLE_TIMEOUT_MS = timeoutEnv("OMNIAI_IDLE_MS", 120_000)    // 0 = 禁用
const TOTAL_TIMEOUT_MS = timeoutEnv("OMNIAI_TOTAL_MS", 15 * 60_000) // 0 = 禁用
const IDLE_POLL_MS = 5_000
const ERROR_BODY_MS = timeoutEnv("OMNIAI_ERROR_BODY_MS", 5_000)
const ERROR_BODY_BYTES = 64 * 1024
// 有界前缀探测帽：只用于识别 HTTP 200 顶层业务失败信封；成功正文原样转发，不套此帽。
// 超过此帽仍无法完整解析的错误信封按「不可判 → 原样透传」处理（限制见 review-relay 测试）。
const ERROR_ENVELOPE_BYTES = 256 * 1024
const CARRY_MAX = 1024 * 1024

const BINARY_CT = /(image|audio|video|octet-stream|application\/pdf)/i
const OUTBOUND_HEADERS = new Set(["content-type", "accept", "accept-language", "user-agent", "authorization"])

const cancelReadable = (thing, reason) => {
  try {
    const p = thing?.cancel?.(reason)
    if (p && typeof p.catch === "function") p.catch(() => {})
  } catch { /* 已锁/已关 */ }
}
const abortOf = (signal) => signal?.reason instanceof Error
  ? signal.reason
  : Object.assign(new Error("请求已取消"), { name: "AbortError", code: "cancelled" })

// 真实增量扫描：状态跨 chunk 保留，每个字符只扫一次（O(n) 而非每轮重扫的 O(n²)）。
// end>=0 = 顶层对象/数组已闭合；offset 是该闭合位置在完整 prefixText 中的绝对下标。
function newJsonScan() {
  return { offset: 0, started: false, depth: 0, inString: false, escaped: false, end: -1, invalid: false }
}
function scanJsonChunk(state, text) {
  if (state.end >= 0 || state.invalid) return state.end
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (!state.started) {
      if (/\s/.test(ch)) continue
      if (ch !== "{" && ch !== "[") { state.invalid = true; state.offset += i + 1; return -1 }
      state.started = true
    }
    if (state.inString) {
      if (state.escaped) state.escaped = false
      else if (ch === "\\") state.escaped = true
      else if (ch === '"') state.inString = false
      continue
    }
    if (ch === '"') state.inString = true
    else if (ch === "{" || ch === "[") state.depth++
    else if (ch === "}" || ch === "]") {
      state.depth--
      if (state.depth === 0) { state.end = state.offset + i + 1; return state.end }
      if (state.depth < 0) { state.invalid = true; state.offset += i + 1; return -1 }
    }
  }
  state.offset += text.length
  return -1
}
function parseJsonAt(text, end) {
  if (end <= 0) return null
  try {
    const value = JSON.parse(text.slice(0, end))
    return value && typeof value === "object" ? value : null
  } catch { return null }
}

function mappedFromHeaders(res, payload) {
  const raw = res.headers.get("retry-after")
  return asApiError(res.status, payload, { retryAfter: raw === null ? undefined : retryAfterSeconds(raw) })
}

// 错误体读取也受 caller signal 约束：代理 res.body 让 readErrorBody 用我们持有的 reader，
// abort 时可直接 cancel 挂起的读取；无 signal 时走原路径。
async function readJsonLoose(res, signal) {
  // 无 signal 时绝不先 getReader()：否则 body 被锁，readErrorBody 二次 getReader 抛
  // TypeError 被吞成空文本 → 错误文案/映射丢失（lead review 确证）。
  if (!signal) {
    const { text } = await readErrorBody(res, { timeoutMs: ERROR_BODY_MS, maxBytes: ERROR_BODY_BYTES })
    try { return JSON.parse(text) } catch { return { message: text.slice(0, 800) } }
  }
  const reader = res?.body?.getReader?.()
  if (!reader) {
    const { text } = await readErrorBody(res, { timeoutMs: ERROR_BODY_MS, maxBytes: ERROR_BODY_BYTES })
    try { return JSON.parse(text) } catch { return { message: text.slice(0, 800) } }
  }
  let onAbort = null
  let cancelled = false
  const aborted = new Promise((_, reject) => {
    onAbort = () => { cancelled = true; reject(abortOf(signal)) }
  })
  aborted.catch(() => {})
  if (signal.aborted) onAbort()
  else signal.addEventListener("abort", onAbort, { once: true })
  try {
    const { text } = await Promise.race([
      readErrorBody({ body: { getReader: () => reader } }, { timeoutMs: ERROR_BODY_MS, maxBytes: ERROR_BODY_BYTES }),
      aborted,
    ])
    try { return JSON.parse(text) } catch { return { message: text.slice(0, 800) } }
  } catch {
    if (!cancelled) return { message: "错误体读取失败" }
    cancelReadable(reader)
    return { cancelled: true, message: "请求已取消" }
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

// 200 顶层业务失败信封判定（与 omniai-api.envelopeOk 同口径：code:200 不是成功码，B1）。
// 返回映射后的 ApiError 或 null（成功/不可判）。
function errorEnvelopeOf(res, payload) {
  if (!payload || typeof payload !== "object") return null
  if (payload.error) {
    const msg = payload.error?.message ?? String(payload.error)
    if (msg) return mappedFromHeaders(res, payload)
  }
  const codeStr = String(payload.code ?? "").toLowerCase()
  const successCode = payload.code === undefined || payload.code === null || ["0", "ok", "success"].includes(codeStr)
  if (!successCode && (payload.message != null || payload.success === false)) return mappedFromHeaders(res, payload)
  if (payload.success === false && payload.message != null) return mappedFromHeaders(res, payload)
  return null
}

// 原样转发，但 caller signal 在「已交回 Response 之后」仍绑定整个正文生命周期：
// abort 时 cancel 上游 reader 并让下游 read() 以取消错误结束；正常 EOF/cancel 均摘监听。
function forwardStream(readable, signal, meta) {
  if (!signal || typeof readable?.getReader !== "function") return new Response(readable, meta)
  const reader = readable.getReader()
  let settled = false
  let onAbort = null
  let abortReject = null
  let controller = null
  const abortPromise = new Promise((_, reject) => {
    abortReject = reject
    onAbort = () => fail(abortOf(signal))
  })
  abortPromise.catch(() => {})
  const cleanup = () => {
    if (onAbort && signal) signal.removeEventListener("abort", onAbort)
    onAbort = null
  }
  const fail = (error) => {
    if (settled) return
    settled = true
    cleanup()
    try { abortReject?.(error) } catch { /* race 已 settle */ }
    cancelReadable(reader)
    try { controller?.error(error) } catch { /* controller 已关 */ }
  }
  const stream = new ReadableStream({
    start(c) {
      controller = c
      if (signal.aborted) { fail(abortOf(signal)); return }
      if (onAbort) signal.addEventListener("abort", onAbort, { once: true })
    },
    async pull(c) {
      if (settled) return
      try {
        const r = await Promise.race([reader.read(), abortPromise])
        if (settled) return
        if (r?.done) { settled = true; cleanup(); c.close(); return }
        c.enqueue(r.value)
      } catch (error) { fail(error) }
    },
    cancel(reason) {
      settled = true
      cleanup()
      cancelReadable(reader, reason)
    },
  })
  return new Response(stream, meta)
}

async function sniffJson(res, signal) {
  const headers = new Headers(res.headers)
  headers.delete("content-encoding")
  headers.delete("content-length")
  headers.delete("transfer-encoding")
  const meta = { status: res.status, statusText: res.statusText, headers }
  if (!res.body) {
    const text = await res.text().catch(() => "")
    let payload = null
    try { payload = JSON.parse(text) } catch { payload = null }
    const err = errorEnvelopeOf(res, payload)
    return err ? errorResponseOf(err) : new Response(text, meta)
  }
  // 成功体不得套错误体帽：tee 一支只 peek 有界前缀判错误信封，另一支原样转发完整原始流。
  const [peekBranch, forwardBranch] = res.body.tee()
  let peekReader = null
  let peekTimer = null
  let onAbort = null
  let aborted = false
  let parsed = null
  const scan = newJsonScan()
  const abortPromise = signal ? new Promise((_, reject) => {
    onAbort = () => { aborted = true; reject(abortOf(signal)) }
  }) : null
  abortPromise?.catch(() => {})
  // 真实 deadline：超时立即让 peek 退出；挂起的 read 由 finally 的 cancel 收掉。
  const deadline = new Promise((resolve) => {
    if (ERROR_BODY_MS > 0) peekTimer = setTimeout(() => resolve({ timedOut: true }), ERROR_BODY_MS)
  })
  peekTimer?.unref?.()
  let prefixText = ""
  try {
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    }
    peekReader = peekBranch.getReader()
    const dec = new TextDecoder()
    let bytes = 0
    for (;;) {
      const reads = [peekReader.read()]
      if (abortPromise) reads.push(abortPromise)
      if (ERROR_BODY_MS > 0) reads.push(deadline)
      const r = await Promise.race(reads)
      if (r?.timedOut) break     // 慢信封不可判：原样转发，不再缓冲
      if (r?.done) break
      if (!r.value?.byteLength) continue
      // 严格切片：超预算的 chunk 只取剩余字节，绝不把整个大 chunk 解码进 prefixText。
      const room = ERROR_ENVELOPE_BYTES - bytes
      const slice = r.value.byteLength > room ? r.value.subarray(0, room) : r.value
      bytes += slice.byteLength
      const added = dec.decode(slice, { stream: true })
      prefixText += added
      const end = scanJsonChunk(scan, added)
      if (end > 0) { parsed = parseJsonAt(prefixText, end); break }
      if (bytes >= ERROR_ENVELOPE_BYTES) break
    }
    const tail = dec.decode()
    if (tail) {
      prefixText += tail
      const end = scanJsonChunk(scan, tail)
      if (end > 0) parsed = parseJsonAt(prefixText, end)
    }
  } catch { /* peek 失败按成功转发原始流；abort 走下面的显式判断 */ }
  finally {
    if (peekTimer) clearTimeout(peekTimer)
    if (onAbort && signal) signal.removeEventListener("abort", onAbort)
    cancelReadable(peekReader)
  }
  if (aborted) {
    cancelReadable(forwardBranch)
    return errorResponse(499, CODES.requestCancelled, "请求已取消")
  }
  const err = errorEnvelopeOf(res, parsed)
  if (err) {
    cancelReadable(forwardBranch)
    return errorResponseOf(err)
  }
  return forwardStream(forwardBranch, signal, meta)
}

// SSE 行状态机：LF / CRLF / CR-only 同一实现，EOF 冲刷 tail。
// 关键边界：chunk 正好断在 CRLF 的 \r 与 \n 之间时，末尾 \r 绝不能当行尾提交
// （否则下一块开头的 \n 会被误判成空行 → 事件被提前切断、错误帧漏检）。未到 EOF 先扣住 \r。
export function splitSseFrames(buf, eof = false) {
  const frames = []
  let source = buf
  let held = ""
  if (!eof && source.endsWith("\r")) { source = source.slice(0, -1); held = "\r" }
  let start = 0
  let i = 0
  while (i < source.length) {
    if (source[i] === "\n") {
      frames.push(source.slice(start, i + 1))
      start = i + 1
      i += 1
    } else if (source[i] === "\r") {
      const crlf = source[i + 1] === "\n"
      frames.push(source.slice(start, i + (crlf ? 2 : 1)))
      start = i + (crlf ? 2 : 1)
      i = start
    } else i += 1
  }
  let carry = source.slice(start) + held
  if (eof && carry.trim()) { frames.push(carry); carry = "" }
  return { frames, carry }
}

// 空行（不同换行风格）提交一个 SSE 事件；注释/字段行留在块内。
export function collectSseEvents(carry, text, eof = false) {
  const scanned = splitSseFrames(carry + text, eof)
  const events = []
  let block = ""
  for (const frame of scanned.frames) {
    const line = frame.replace(/(\r\n|\r|\n)$/, "")
    if (line === "") {
      if (block.trim()) events.push(block)
      block = ""
    } else block += frame
  }
  if (eof && block.trim()) events.push(block)
  return { events, carry: scanned.carry, partial: eof ? "" : block }
}

const ERROR_EVENT_TYPES = new Set(["error", "response.failed"])
const ERROR_STATUSES = new Set(["failed", "error"])

// 只按 event 名/type 属于错误集合，或 response.status 属于错误集合判错；
// 嵌套 error 对象不作为判错依据（completed/delta 帧可以携带任意元数据）。
export function errorFromSseBlock(block) {
  const lines = block.split(/\r\n|\r|\n/)
  let eventName = ""
  const dataLines = []
  for (const line of lines) {
    if (/^event:/.test(line)) eventName = line.slice(6).trim()
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
  }
  const raw = dataLines.join("\n")
  let payload = null
  try { payload = JSON.parse(raw) } catch { payload = null }
  const type = String(payload?.type ?? "")
  const status = String(payload?.response?.status ?? "")
  const isError = ERROR_EVENT_TYPES.has(eventName.toLowerCase())
    || ERROR_EVENT_TYPES.has(type.toLowerCase())
    || ERROR_STATUSES.has(status.toLowerCase())
  if (!isError) return null
  const nested = payload && typeof payload === "object" ? (payload.response?.error ?? payload.error ?? null) : null
  const failed = /response\.failed/i.test(`${eventName} ${type}`)
  return {
    error: {
      type: String(nested?.type ?? (failed ? "response_failed" : "stream_error")),
      code: String(nested?.code ?? (failed ? "response_failed" : "stream_error")),
      message: String(nested?.message ?? raw.slice(0, 400)),
    },
  }
}

// peek/carry/errorFromSseBlock 共用同一分帧实现。
export function scanSseError(carry, text, eof = false) {
  const scanned = collectSseEvents(carry, text, eof)
  // 重组顺序必须是 block(partial) 在前、未终止行尾(carry) 在后：颠倒会把下一块的
  // event: error 嵌进 data 行中部 → JSON 解析失败 → 错误帧被当 200 正文吞掉（A1）。
  for (const block of scanned.events) {
    const shaped = errorFromSseBlock(block)
    if (shaped) return { error: shaped, carry: scanned.partial + scanned.carry }
  }
  return { error: null, carry: scanned.partial + scanned.carry }
}

// 立即流式：响应头不等首帧；错误帧在流内归一。空闲/总时长看门狗可禁用，取消必 cancel。
function streamThrough(res, reader, signal) {
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.delete("transfer-encoding")
  const decoder = new TextDecoder()
  const startedAt = Date.now()
  let lastDataAt = startedAt
  let settled = false
  let ctrl
  let onAbort = null
  let carry = ""
  const fail = (err) => {
    if (settled) return
    settled = true
    cleanup()
    try { Promise.resolve(reader.cancel()).catch(() => {}) } catch { /* already closed */ }
    ctrl?.error(err)
  }
  const hasIdle = Number.isFinite(IDLE_TIMEOUT_MS) && IDLE_TIMEOUT_MS > 0
  const hasTotal = Number.isFinite(TOTAL_TIMEOUT_MS) && TOTAL_TIMEOUT_MS > 0
  const watchdog = (hasIdle || hasTotal) ? setInterval(() => {
    if (settled) return
    const now = Date.now()
    if (hasTotal && now - startedAt > TOTAL_TIMEOUT_MS) fail(new ApiError(504, CODES.upstream, "上游事件流总时长超限"))
    else if (hasIdle && now - lastDataAt > IDLE_TIMEOUT_MS) fail(new ApiError(504, CODES.upstream, "上游事件流空闲超时"))
  }, IDLE_POLL_MS) : null
  watchdog?.unref?.()

  function cleanup() {
    if (watchdog) clearInterval(watchdog)
    if (onAbort && signal) signal.removeEventListener("abort", onAbort)
  }

  // pull 驱动：下游不读就不 pull 上游，背压由 ReadableStream HWM 天然传导。
  // 旧 while+microtask pump 会抽干上游、队列无界，且饿死事件循环（看门狗/abort 全失效，实测 OOM）。
  const stream = new ReadableStream({
    start(controller) {
      ctrl = controller
      onAbort = () => fail(new ApiError(499, CODES.requestCancelled, "请求已取消"))
      if (signal?.aborted) { onAbort(); return }
      signal?.addEventListener("abort", onAbort, { once: true })
    },
    async pull(controller) {
      if (settled) return
      try {
        const { value, done } = await reader.read()
        if (done) {
          const tail = scanSseError(carry, decoder.decode(), true)
          if (tail.error) { fail(asApiError(0, tail.error)); return }
          settled = true
          cleanup()
          controller.close()
          return
        }
        const text = decoder.decode(value, { stream: true })
        // 跨 chunk 拆分的 data 行也要续期：用 carry+text 联合判字段行，注释不续期。
        if (/(?:^|[\r\n])(?:data|event|id|retry):/.test(carry + text)) lastDataAt = Date.now()
        if (carry.length + text.length > CARRY_MAX) carry = carry.slice(-64 * 1024)
        const scanned = scanSseError(carry, text)
        carry = scanned.carry
        if (scanned.error) { fail(asApiError(0, scanned.error)); return }
        controller.enqueue(value)
      } catch (err) { fail(err) }
    },
    cancel(reason) {
      settled = true
      cleanup()
      try { return Promise.resolve(reader.cancel(reason)).catch(() => {}) } catch { return undefined }
    },
  })
  return new Response(stream, { status: res.status, statusText: res.statusText, headers })
}

export function createRelay({ fetchImpl, getAuth, tokenOf, baseURL, getHeaders = () => ({}) }) {
  async function rawFetch(url, init, token) {
    const headers = new Headers()
    for (const [k, v] of new Headers(init?.headers ?? {})) {
      if (OUTBOUND_HEADERS.has(k.toLowerCase())) headers.set(k, v)
    }
    for (const [k, v] of Object.entries(getHeaders())) {
      if (OUTBOUND_HEADERS.has(k.toLowerCase())) headers.set(k, v)
    }
    // 宿主 authorization 永远换成站点 Key；cookie/origin/referer/x-forwarded-*/x-magpie-* 已不在白名单
    headers.delete("authorization")
    if (token) headers.set("authorization", `Bearer ${token}`)
    headers.delete("content-length")
    const outer = init?.signal
    const ctrl = new AbortController()
    const onOuterAbort = () => ctrl.abort(outer.reason)
    if (outer?.aborted) ctrl.abort(outer.reason)
    else if (outer) outer.addEventListener("abort", onOuterAbort, { once: true })
    let timer = null
    const abortPromise = new Promise((_, reject) => {
      ctrl.signal.addEventListener("abort", () => reject(ctrl.signal.reason ?? new Error("aborted")), { once: true })
      if (Number.isFinite(TTFB_TIMEOUT_MS) && TTFB_TIMEOUT_MS > 0) {
        timer = setTimeout(() => ctrl.abort(new Error("upstream TTFB timeout")), TTFB_TIMEOUT_MS)
        timer.unref?.()
      }
    })
    try {
      // redirect:"error"：3xx 不得把站点 Key 与用户请求体带出 /v1（loopback 实证同域 307 泄露）。
      return await Promise.race([fetchImpl(url, { ...init, headers, signal: ctrl.signal, redirect: "error" }), abortPromise])
    } finally {
      if (timer) clearTimeout(timer)
      // 请求阶段结束即摘除 outer 监听；响应体阶段的取消由 streamThrough / forwardStream
      // 各自绑定并在 EOF/cancel/abort 时清理，避免长寿命 signal 上累积监听。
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
    // undici 的 new Request(input, init) 不继承 input 的活体 signal（只继承已 aborted 状态）：
    // 宿主以 Request 形传入时必须显式取回，否则取消全失效。
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? request.signal
    if (signal?.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
    const incoming = new URL(request.url)
    const path = incoming.pathname.startsWith("/v1/") ? incoming.pathname : `/v1${incoming.pathname}`
    const target = new URL(path + incoming.search, baseURL)
    const method = request.method
    let body
    if (method !== "GET" && method !== "HEAD") {
      // undici 的 text() 对流式 body 忽略 abort：用受控 reader 逐块与取消/预算竞速，
      // 超时/取消时 cancel 未完成的读取（不留孤儿流）；超时 504、用户取消 499。
      let onBodyAbort = null
      let bodyTimer = null
      let timedOut = false
      const reader = request.body?.getReader?.()
      try {
        const stop = new Promise((_, reject) => {
          const cancel = () => reject(Object.assign(new Error("request body read cancelled"), { name: "AbortError" }))
          if (signal?.aborted) return cancel()
          onBodyAbort = cancel
          signal?.addEventListener("abort", onBodyAbort, { once: true })
          bodyTimer = setTimeout(() => { timedOut = true; reject(new Error("request body read timeout")) }, 45_000)
          bodyTimer.unref?.()
        })
        if (reader) {
          const chunks = []
          for (;;) {
            const { value, done } = await Promise.race([reader.read(), stop])
            if (done) break
            chunks.push(value)
          }
          body = Buffer.concat(chunks).toString("utf8")
        } else {
          body = await Promise.race([request.text(), stop])
        }
      } catch {
        try { const p = reader?.cancel?.(); p?.catch?.(() => {}) } catch { /* 已锁/已关 */ }
        return timedOut
          ? errorResponse(504, CODES.upstream, "请求体读取超时", { "x-magpie-sign-in": "kept" })
          : errorResponse(499, CODES.requestCancelled, "请求已取消")
      } finally {
        if (onBodyAbort && signal) signal.removeEventListener("abort", onBodyAbort)
        if (bodyTimer) clearTimeout(bodyTimer)
      }
    }
    let res
    try {
      res = await rawFetch(target, { method, headers: request.headers, body, signal }, token)
    } catch (error) {
      if (signal?.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
      if (/timeout/i.test(String(error?.message ?? ""))) {
        return errorResponse(504, CODES.upstream, "上游响应头超时", { "x-magpie-sign-in": "kept" })
      }
      return errorResponse(503, CODES.upstream, `连接 OmniAI 失败：${error?.message ?? error}`, { "x-magpie-sign-in": "kept" })
    }
    if (!res.ok) {
      const payload = await readJsonLoose(res, signal)
      if (payload?.cancelled) return errorResponse(499, CODES.requestCancelled, "请求已取消")
      return errorResponseOf(mappedFromHeaders(res, payload))
    }
    const ct = (res.headers.get("content-type") ?? "").toLowerCase()
    if (ct.includes("text/event-stream")) {
      return res.body ? streamThrough(res, res.body.getReader(), signal) : res
    }
    if (BINARY_CT.test(ct)) return res.body
      ? forwardStream(res.body, signal, { status: res.status, statusText: res.statusText, headers: new Headers(res.headers) })
      : res
    return sniffJson(res, signal)
  }
}
