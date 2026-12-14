// 包内工具表（0.4.0 起仅面板可用，不对 agent 暴露）：只读站点能力 + 少量确认型写操作。凭据复用本插件 getAuth；
// HTTP 出口复用宿主注入 fetch；ctx.abort/opts.signal 一律透传。
// 端点是 Sub2API 用户面（JWT，/api/v1）和网关（Key，/v1）；错误信息绝不 String(object)。
import { API, BASE } from "./provider.mjs"
import { tokenOf, jwtUsable } from "./auth.mjs"
import { SiteError, isAuthCode, listOf, effectiveStatus, numOrNull, messageText, readBoundedText } from "./omniai-api.mjs"
import { acquireClaimForIdentities, settleClaim } from "./redeem-claims.mjs"
import { accountKeyOf, lockKeyOf, emailKeyOf } from "./scheduler.mjs"

const TOOL_TIMEOUT_MS = 45_000
const UA = "magpie-omniai tool/0.3.4"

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
      Promise.resolve().then(() => { throwIfAborted(ctx, opts); return fetchImpl(url, { ...init, signal: merged }) }).then((res) => consume(res, merged)),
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

// 站点两类出口两种口径：/api/v1 用户面是 {code:0,data} 信封；网关 /v1/usage 是裸对象
// （{mode,isValid,balance,...}，无 code/success）。只有真的带信封标记才按信封判成败，
// 否则 HTTP 200 的裸数据会被 envelopeOk 判失败（额度卡片能读、工具永远抛错）。
function hasEnvelopeMarkers(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
  return ["code", "success", "ok", "error"].some((key) => Object.hasOwn(payload, key))
}

// 有界读体统一走 omniai-api.readBoundedText（1 MiB 上限 + cancel），两处出口同一口径。
const readBodyText = (res, signal) => readBoundedText(res, undefined, { signal })

// 只剥真凭据字段：前缀正则会把合法计数 tokens / tokens_used / token_balance 一起剥掉，
// 把「积分/用量」读成空对象。精确名单 + sk- 前缀，计数类字段一律保留。
// 名单须覆盖常见凭据变体（secret_key/token_value/access_key/refreshToken/裸 key 等），
// 否则精确化反而泄漏这些字段（复审 R4-T8/R4-8）。key_list 自建 hasKey 布尔，不依赖 compact 透传 key。
const SECRET_FIELD = /^(access_token|refresh_token|refreshtoken|id_token|token|token_value|tokenvalue|password|passwd|api[_-]?key|apikey|access[_-]?key|accesskey|authorization|secret|secret[_-]?key|secretkey|client_secret|private[_-]?key|privatekey|session|cookie|key)$/i
function compact(value, depth = 0) {
  if (depth > 8) return "[deep]"
  if (Array.isArray(value)) return value.slice(0, 100).map((x) => compact(x, depth + 1))
  if (value && typeof value === "object") {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_FIELD.test(k) || /^sk-/i.test(k)) continue
      if (v === undefined || typeof v === "function") continue
      out[k] = compact(v, depth + 1)
    }
    return out
  }
  return value
}

