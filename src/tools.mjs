// 同包 tool 钩子：只读站点能力 + 少量确认型写操作。凭据复用本插件 getAuth；
// HTTP 出口复用宿主注入 fetch；ctx.abort/opts.signal 一律透传。
// 端点是 Sub2API 用户面（JWT，/api/v1）和网关（Key，/v1）；错误信息绝不 String(object)。
import { API, BASE } from "./provider.mjs"
import { tokenOf, jwtUsable } from "./auth.mjs"
import { SiteError, isAuthCode, listOf, effectiveStatus } from "./omniai-api.mjs"
import { acquireClaim, settleClaim } from "./redeem-claims.mjs"
import { accountKeyOf } from "./scheduler.mjs"

const TOOL_TIMEOUT_MS = 45_000
const UA = "magpie-omniai tool/0.3.2"

const str = (v, max = 500) => String(v ?? "").trim().slice(0, max)
const errText = (e) => {
  if (typeof e?.message === "string") return e.message
  if (typeof e?.code === "string") return e.code
  return "unknown error"
}

function signalOf(ctx, opts = {}) {
  const signals = [ctx?.abort, opts?.signal, ctx?.signal, ctx?.opts?.signal].filter(
    (s) => s && typeof s.addEventListener === "function" && typeof s.aborted === "boolean"
  )
  return signals.length ? AbortSignal.any(signals) : undefined
}

function throwIfAborted(ctx, opts) {
  if (signalOf(ctx, opts)?.aborted) throw Object.assign(new Error("请求已取消"), { name: "AbortError", code: "cancelled" })
}

async function timedFetch(fetchImpl, url, init, ctx, opts = {}, consume = (res) => res) {
  const ctrl = new AbortController()
  const external = signalOf(ctx, opts)
  const merged = external ? AbortSignal.any([external, ctrl.signal]) : ctrl.signal
  throwIfAborted(ctx, opts)
  let timer, onAbort
  const stopped = new Promise((_, reject) => {
    onAbort = () => reject(Object.assign(new Error("请求已取消"), { name: "AbortError", code: "cancelled" }))
    external?.addEventListener("abort", onAbort, { once: true })
    timer = setTimeout(() => {
      ctrl.abort()
      reject(Object.assign(new Error("站点请求超时"), { code: "timeout" }))
    }, Math.max(1, Math.min(TOOL_TIMEOUT_MS, (opts?.deadline ?? (Date.now() + TOOL_TIMEOUT_MS)) - Date.now())))
  })
  try {
    return await Promise.race([
      Promise.resolve().then(() => { throwIfAborted(ctx, opts); return fetchImpl(url, { ...init, signal: merged }) }).then(consume),
      stopped,
    ])
  } finally {
    clearTimeout(timer)
    external?.removeEventListener("abort", onAbort)
  }
}

function envelopeOk(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.success === false || payload.ok === false || payload.error) return false
  const code = payload.code
  if (code === undefined || code === null) return payload.success === true
  return code === 0 || code === "0"
}

function compact(value, depth = 0) {
  if (depth > 8) return "[deep]"
  if (Array.isArray(value)) return value.slice(0, 100).map((x) => compact(x, depth + 1))
  if (value && typeof value === "object") {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (/^(access_token|refresh_token|password|token|api[_-]?key|sk-|secret)/i.test(k)) continue
      if (v === undefined || typeof v === "function") continue
      out[k] = compact(v, depth + 1)
    }
    return out
  }
  return value
}

async function readEnvelope(res, fallback = {}) {
  const text = await res.text()
  let payload = null
  try { payload = JSON.parse(text) } catch {
    throw Object.assign(new Error("站点响应格式异常"), { code: "invalid_response" })
  }
  if (!res.ok || !envelopeOk(payload)) {
    const code = String(payload?.code ?? res.status)
    const message = str(payload?.message ?? payload?.reason ?? (typeof text === "string" ? text.slice(0, 300) : "")) || `HTTP ${res.status}`
    if (res.status === 401 || isAuthCode(code)) throw new SiteError(401, "session_expired", message)
    // 200 信封业务 5xx/408 = 写结果未知，有效状态升格为业务码（兑换不得判终局失败）。
    throw new SiteError(effectiveStatus(res, payload), code || "site_error", message)
  }
  return payload?.data ?? fallback
}

