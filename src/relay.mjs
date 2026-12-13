// 请求转发 —— 直连 Sub2API 网关（/v1）：立即返回响应头，SSE 错误在流内归一终止。
// 关键事实：
//   - 网关统一输出 OpenAI/Responses 形状；SSE 帧错误可能在 HTTP 200 里。
//   - 不 peek 首帧：慢流/空流不会 504；错误帧在 streamThrough 内 controller.error()。
//   - POST 不重试（重发 = 双倍计费）；出站头白名单，宿主 Key 绝不出站。
import { ApiError, asApiError, errorResponse, errorResponseOf, retryAfterSeconds, readErrorBody, redact, CODES } from "./errors.mjs"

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
    // error-first：error 对象即错误，空 message 不得豁免（R4-07）；
    // 具体状态/文案由 asApiError 归一（无 message 时回退 code）。
    return mappedFromHeaders(res, payload)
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
    // null-body 状态（204/205/304）不得带正文重建：new Response("", {status:204}) 抛 TypeError（R4-04）。
    if (res.status === 204 || res.status === 205 || res.status === 304) return new Response(null, meta)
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
  // 看门狗不 unref（Node22 教训）：挂起 read 不持事件循环引用时，unref 会让定时器永不触发、
  // 事件循环先排空 → 测试 cancelledByParent。finally 必 clearTimeout，无泄漏。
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

// 超帽未终止事件的 error-first 判定（R4-01）：护栏触发时块前缀仍完整在 carry 头部，
// 按 event 名 / data 头部形状识别错误帧并映射退出；普通超大正文返回 null，
// 只截断 carry 保内存，原始字节继续完整透传（不 cancel 上游）。
// 错误信号可能在 data 头部，也可能在大 message 之后/帧尾（复审 R4-01 补）：
// 头尾各取一个窗口扫描；code 既认字符串也认三位数字（401/429…），数字码交 asApiError 升格。
const FIELD_CAP = 256
const MESSAGE_CAP = 400
const AUTH_CODE_RE = /AUTH|UNAUTHORIZED|INVALID[_A-Z]*(KEY|TOKEN)|EXPIRED|FORBIDDEN|NOT_ALLOWED|USER_INACTIVE/i