async function readEnvelope(res, fallback = {}, signal) {
  const text = await readBodyText(res, signal)
  let payload = null
  try { payload = JSON.parse(text) } catch {
    throw Object.assign(new Error("站点响应格式异常"), { code: "invalid_response" })
  }
  if (!res.ok || !envelopeOk(payload)) {
    const code = String(payload?.code ?? res.status)
    const message = messageText(payload?.message ?? payload?.reason) || str(typeof text === "string" ? text.slice(0, 300) : "") || `HTTP ${res.status}`
    if (res.status === 401 || isAuthCode(code)) throw new SiteError(401, "session_expired", message)
    // 200 信封业务 5xx/408 = 写结果未知，有效状态升格为业务码（兑换不得判终局失败）。
    throw new SiteError(effectiveStatus(res, payload), code || "site_error", message)
  }
  // data 显式为 null 是形状漂移，必须原样上抛给调用方判 degraded；
  // 用 ?? fallback 会把它伪装成空对象（「没有公告/没有 Key/积分为零」的假成功）。
  return Object.hasOwn(payload, "data") ? payload.data : fallback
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

async function siteGet(fetchImpl, path, jwt, ctx, opts, raw = false) {
  const res = await timedFetch(fetchImpl, `${API}${path}`, {
    method: "GET",
    headers: {
      accept: "application/json", "user-agent": UA,
      origin: "https://sub.omniai.cc", referer: "https://sub.omniai.cc/",
      authorization: `Bearer ${jwt}`,
    },
  }, ctx, opts, (res, signal) => readEnvelope(res, {}, signal))
  // raw=true 给 key_list 取未脱敏列表（hasKey 需读原始 key 字段）；其余出口一律 compact 脱敏。
  return raw ? res : compact(res)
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
  }, ctx, opts, (res, signal) => readEnvelope(res, {}, signal))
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
        }, ctx, args, async (res, signal) => {
          const text = await readBodyText(res, signal)
          let parsed = null
          try { parsed = JSON.parse(text) } catch {
            throw Object.assign(new Error("站点响应格式异常"), { code: "invalid_response" })
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw Object.assign(new Error("站点响应格式异常"), { code: "invalid_response" })
          }
          // 裸 /v1/usage 形状（mode/isValid/balance…）不带信封标记：HTTP 200 即数据本身。
          if (!res.ok || (hasEnvelopeMarkers(parsed) && !envelopeOk(parsed))) {
            const message = messageText(parsed?.message ?? parsed?.error?.message) || str(text.slice(0, 300)) || `HTTP ${res.status}`
            if (res.status === 401 || isAuthCode(String(parsed?.code ?? res.status))) throw new SiteError(401, "session_expired", message)
            throw new SiteError(effectiveStatus(res, parsed), String(parsed?.code ?? res.status), message)
          }
          return parsed
        })
        const enveloped = hasEnvelopeMarkers(payload)
        const data = compact(enveloped ? payload?.data : payload)
        // 信封声明成功但 data 缺失/形状漂移 ≠ 空额度：如实 degraded，绝不把信封本身当用量返回。
        if (enveloped && (!data || typeof data !== "object" || Array.isArray(data))) {
          return { ok: false, degraded: true, errors: [{ stage: "usage", code: "invalid_shape", message: "站点额度响应格式异常（缺少 data 对象）" }] }
        }
        if (!data || typeof data !== "object") {
          return { ok: false, degraded: true, errors: [{ stage: "usage", code: "invalid_shape", message: "站点额度响应格式异常" }] }
        }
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
        if (!catalog || typeof catalog.read !== "function") {
          throw Object.assign(new Error("模型目录未就绪：插件未注入 catalog"), { code: "catalog_unavailable" })
        }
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
          // 另一通道正在领取（锁超预算）：本次调用不知道写结果，必须 ambiguous + 指路查询，
          // 不能报成普通失败让模型以为今天没领到。
          if (out?.inProgress === true || out?.skipped === "locked") {
            return compact({
              ok: false, ambiguous: true,
              message: messageText(out?.message) || "另一通道正在领取签到，结果尚未落账；请稍后用 omniai_checkin_status 查询，勿重复领取",
              result: out,
            })
          }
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
        // 形状漂移（data:null / 非列表对象）≠ 没有公告：如实 degraded，不伪装空成功。
        const isList = Array.isArray(data) || ["items", "list", "data", "records", "rows"].some((k) => Array.isArray(data?.[k]))
        if (!isList) return { ok: false, degraded: true, errors: [{ stage: "announcements", code: "invalid_shape", message: "站点公告响应格式异常" }] }
        const rows = listOf(data).slice(0, Math.max(1, Math.min(100, Number(args?.limit) || 20)))
        return { ok: true, count: rows.length, announcements: compact(rows) }
      },
    },
    omniai_redeem: {
      description: "兑换 OmniAI 兑换码（写操作，需要确认）",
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
        // 身份用解析后的稳定账号键 + Key 凭据键 + 邮箱镜像三重身份：只按 accountKeyOf 落一份时，
        // 「uid 有/无」两种记录形状会各拿一份 claim，同码端到端双 POST（第四轮 R4-T5）；
        // email-only 形状（无 key/uid）与 uid+key 形状还必须共享邮箱镜像，否则同卡仍双 POST
        // （复审 R4-1，与 scheduler F 修的 email 镜像同步）。去重 + 滤 null。
        const claimIdentities = [...new Set([accountKeyOf(auth), lockKeyOf(auth), emailKeyOf(auth)].filter(Boolean))]
        const claim = acquireClaimForIdentities(claimDirectory ?? ctx?.directory, claimIdentities, code)
        const claimPaths = claim.ok ? claim.paths : []
        const settleAll = (state) => {
          let all = true
          for (const path of claimPaths) { if (!settleClaim(path, state)) all = false }
          return all
        }
        if (!claim.ok) {
          if (claim.reason === "already_redeemed") return { ok: false, do_not_retry: true, submitted: false, message: "该兑换码已兑换成功，请勿重复提交" }
          if (claim.reason === "claim_io") throw Object.assign(new Error("兑换前置记录写入失败，未提交兑换；请稍后重试"), { code: "claim_write_failed" })
          return { ok: false, ambiguous: true, do_not_retry: true, submitted: false, message: "该兑换码存在未决兑换记录（结果未知）；请先调用 omniai_redeem_history 查询，勿重复提交" }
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
            settleAll("failed_definite")
            throw error
          }
          // 已派发后取消：结果未知，保留 claim，永久阻止同码重提。
          if (error?.name === "AbortError" || error?.code === "cancelled") {
            return { ok: false, ambiguous: true, do_not_retry: true, message: "兑换请求已发出但被取消，结果未知；请调用 omniai_redeem_history 查询记录，勿直接重复提交" }
          }
          // 终局失败必须是明确的 4xx（非 408）；HTTP 200 信封无明确失败类别（status 200）不得判终局。
          if (error instanceof SiteError && error.status >= 400 && error.status < 500 && error.status !== 408) {
            const released = settleAll("failed_definite")
            // 保留上游语义码与文案：401 必须仍是 session_expired（要重新登录），
            // 不能被泛化 redeem_failed 吞掉可操作信号（第四轮 R4-T13）。
            // 纯数字码（信封里的 HTTP 码）不是语义码，仍归一 redeem_failed，状态码已保真。
            const semantic = typeof error.code === "string" && error.code && !/^\d+$/.test(error.code) ? error.code : "redeem_failed"
            // 上游文案可能回显卡密本身：保留真因前先按已知秘密脱敏，绝不把卡密写进错误消息。
            const safeMessage = scrubKnown(messageText(error.message), [code, jwt, tokenOf(auth), auth?.refresh])
            if (released) throw new SiteError(error.status, semantic, safeMessage || "兑换未成功，请检查兑换记录与账号状态")
            return { ok: false, ambiguous: true, do_not_retry: true, message: "兑换未成功，但本地防重记录释放失败（结果未知）；请先调用 omniai_redeem_history 查询，勿重复提交" }
          }
          return { ok: false, ambiguous: true, do_not_retry: true, message: "兑换提交结果未知；请调用 omniai_redeem_history 查询记录，勿直接重复提交" }
        }
        // 上游成功本身真实：落盘失败不改业务成功，但须如实 degraded + 禁止重提（claim 仍 pending）。
        const settled = settleAll("success")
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
        // null/空串回落默认（AI7）：Number(null)=0 陷阱不得变成 invalid_args。
        const withDefault = (value, fallback) => (value === undefined || value === null || (typeof value === "string" && !value.trim()) ? fallback : value)
        const page = withDefault(args.page, 1)
        const pageSize = withDefault(args.page_size, 20)
        if (!Number.isSafeInteger(page) || page < 1 || page > 10000) invalid("page 必须是 1–10000 的整数")
        if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) invalid("page_size 必须是 1–100 的整数")
        const { jwt, auth } = await requireJwt(getAuth, ctx, args)
        let data
        try { data = await siteGet(fetchImpl, `/redeem/history?page=${page}&page_size=${pageSize}`, jwt, ctx, args) }
        catch (error) {
          if (error?.name === "AbortError") throw error
          // 保留上游可操作信号：401 仍是 session_expired，超时是 504 不是 502（R4-T14）。
          if (error?.code === "timeout") throw new SiteError(504, "history_timeout", scrubKnown(messageText(error.message), [jwt, tokenOf(auth), auth?.refresh]) || "兑换记录查询超时，请稍后重查")
          if (error instanceof SiteError && error.status === 401) throw new SiteError(401, error.code || "session_expired", scrubKnown(messageText(error.message), [jwt, tokenOf(auth), auth?.refresh]) || "站点登录已过期，请重新登录")
          throw new SiteError(error?.status || 502, error?.code || "history_failed", scrubKnown(messageText(error?.message), [jwt, tokenOf(auth), auth?.refresh]) || "兑换记录查询失败，请稍后重查")
        }
        const valid = Array.isArray(data) || ["items", "list", "data", "records", "rows"].some((k) => Array.isArray(data?.[k]))
        if (!valid) return { ok: false, degraded: true, errors: [{ stage: "history", code: "invalid_shape", message: "兑换记录响应格式异常" }] }
        const raw = listOf(data).slice(0, pageSize)
        const rows = raw.map(redeemRecord).filter((r) => Object.keys(r).length > 0)
        const dropped = raw.length - rows.length
        // total 可能是数字串 "21"：Number.isSafeInteger 会整条丢弃，翻页完整性变未知（R4-T7）。
        const totalRaw = numOrNull(data?.total)
        const total = totalRaw !== null && Number.isSafeInteger(totalRaw) && totalRaw >= 0 ? totalRaw : undefined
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
        // raw=true：hasKey 需读原始 key 字段；全局 compact 已把裸 key 列入脱敏名单（复审 R4-8），
        // 故这里取未脱敏列表算 hasKey，再 compact(rows)（rows 只含 hasKey 布尔，不含明文 key）。
        const data = await siteGet(fetchImpl, "/keys", jwt, ctx, args, true)
        // 形状漂移 ≠ 账号没有 Key：如实 degraded，不报 ok:true count:0。
        const isList = Array.isArray(data) || ["items", "list", "data", "records", "rows"].some((k) => Array.isArray(data?.[k]))
        if (!isList) return { ok: false, degraded: true, errors: [{ stage: "keys", code: "invalid_shape", message: "站点 Key 列表响应格式异常" }] }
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
        id: { type: ["string", "integer"], description: "Key 的数字 id 或字符串 id" },
        name: { type: "string", minLength: 1, maxLength: 200 },
        group_id: { type: ["string", "integer"] },
        confirm: { type: "boolean", description: "只有严格 true 才会提交修改" },
      }, ["id"]),
      needConfirm: true,
      async execute(args = {}, ctx = {}) {
        validateArgs(args, ["id", "name", "group_id", "confirm"])
        // 宿主预校验不是唯一防线：null/""/空白/布尔/对象/数组一律拒绝，绝不拼进 URL 或 body。
        const idOk = (value) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
          (typeof value === "string" && value.trim().length > 0 && value.trim().length <= 64 && /^[A-Za-z0-9_-]+$/.test(value.trim()))
        if (!idOk(args?.id)) invalid("id 必须是非负整数或 1–64 位字母数字 id")
        const id = typeof args.id === "string" ? args.id.trim() : args.id
        const body = {}
        if (args?.name !== undefined) {
          if (typeof args.name !== "string" || !args.name.trim() || args.name.trim().length > 200) invalid("name 必须是 1–200 字符的非空字符串")
          body.name = args.name.trim()
        }
        if (args?.group_id !== undefined) {
          if (!idOk(args.group_id)) invalid("group_id 必须是非负整数或 1–64 位字母数字 id")
          body.group_id = typeof args.group_id === "string" ? args.group_id.trim() : args.group_id
        }
        if (!Object.keys(body).length) invalid("至少需要 name 或 group_id")
        throwIfAborted(ctx, args)
        const { jwt } = await requireJwt(getAuth, ctx, args)
        // 与兑换同一口径：声明 needConfirm 就必须有严格 true 闸，绝不无确认直接写。
        if (args.confirm !== true) return { ok: false, needConfirm: true, message: "请明确 confirm:true 后再修改 Key" }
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
        // data:null / 非对象 ≠ 积分为零：如实 degraded，不返回空对象冒充成功。
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          return { ok: false, degraded: true, errors: [{ stage: "points", code: "invalid_shape", message: "站点积分响应格式异常" }] }
        }
        return { ok: true, summary: compact(data) }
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