async function requireJwt(getAuth, ctx, opts, { allowKey = false } = {}) {
  throwIfAborted(ctx, opts)
  const auth = typeof getAuth === "function" ? await getAuth(opts?.account, ctx) : null
  throwIfAborted(ctx, opts)
  const key = tokenOf(auth)
  const access = typeof auth?.access === "string" ? auth.access.trim() : ""
  if (!access || !jwtUsable({ access, expires: auth?.expires })) {
    if (allowKey && key) return { kind: "key", key, auth }
    throw Object.assign(new Error("need sign in: 站点账号登录（含 JWT）后才能使用此工具"), { code: "need_sign_in" })
  }
  return { kind: "jwt", jwt: access, auth }
}

async function siteGet(fetchImpl, path, jwt, ctx, opts) {
  const res = await timedFetch(fetchImpl, `${API}${path}`, {
    method: "GET",
    headers: {
      accept: "application/json", "user-agent": UA,
      origin: "https://sub.omniai.cc", referer: "https://sub.omniai.cc/",
      authorization: `Bearer ${jwt}`,
    },
  }, ctx, opts, readEnvelope)
  return compact(res)
}

async function siteWrite(fetchImpl, method, path, jwt, body, ctx, opts) {
  const res = await timedFetch(fetchImpl, `${API}${path}`, {
    method,
    headers: {
      accept: "application/json", "user-agent": UA, "content-type": "application/json",
      origin: "https://sub.omniai.cc", referer: "https://sub.omniai.cc/",
      authorization: `Bearer ${jwt}`,
    },
    body: JSON.stringify(body ?? {}),
  }, ctx, opts, readEnvelope)
  return compact(res)
}

// 签到实现属于 worker-usage-checkin 的 src/checkin.mjs；这里只做安全动态 import + 导出名适配，
// 绝不重复实现签到协议。模块还没落盘时工具仍注册，execute 返回明确 error。
async function checkinModule() {
  try {
    return await import("./checkin.mjs")
  } catch (error) {
    throw Object.assign(new Error(`签到模块未就绪：${errText(error)}`), { code: "checkin_unavailable" })
  }
}

function pickExport(mod, names) {
  for (const name of names) if (typeof mod?.[name] === "function") return mod[name]
  return null
}

const schema = (props = {}, required = []) => ({
  type: "object", properties: { account: { type: "string", minLength: 1, maxLength: 320, description: "账号槽位或邮箱；多账号时必填" }, ...props }, required, additionalProperties: false,
})

function invalid(message) { throw Object.assign(new Error(message), { code: "invalid_args" }) }
function validateArgs(args, allowed) {
  if (!args || typeof args !== "object" || Array.isArray(args)) invalid("参数必须是对象")
  if (Object.keys(args).some((k) => !allowed.includes(k) && k !== "account")) invalid("包含未知参数")
  if (args.account !== undefined && (typeof args.account !== "string" || !args.account.trim() || args.account.length > 320)) invalid("account 必须是非空账号槽位或邮箱")
}

// 兑换流水不透传任意文字字段：上游可能在 message/description/嵌套 code 回显卡密。
function redeemRecord(data) {
  const out = {}
  for (const key of ["id", "type", "amount", "value", "balance", "concurrency", "status", "created_at", "redeemed_at", "used_at"]) {
    const v = data?.[key]
    if (typeof v === "number" && Number.isFinite(v)) out[key] = v
    else if (typeof v === "string" && (
      ["id", "amount", "value", "balance", "concurrency"].includes(key) && /^[+-]?\d+(?:\.\d+)?$/.test(v) ||
      key === "type" && ["balance", "concurrency", "subscription"].includes(v) ||
      key === "status" && ["used", "redeemed", "success", "active", "unused", "expired", "disabled"].includes(v) ||
      key.endsWith("_at") && /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.+-]+Z?)?$/.test(v)
    )) out[key] = v
  }
  return out
}
function scrubKnown(value, secrets) {
  if (typeof value === "string") return secrets.filter((s) => typeof s === "string" && s).reduce((v, s) => v.split(s).join("[redacted]"), value)
  if (Array.isArray(value)) return value.map((v) => scrubKnown(v, secrets))
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubKnown(v, secrets)]))
  return value
}

