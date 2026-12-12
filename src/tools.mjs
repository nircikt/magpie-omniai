// 同包 tool 钩子：只读站点能力 + 少量确认型写操作。凭据复用本插件 getAuth；
// HTTP 出口复用宿主注入 fetch；ctx.abort/opts.signal 一律透传。
// 端点是 Sub2API 用户面（JWT，/api/v1）和网关（Key，/v1）；错误信息绝不 String(object)。
import { API, BASE } from "./provider.mjs"
import { tokenOf, jwtUsable } from "./auth.mjs"
import { SiteError, isAuthCode, listOf } from "./omniai-api.mjs"

const TOOL_TIMEOUT_MS = 45_000
const UA = "magpie-omniai tool/0.2.0"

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

async function timedFetch(fetchImpl, url, init, ctx, opts = {}) {
  const ctrl = new AbortController()
  const external = signalOf(ctx, opts)
  const merged = external ? AbortSignal.any([external, ctrl.signal]) : ctrl.signal
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { ctrl.abort(new Error("tool timeout")); reject(new Error("站点请求超时")) }, TOOL_TIMEOUT_MS)
  })
  try {
    return await Promise.race([
      fetchImpl(url, { ...init, signal: merged }).then((res) => {
        if (res?.status >= 400 && res?.status < 500 && typeof res?.body?.cancel === "function") {
          // 错误体仍由下面的函数限时限量读；这里不 cancel。
        }
        return res
      }),
      timeout,
    ])
  } finally {
    clearTimeout(timer)
  }
}

function envelopeOk(payload) {
  if (!payload || typeof payload !== "object") return false
  const code = payload.code
  if (code === undefined || code === null) return payload.success === true
  return code === 0 || code === "0" || code === 200 || code === "200"
}

function compact(value, depth = 0) {
  if (depth > 4) return "[deep]"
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
  const text = await res.text().catch(() => "")
  let payload = null
  try { payload = JSON.parse(text) } catch { payload = null }
  if (!res.ok || !envelopeOk(payload)) {
    const code = String(payload?.code ?? res.status)
    const message = str(payload?.message ?? payload?.reason ?? (typeof text === "string" ? text.slice(0, 300) : "")) || `HTTP ${res.status}`
    if (res.status === 401 || isAuthCode(code)) throw new SiteError(401, "session_expired", message)
    throw new SiteError(res.status || 502, code || "site_error", message)
  }
  return payload?.data ?? fallback
}

async function requireJwt(getAuth, ctx, opts, { allowKey = false } = {}) {
  const auth = await Promise.resolve(typeof getAuth === "function" ? getAuth() : null).catch(() => null)
  const key = tokenOf(auth)
  const access = str(auth?.access)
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
  }, ctx, opts)
  return compact(await readEnvelope(res))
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
  }, ctx, opts)
  return compact(await readEnvelope(res))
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
  type: "object", properties: props, required, additionalProperties: false,
})

export function createTools({ fetchImpl, getAuth, catalog }) {
  const tools = {
    omniai_usage: {
      description: "读取 OmniAI 站点额度/用量（Key 的 /v1/usage，JWT 可读余额与订阅进度）",
      args: schema({
        detail: { type: "boolean", description: "是否返回完整响应；默认返回精简 JSON" },
      }),
      async execute(args = {}, ctx = {}) {
        const auth = await Promise.resolve(typeof getAuth === "function" ? getAuth() : null).catch(() => null)
        const key = tokenOf(auth)
        if (!key) throw Object.assign(new Error("need sign in：请先登录 OmniAI"), { code: "need_sign_in" })
        const res = await timedFetch(fetchImpl, `${BASE}/usage`, {
          method: "GET",
          headers: { accept: "application/json", "user-agent": UA, authorization: `Bearer ${key}` },
        }, ctx, args)
        const text = await res.text().catch(() => "")
        let payload = null
        try { payload = JSON.parse(text) } catch { payload = null }
        if (!res.ok) {
          const message = str(payload?.message ?? payload?.error?.message ?? text.slice(0, 300)) || `HTTP ${res.status}`
          throw new SiteError(res.status, String(payload?.code ?? res.status), message)
        }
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
        const auth = await Promise.resolve(typeof getAuth === "function" ? getAuth() : null).catch(() => null)
        const key = tokenOf(auth)
        if (!key) throw Object.assign(new Error("need sign in：请先登录 OmniAI"), { code: "need_sign_in" })
        const models = catalog?.forceRead && args?.force
          ? await catalog.forceRead(key)
          : await catalog.read(key, { force: !!args?.force })
        const ids = Object.keys(models ?? {})
        return { ok: true, count: ids.length, models: ids }
      },
    },
    omniai_checkin_status: {
      description: "查询 OmniAI 每日签到状态（复用签到模块的 checkinStatus）",
      args: schema({}),
      async execute(_args = {}, ctx = {}) {
        const { jwt, auth } = await requireJwt(getAuth, ctx, _args)
        const mod = await checkinModule()
        const fn = pickExport(mod, ["checkinStatus", "getCheckinStatus", "status"])
        if (!fn) throw Object.assign(new Error("签到模块缺少 checkinStatus 导出"), { code: "checkin_unavailable" })
        const out = await fn(fetchImpl, jwt, { signal: signalOf(ctx, _args) })
        return compact({ ok: true, status: out })
      },
    },
    omniai_checkin: {
      description: "执行 OmniAI 每日签到（复用签到模块的 claimCheckin，不重复实现）",
      args: schema({ confirm: { type: "boolean", description: "确认执行签到" } }, []),
      needConfirm: false,
      async execute(args = {}, ctx = {}) {
        const { jwt, auth } = await requireJwt(getAuth, ctx, args)
        const mod = await checkinModule()
        const fn = pickExport(mod, ["claimCheckin", "checkin", "doCheckin"])
        if (!fn) throw Object.assign(new Error("签到模块缺少 claimCheckin 导出"), { code: "checkin_unavailable" })
        const out = await fn(fetchImpl, jwt, { signal: signalOf(ctx, args) })
        return compact({ ok: true, result: out })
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
      args: schema({ code: { type: "string", minLength: 1, maxLength: 200 } }, ["code"]),
      needConfirm: true,
      async execute(args = {}, ctx = {}) {
        const code = str(args?.code, 200)
        if (!code) throw Object.assign(new Error("code 不能为空"), { code: "invalid_args" })
        const { jwt } = await requireJwt(getAuth, ctx, args)
        const data = await siteWrite(fetchImpl, "POST", "/redeem", jwt, { code }, ctx, args)
        return compact({ ok: true, result: data })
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
  return tools
}