function createFrameWatcher() {
  // SSE 行状态：field 是冒号前的字段名，kind 决定本行余下字符的去向。
  let field = "", kind = "", lineLen = 0, skipSpace = false, pendingCR = false
  let eventName = ""
  // data JSON 状态：只认顶层对象/数组开头；非 JSON 正文判 invalid 后全程忽略。
  let jsonStarted = false, jsonInvalid = false
  let depth = 0, expectKey = false
  const isObj = [], parentKey = []
  let inStr = false, strIsKey = false, strTarget = "", esc = false, buf = ""
  let inNum = false, numBuf = "", numTarget = ""
  let pendingKey = ""
  let truncated = false
  const rec = { type: "", code: "", status: "", responseStatus: "", errorCode: "", errorType: "", errorMessage: "" }

  // 只登记顶层键与 response./error. 两条已知路径；其余层级一律不记。
  const targetOf = (d, k) => {
    if (d === 1) return k === "type" || k === "code" || k === "status" ? k : ""
    if (d === 2 && parentKey[2] === "response" && k === "status") return "responseStatus"
    if (d === 2 && parentKey[2] === "error") {
      if (k === "code") return "errorCode"
      if (k === "type") return "errorType"
      if (k === "message") return "errorMessage"
    }
    return ""
  }

  function jsonFeed(ch) {
    // 非 JSON 正文一旦判定即永久早退：后续出现的 "{" 不得重启解析（纯文本引用错误形状会误伤）。
    if (jsonInvalid) return
    if (inStr) {
      if (esc) { esc = false; if (strIsKey ? buf.length < 64 : strTarget && buf.length < MESSAGE_CAP) buf += ch }
      else if (ch === "\\") esc = true
      else if (ch === '"') {
        inStr = false
        if (strIsKey) pendingKey = buf
        else if (strTarget) rec[strTarget] = buf.slice(0, strTarget === "errorMessage" ? MESSAGE_CAP : FIELD_CAP)
        buf = ""
      } else if (strIsKey ? buf.length < 64 : strTarget && buf.length < MESSAGE_CAP) buf += ch
      return
    }
    if (inNum) {
      if ((ch >= "0" && ch <= "9") || ch === "e" || ch === "E" || ch === "+" || ch === "-" || ch === ".") {
        if (numBuf.length < 16) numBuf += ch
        return
      }
      inNum = false
      if (numTarget) rec[numTarget] = numBuf.slice(0, FIELD_CAP)
      numBuf = ""
    }
    if (!jsonStarted) {
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") return
      if (ch !== "{" && ch !== "[") { jsonInvalid = true; return }
      jsonStarted = true
    }
    if (ch === '"') {
      inStr = true
      buf = ""
      strIsKey = expectKey && isObj[depth] === true
      strTarget = strIsKey ? "" : targetOf(depth, pendingKey)
      return
    }
    if (ch === "{" || ch === "[") {
      depth++
      // 容器上下文只保留前 3 层：targetOf 的固定路径最深到 depth 2，
      // 更深的嵌套只加 depth 计数、不分配栈条目，避免把 bounded carry 换成无界内存。
      if (depth <= 3) {
        isObj[depth] = ch === "{"
        parentKey[depth] = pendingKey
        expectKey = ch === "{"
      } else {
        expectKey = false
      }
      return
    }
    if (ch === "}" || ch === "]") { depth--; expectKey = false; return }
    if (ch === ":") { expectKey = false; return }
    if (ch === ",") { expectKey = isObj[depth] === true; pendingKey = ""; return }
    if (!expectKey && ((ch >= "0" && ch <= "9") || ch === "-")) {
      inNum = true
      numBuf = ch
      numTarget = targetOf(depth, pendingKey)
    }
  }

  function verdictOf() {
    const ev = eventName.trim().toLowerCase()
    const type = rec.type.toLowerCase()
    const numeric = /^\d{3}$/.test(rec.code) ? Number(rec.code) : NaN
    const codeError = (Number.isFinite(numeric) && numeric >= 400 && numeric < 600)
      || (!!rec.code && AUTH_CODE_RE.test(rec.code))
    if (!ERROR_EVENT_TYPES.has(ev) && !ERROR_EVENT_TYPES.has(type)
      && !ERROR_STATUSES.has(rec.responseStatus.toLowerCase()) && !codeError) return null
    const failed = ev === "response.failed" || type === "response.failed"
    return {
      error: {
        type: rec.errorType || (failed ? "response_failed" : "stream_error"),
        code: String(rec.errorCode || rec.code || (failed ? "response_failed" : "stream_error")),
        message: rec.errorMessage || "",
      },
    }
  }

  function resetBlock() {
    eventName = ""
    truncated = false
    jsonStarted = false
    jsonInvalid = false
    depth = 0
    expectKey = false
    isObj.length = 0
    parentKey.length = 0
    inStr = false
    strIsKey = false
    strTarget = ""
    esc = false
    buf = ""
    inNum = false
    numBuf = ""
    numTarget = ""
    pendingKey = ""
    for (const k of Object.keys(rec)) rec[k] = ""
  }

  function endLine(state) {
    if (lineLen === 0) {
      // 空行＝事件块界。只留首个「被截断且判定为错误」的裁决：
      // 空行密集的大 chunk 不再按块数分配对象，内存与块数无关。
      if (truncated && !state.error) { const v = verdictOf(); if (v) state.error = v.error }
      resetBlock()
    } else if (kind === "data") jsonFeed("\n")     // 多条 data 行按 SSE 规范以 \n 连接
    field = ""
    kind = ""
    lineLen = 0
    skipSpace = false
  }

  return {
    markTruncated() { truncated = true },
    // 超帽帧内已记录到明确错误字段时立即给出裁决：不等帧尾/EOF，
    // 好让 cancel 落在上游仍活跃的时候（流已 close 后 cancel 不再触发上游 cancel）。
    pending() { return truncated ? verdictOf() : null },
    feed(text) {
      const ended = { error: null }
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]
        // CR 立即收行；紧跟的 LF 属于同一个 CRLF，不重复收行。
        if (pendingCR) { pendingCR = false; if (ch === "\n") continue }
        if (ch === "\r") { pendingCR = true; endLine(ended); continue }
        if (ch === "\n") { endLine(ended); continue }
        lineLen++
        if (kind === "") {
          if (ch === ":") {
            kind = field === "data" ? "data" : field === "event" ? "event" : "other"
            skipSpace = true
            continue
          }
          if (field.length < 16) field += ch
          continue
        }
        if (skipSpace) { skipSpace = false; if (ch === " ") continue }
        if (kind === "event") { if (eventName.length < 128) eventName += ch; continue }
        if (kind === "data") jsonFeed(ch)
      }
      return ended
    },
    // EOF：未以空行收尾的最后一块同样要裁决（R5-2）。
    finish() {
      const ended = { error: null }
      pendingCR = false
      endLine(ended)
      // 无空行收尾的最后一块：endLine 只在空行裁决，这里补裁当前块（R5-2）。
      if (truncated && !ended.error) { const v = verdictOf(); if (v) ended.error = v.error }
      return ended
    },
  }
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
  // 增量顶层字段探测器：截断之前记录本帧顶层错误字段，块界与 EOF 统一裁决（R5）。
  const watcher = createFrameWatcher()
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
  // 不 unref：挂起流 read 不持 ref 时看门狗必须能触发（Node22 教训）；cleanup 必 clearInterval。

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
          // EOF 也要裁决被截断的最后一块：无空行收尾时主路径永远解析不出错误（R5-2）。
          const fin = watcher.finish()
          if (fin.error) { fail(asApiError(0, fin.error)); return }
          settled = true
          cleanup()
          controller.close()
          return
        }
        const text = decoder.decode(value, { stream: true })
        // 跨 chunk 拆分的 data 行也要续期：用 carry+text 联合判字段行，注释不续期。
        if (/(?:^|[\r\n])(?:data|event|id|retry):/.test(carry + text)) lastDataAt = Date.now()
        // 先喂探测器再截断：错误标记何时到达都被记录，截断只影响 carry，不影响裁决依据。
        const clamped = carry.length + text.length > CARRY_MAX
        if (clamped) watcher.markTruncated()
        const ended = watcher.feed(text)
        // 超帽帧内已记录到明确错误字段：立即裁决并 cancel 仍活跃的上游，
        // 不等帧尾/EOF（流 close 后 cancel 不再触发上游 cancel，R4-3a/R4-01b）。
        const early = watcher.pending()
        if (early?.error) { fail(asApiError(0, early.error)); return }
        if (clamped) carry = carry.slice(-64 * 1024)
        const scanned = scanSseError(carry, text)
        carry = scanned.carry
        // scan 之后再夹一次：单 chunk 大于 CARRY_MAX 时 1MiB 上界依然成立。
        if (carry.length > CARRY_MAX) { carry = carry.slice(-64 * 1024); watcher.markTruncated() }
        if (scanned.error) { fail(asApiError(0, scanned.error)); return }
        // 帧终了：仅当本帧被截断（主路径无法完整解析）才用顶层字段裁决，正常帧口径不变。
        if (ended.error) { fail(asApiError(0, ended.error)); return }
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
        // 不 unref：TTFB 看门狗须在挂起 fetch 不持 ref 时仍能触发（Node22 教训）；finally 必清。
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
    // 不把 caller signal 交给 undici Request 构造（R4-09）：它会 addAbortListener 钉一个
    // 永不移除的监听，长寿命共享 signal 上每请求线性累积。取消语义由下方显式提取的
    // signal 承担（rawFetch / streamThrough / forwardStream 各自绑定并清理）。
    const { signal: initSignal, ...restInit } = init ?? {}
    try { request = new Request(input, restInit) } catch {
      return errorResponse(400, CODES.invalidRequest, "请求无法构造")
    }
    // undici 的 new Request(input, init) 不继承 input 的活体 signal（只继承已 aborted 状态）：
    // 宿主以 Request 形传入时必须显式取回，否则取消全失效。
    const signal = initSignal ?? (input instanceof Request ? input.signal : undefined) ?? request.signal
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
          // 不 unref：请求体看门狗须在挂起 read 不持 ref 时仍能触发（Node22 教训）；finally 必清。
        })
        if (reader) {
          const chunks = []
          for (;;) {
            const { value, done } = await Promise.race([reader.read(), stop])
            if (done) break
            chunks.push(value)
          }
          // 字节保真（R4-05）：合法 UTF-8 保持字符串形态（宿主 JSON 契约，重编码字节不变）；
          // 非法序列绝不能经 toString("utf8") 替换损坏，按原始 Buffer 原样转发。
          // 合法 BOM（EF BB BF）：TextDecoder 默认剥 BOM，decode 后查 \uFEFF 永假（死分支），
          // 直接查 buf 前三字节；命中即按原始 Buffer 保真，避免宿主序列化再剥一次。
          const buf = Buffer.concat(chunks)
          try { body = (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) ? buf : new TextDecoder("utf-8", { fatal: true }).decode(buf) } catch { body = buf }
        } else {
          const buf = Buffer.from(await Promise.race([request.arrayBuffer(), stop]))
          try { body = (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) ? buf : new TextDecoder("utf-8", { fatal: true }).decode(buf) } catch { body = buf }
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
      // 连接失败文案同样脱敏（R4-08）：fetch 错误可能回显 Key，绝不进 GUI。
      return errorResponse(503, CODES.upstream, redact(`连接 OmniAI 失败：${error?.message ?? error}`), { "x-magpie-sign-in": "kept" })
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
    if (BINARY_CT.test(ct)) {
      if (!res.body) return res
      // 二进制/音频重建同样剥压缩头（R4-03）：undici 已解压，保留 content-encoding/
      // content-length 会让宿主二次解码/按旧长度截断；与 SSE/JSON 路径同口径。
      const headers = new Headers(res.headers)
      headers.delete("content-encoding")
      headers.delete("content-length")
      headers.delete("transfer-encoding")
      return forwardStream(res.body, signal, { status: res.status, statusText: res.statusText, headers })
    }
    return sniffJson(res, signal)
  }
}