export function createTools({ fetchImpl, getAuth, catalog, onMutation = () => {}, claimDirectory, onCheckin } = {}) {
  const mutated = async (kind, account) => {
    try { await onMutation({ kind, account }) } catch { return { stage: "cache", code: "mutation_callback_failed", message: "操作已成功，额度缓存刷新失败" } }
    return null
  }
  const tools = {
    omniai_usage: {
      description: "读取 OmniAI 站点额度/用量（Key 的 /v1/usage，JWT 可读余额与订阅进度）",
      args: schema({
        detail: { type: "boolean", description: "是否返回完整响应；默认返回精简 JSON" },
      }),
      async execute(args = {}, ctx = {}) {
        throwIfAborted(ctx, args)
        const auth = typeof getAuth === "function" ? await getAuth(args?.account, ctx) : null
        throwIfAborted(ctx, args)
        const key = tokenOf(auth)
        if (!key) throw Object.assign(new Error("need sign in：请先登录 OmniAI"), { code: "need_sign_in" })
        // body 读取必须在 timedFetch 的 consume 内受 45s 预算约束；空/非 JSON/非对象 200
        // 一律 invalid_response，绝不伪成功（BUG-4）。
        const payload = await timedFetch(fetchImpl, `${BASE}/usage`, {
          method: "GET",
          headers: { accept: "application/json", "user-agent": UA, authorization: `Bearer ${key}` },
        }, ctx, args, async (res) => {
          const text = await res.text()
          let parsed = null
          try { parsed = JSON.parse(text) } catch {
            throw Object.assign(new Error("站点响应格式异常"), { code: "invalid_response" })
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw Object.assign(new Error("站点响应格式异常"), { code: "invalid_response" })
          }
          if (!res.ok || !envelopeOk(parsed)) {
            const message = str(parsed?.message ?? parsed?.error?.message ?? text.slice(0, 300)) || `HTTP ${res.status}`
            if (res.status === 401 || isAuthCode(String(parsed?.code ?? res.status))) throw new SiteError(401, "session_expired", message)
            throw new SiteError(effectiveStatus(res, parsed), String(parsed?.code ?? res.status), message)
          }
          return parsed
        })
        const data = compact(payload?.data ?? payload ?? {})
        if (args?.detail) return { ok: true, usage: data }
        const selected = {}
        for (const k of ["balance", "today", "total", "model_stats", "usage", "quota", "remaining", "windows"]) {
          if (data && Object.hasOwn(data, k)) selected[k] = data[k]
        }
        return { ok: true, usage: Object.keys(selected).length ? selected : data }
      },
    },
    omniai_models: {
      description: "列出当前 Key 可用的聊天模型（来自 /v1/models，按 Key 分组过滤）",
      args: schema({ force: { type: "boolean", description: "强制刷新目录" } }),
      async execute(args = {}, ctx = {}) {
        throwIfAborted(ctx, args)
        const auth = typeof getAuth === "function" ? await getAuth(args?.account, ctx) : null
        throwIfAborted(ctx, args)
        const key = tokenOf(auth)
        if (!key) throw Object.assign(new Error("need sign in：请先登录 OmniAI"), { code: "need_sign_in" })
        const signal = signalOf(ctx, args)
        const models = catalog?.forceRead && args?.force
          ? await catalog.forceRead(key, { signal })
          : await catalog.read(key, { force: !!args?.force, signal })
        const ids = Object.keys(models ?? {})
        return { ok: true, count: ids.length, models: ids }
      },
    },
    omniai_checkin_status: {
      description: "查询 OmniAI 每日签到状态（复用签到模块的 checkinStatus）",
      args: schema({ month: { type: "string", pattern: "^[0-9]{4}-(0[1-9]|1[0-2])$", description: "签到月份 YYYY-MM；省略为当月" } }),
      async execute(_args = {}, ctx = {}) {
        validateArgs(_args, ["month"])
        if (_args.month !== undefined && (typeof _args.month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(_args.month))) invalid("month 必须为 YYYY-MM")
        const { jwt } = await requireJwt(getAuth, ctx, _args)
        const mod = await checkinModule()
        const fn = pickExport(mod, ["checkinStatus", "getCheckinStatus", "status"])
        if (!fn) throw Object.assign(new Error("签到模块缺少 checkinStatus 导出"), { code: "checkin_unavailable" })
        throwIfAborted(ctx, _args)
        const out = await fn(fetchImpl, jwt, { signal: signalOf(ctx, _args), month: _args.month })
        return compact({ ok: out?.outcome !== "failed" && out?.ok !== false && out?.success !== false && !out?.error, status: out })
      },
    },
    omniai_checkin: {
      description: "执行 OmniAI 每日签到（复用签到模块的 claimCheckin，不重复实现）",
      args: schema({ confirm: { type: "boolean", description: "确认执行签到" } }, []),
      needConfirm: false,
      async execute(args = {}, ctx = {}) {
        const { jwt, auth } = await requireJwt(getAuth, ctx, args)
        throwIfAborted(ctx, args)
        // 插件装配注入的回调把工具接到 host/scheduler 同一巡检核心（共享 state/锁/凭据镜像）。
        // 取消只让调用方抛 AbortError；共享核心继续落盘并由 hook 的 tickP.then 失效额度缓存。
        // standalone createTools 未注入时保持原直连协议，不动既有单元测试。
        if (typeof onCheckin === "function") {
          const out = await onCheckin(auth, signalOf(ctx, args))
          const ok = ["claimed", "done"].includes(out?.outcome) && out?.ok !== false && out?.success !== false && !out?.error
          return compact({ ok, result: out })
        }
        const mod = await checkinModule()
        const fn = pickExport(mod, ["claimCheckin", "checkin", "doCheckin"])
        if (!fn) throw Object.assign(new Error("签到模块缺少 claimCheckin 导出"), { code: "checkin_unavailable" })
        throwIfAborted(ctx, args)
        const out = await fn(fetchImpl, jwt, { signal: signalOf(ctx, args) })
        if (!["claimed", "done"].includes(out?.outcome) || out?.ok === false || out?.success === false || out?.error) return compact({ ok: false, result: out })
        const error = out.outcome === "claimed" ? await mutated("checkin", args.account) : null
        return compact({ ok: true, result: out, ...(error ? { degraded: true, errors: [error] } : {}) })
      },
    },
    omniai_announcements: {
      description: "读取 OmniAI 站点公告",
      args: schema({ limit: { type: "integer", minimum: 1, maximum: 100 } }),
      async execute(args = {}, ctx = {}) {
        const { jwt } = await requireJwt(getAuth, ctx, args)
        const data = await siteGet(fetchImpl, "/announcements", jwt, ctx, args)
        const rows = listOf(data).slice(0, Math.max(1, Math.min(100, Number(args?.limit) || 20)))
        return { ok: true, count: rows.length, announcements: compact(rows) }
      },
    },
    omniai_redeem: {
      description: "兑换 OmniAI 卡密（写操作，需要确认）",
      args: schema({ code: { type: "string", minLength: 1, maxLength: 200 }, confirm: { type: "boolean", description: "只有严格 true 才会提交兑换；结果未知时先查兑换记录" } }, ["code"]),
      needConfirm: true,
      async execute(args = {}, ctx = {}) {
        validateArgs(args, ["code", "confirm"])
        if (typeof args.code !== "string" || !args.code.trim() || args.code.trim().length > 200) invalid("code 必须是 1–200 字符的非空字符串")
        throwIfAborted(ctx, args)
        if (args.confirm !== true) return { ok: false, needConfirm: true, message: "请明确 confirm:true 后再兑换" }
        const code = args.code.trim()
        const deadline = Date.now() + 48_000
        const boundedCtx = { ...ctx, abort: AbortSignal.any([signalOf(ctx, args), AbortSignal.timeout(48_000)].filter(Boolean)) }
        const { jwt, auth } = await requireJwt(getAuth, boundedCtx, args)
        // AO1：非幂等写在调上游之前落盘独占 claim；pending/success/损坏一律阻止重提，
        // 跨重载/跨进程同码只发一次 POST；claim 写失败零上游执行。
        // 身份用解析后的稳定账号键（uid 优先）：args.account 别名/省略不得分裂出多份 claim。
        // claim 根用插件稳定目录（claimDirectory），不随每次调用的 ctx.directory（项目工作目录）变化，
        // 否则同账号同码在不同工作目录各落一份 claim → 跨目录双 POST（第三轮 BUG-7）。
        const claim = acquireClaim(claimDirectory ?? ctx?.directory, accountKeyOf(auth), code)
        if (!claim.ok) {
          if (claim.reason === "already_redeemed") return { ok: false, do_not_retry: true, submitted: false, message: "该卡密已兑换成功，请勿重复提交" }
          if (claim.reason === "claim_io") throw Object.assign(new Error("兑换前置记录写入失败，未提交兑换；请稍后重试"), { code: "claim_write_failed" })
          return { ok: false, ambiguous: true, do_not_retry: true, submitted: false, message: "该卡密存在未决兑换记录（结果未知）；请先调用 omniai_redeem_history 查询，勿重复提交" }
        }
        const redeemArgs = { ...args, deadline }
        let data
        // sent 仅在 fetchImpl 成功返回（派发已启动）后置 true：同步抛 = 确定未派发，可释放；
        // 返回 Promise/Response 后的取消/失败 = 已派发，结果未知须保留 claim。
        let sent = false
        const trackedFetch = (...a) => { const r = fetchImpl(...a); sent = true; return r }
        try {
          throwIfAborted(boundedCtx, redeemArgs)
          data = await siteWrite(trackedFetch, "POST", "/redeem", jwt, { code }, ctx, redeemArgs)
        } catch (error) {
          // 确定未派发（fetchImpl 同步抛 / 派发前取消）→ 释放 claim 可重试，原样抛出。
          if (!sent) {
            settleClaim(claim.path, "failed_definite")
            throw error
          }
          // 已派发后取消：结果未知，保留 claim，永久阻止同码重提。
          if (error?.name === "AbortError" || error?.code === "cancelled") {
            return { ok: false, ambiguous: true, do_not_retry: true, message: "兑换请求已发出但被取消，结果未知；请调用 omniai_redeem_history 查询记录，勿直接重复提交" }
          }
          // 终局失败必须是明确的 4xx（非 408）；HTTP 200 信封无明确失败类别（status 200）不得判终局。
          if (error instanceof SiteError && error.status >= 400 && error.status < 500 && error.status !== 408) {
            const released = settleClaim(claim.path, "failed_definite")
            if (released) throw new SiteError(error.status, "redeem_failed", "兑换未成功，请检查兑换记录与账号状态")
            return { ok: false, ambiguous: true, do_not_retry: true, message: "兑换未成功，但本地防重记录释放失败（结果未知）；请先调用 omniai_redeem_history 查询，勿重复提交" }
          }
          return { ok: false, ambiguous: true, do_not_retry: true, message: "兑换提交结果未知；请调用 omniai_redeem_history 查询记录，勿直接重复提交" }
        }
        // 上游成功本身真实：落盘失败不改业务成功，但须如实 degraded + 禁止重提（claim 仍 pending）。
        const settled = settleClaim(claim.path, "success")
        const errors = []
        if (!settled) errors.push({ stage: "claim", code: "claim_settle_failed", message: "兑换已成功，但本地防重记录写入失败；请勿重复提交" })
        const cacheError = await mutated("redeem", args.account)
        if (cacheError) errors.push(cacheError)
        const out = { ok: true, result: redeemRecord(data) }
        try {
          const me = await siteGet(fetchImpl, "/auth/me", jwt, ctx, redeemArgs)
          if (!me || typeof me !== "object" || Array.isArray(me)) throw new Error("shape")
          for (const key of ["balance", "concurrency"]) {
            const value = me[key]
            if ((typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value.trim() && Number.isFinite(Number(value)))) out[key] = value
            else errors.push({ stage: "auth/me", code: "missing_field", message: `最新 ${key} 缺失或格式异常` })
          }
        } catch { errors.push({ stage: "auth/me", code: "refresh_failed", message: "兑换已成功，最新余额与并发暂未读取；请稍后查询" }) }
        if (errors.length) Object.assign(out, { degraded: true, errors })
        if (!settled) out.do_not_retry = true
        return scrubKnown(out, [code, jwt, tokenOf(auth), auth?.refresh])
      },
    },
    omniai_redeem_history: {
      description: "读取兑换记录（不回显兑换码）；提交结果未知时先查询此工具，勿重复提交",
      args: schema({ page: { type: "integer", minimum: 1, maximum: 10000 }, page_size: { type: "integer", minimum: 1, maximum: 100 } }),
      async execute(args = {}, ctx = {}) {
        validateArgs(args, ["page", "page_size"])
        const page = args.page === undefined ? 1 : args.page
        const pageSize = args.page_size === undefined ? 20 : args.page_size
        if (!Number.isSafeInteger(page) || page < 1 || page > 10000) invalid("page 必须是 1–10000 的整数")
        if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) invalid("page_size 必须是 1–100 的整数")
        const { jwt, auth } = await requireJwt(getAuth, ctx, args)
        let data
        try { data = await siteGet(fetchImpl, `/redeem/history?page=${page}&page_size=${pageSize}`, jwt, ctx, args) }
        catch (error) {
          if (error?.name === "AbortError") throw error
          throw new SiteError(error?.status || 502, "history_failed", "兑换记录查询失败，请稍后重查")
        }
        const valid = Array.isArray(data) || ["items", "list", "data", "records", "rows"].some((k) => Array.isArray(data?.[k]))
        if (!valid) return { ok: false, degraded: true, errors: [{ stage: "history", code: "invalid_shape", message: "兑换记录响应格式异常" }] }
        const raw = listOf(data).slice(0, pageSize)
        const rows = raw.map(redeemRecord).filter((r) => Object.keys(r).length > 0)
        const dropped = raw.length - rows.length
        const total = Number.isSafeInteger(data?.total) && data.total >= 0 ? data.total : undefined
        const out = { ok: true, page, page_size: pageSize, count: rows.length, history: rows, ...(total === undefined ? {} : { total }) }
        if (dropped > 0) Object.assign(out, { degraded: true, errors: [{ stage: "history", code: "malformed_rows", message: `${dropped} 条兑换记录格式异常已跳过` }] })
        return scrubKnown(out, [jwt, tokenOf(auth), auth?.refresh])
      },
    },
    omniai_key_list: {
      description: "列出当前站点账号的 API Key（含状态/分组，不输出完整明文值）",
      args: schema({}),
      async execute(args = {}, ctx = {}) {
        const { jwt } = await requireJwt(getAuth, ctx, args)
        const data = await siteGet(fetchImpl, "/keys", jwt, ctx, args)
        const rows = listOf(data).map((k) => ({
          id: k?.id, name: k?.name, status: k?.status, group_id: k?.group_id,
          group: k?.group, quota: k?.quota, quota_used: k?.quota_used,
          hasKey: !!str(k?.key),
        }))
        return { ok: true, count: rows.length, keys: compact(rows) }
      },
    },
    omniai_key_update: {
      description: "更新 API Key 名称/分组（写操作，需要确认）",
      args: schema({
        id: { type: ["string", "integer"] },
        name: { type: "string", minLength: 1, maxLength: 200 },
        group_id: { type: ["string", "integer"] },
      }, ["id"]),
      needConfirm: true,
      async execute(args = {}, ctx = {}) {
        const id = args?.id
        if (id === undefined || id === null || id === "") throw Object.assign(new Error("id 不能为空"), { code: "invalid_args" })
        const body = {}
        if (args?.name !== undefined) body.name = str(args.name, 200)
        if (args?.group_id !== undefined) body.group_id = args.group_id
        if (!Object.keys(body).length) throw Object.assign(new Error("至少需要 name 或 group_id"), { code: "invalid_args" })
        const { jwt } = await requireJwt(getAuth, ctx, args)
        const data = await siteWrite(fetchImpl, "PUT", `/keys/${encodeURIComponent(String(id))}`, jwt, body, ctx, args)
        return compact({ ok: true, result: data })
      },
    },
    omniai_points_summary: {
      description: "读取 OmniAI 推荐/积分汇总（/api/referrals/summary，JWT）",
      args: schema({}),
      async execute(args = {}, ctx = {}) {
        const { jwt } = await requireJwt(getAuth, ctx, args)
        const data = await siteGet(fetchImpl, "/referrals/summary", jwt, ctx, args)
        return { ok: true, summary: compact(data ?? {}) }
      },
    },
  }
  for (const tool of Object.values(tools)) {
    const execute = tool.execute
    tool.execute = async (args = {}, ctx = {}) => {
      validateArgs(args, Object.keys(tool.args.properties))
      throwIfAborted(ctx, args)
      return execute(args, ctx)
    }
  }
  return tools
}
