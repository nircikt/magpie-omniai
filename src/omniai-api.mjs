// Sub2API 用户面 API 客户端（JWT）——登录、取 Key、读额度
//
// 端点事实（Wei-Shaw/sub2api 源码 + 站点实测）：
//   POST /api/v1/auth/login {email,password} → data {access_token,refresh_token?,expires_in?,user}
//        启用 TOTP 时 data {requires_2fa:true,temp_token,...}（无 access_token）
//   POST /api/v1/auth/refresh {refresh_token} → data {access_token,refresh_token?,expires_in?}
//   GET  /api/v1/auth/me → user {email,username,balance,...}
//   GET  /api/v1/keys → data 数组（key 是完整明文）或分页对象
//   POST /api/v1/keys {name,group_id?} → 新 Key（data.key 完整明文）
//   GET  /api/v1/groups/available → data[] {id,name,platform,rate_multiplier,...}
//   GET  /api/v1/subscriptions/progress → data[] {subscription,progress{daily?,weekly?,monthly?}}
//  信封：成功 {code:0,message:"success",data}; 失败 {code:<HTTP码或字符串>,message}
import { ApiError, redact } from "./errors.mjs"
import { SITE, API } from "./provider.mjs"
import { jwtExpiresMs } from "./auth.mjs"

const TIMEOUT_MS = 15_000
const AUTH_CODES = new Set(["UNAUTHORIZED", "AUTH_UNAUTHORIZED", "INVALID_TOKEN", "TOKEN_EXPIRED", "SESSION_EXPIRED", "401"])

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

export class SiteError extends ApiError {
  constructor(status, code, message) {
    super(status, code, message)
    this.site = true
  }
}

export function isAuthCode(code) {
  return AUTH_CODES.has(String(code ?? "").toUpperCase())
}

// 与 tools.mjs / checkin.mjs / browser-session 同口径（AC4）：站点成功信封严格 code:0；
// code:200 不是成功码（失败信封可能带 200），success:false / ok:false / error 一律失败。
function envelopeOk(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.success === false || payload.ok === false || payload.error) return false
  const code = payload.code
  if (code === undefined || code === null) return payload.success === true
  return code === 0 || code === "0"
}

// HTTP 200 信封里的业务码是权威状态：4xx 终局拒绝、5xx/408 写结果未知，都必须升格，
// 否则调用方按 res.status=200 判错（兑换把未知/拒绝误判终局 → 双花；业务 400 仍带 200）。
export function effectiveStatus(res, payload) {
  const biz = Number(payload?.code)
  if (res?.ok && Number.isFinite(biz) && biz >= 400) return biz
  return res?.status || 502
}

async function apiCall(fetchImpl, path, { method = "GET", jwt = "", body, signal } = {}) {
  const ctrl = new AbortController()
  const merged = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { ctrl.abort(new Error("timeout")); reject(new Error("站点请求超时")) }, TIMEOUT_MS)
  })
  const headers = { accept: "application/json", "user-agent": UA, origin: SITE, referer: `${SITE}/` }
  if (jwt) headers.authorization = `Bearer ${jwt}`
  if (body !== undefined) headers["content-type"] = "application/json"
  const work = (async () => {
    const res = await fetchImpl(`${API}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: merged,
    })
    const text = await res.text().catch(() => "")
    let payload = null
    try { payload = JSON.parse(text) } catch { payload = null }
    if (!res.ok || !envelopeOk(payload)) {
      const code = String(payload?.code ?? res.status)
      const message = redact(String(payload?.message ?? payload?.reason ?? text.slice(0, 300) ?? `HTTP ${res.status}`))
      if (res.status === 401 || isAuthCode(code)) throw new SiteError(401, "session_expired", message || "登录已失效")
      throw new SiteError(effectiveStatus(res, payload), code || "site_error", message || "站点请求失败")
    }
    return payload.data
  })()
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

// 列表形状容错：数组 / {items|list|data} / 分页对象
export function listOf(data) {
  if (Array.isArray(data)) return data
  if (data && typeof data === "object") {
    for (const key of ["items", "list", "data", "records", "rows"]) {
      if (Array.isArray(data[key])) return data[key]
    }
  }
  return []
}

export async function login(fetchImpl, { email, password, signal } = {}) {
  const data = await apiCall(fetchImpl, "/auth/login", { method: "POST", body: { email, password }, signal })
  if (data?.requires_2fa) {
    throw new SiteError(400, "two_factor_required", "该账号启用了两步验证（2FA），请改用「API Key」方式登录")
  }
  if (!data?.access_token) throw new SiteError(502, "login_shape", "登录响应里没有 access_token")
  return {
    access: String(data.access_token),
    refresh: data.refresh_token ? String(data.refresh_token) : "",
    expires: Number.isFinite(Number(data.expires_in)) && Number(data.expires_in) > 0 ? Date.now() + Number(data.expires_in) * 1000 : 0,
    user: data.user ?? null,
  }
}

export async function refreshJwt(fetchImpl, refreshToken, { signal } = {}) {
  const data = await apiCall(fetchImpl, "/auth/refresh", { method: "POST", body: { refresh_token: refreshToken }, signal })
  if (!data?.access_token) throw new SiteError(502, "refresh_shape", "续期响应里没有 access_token")
  const access = String(data.access_token)
  const expiresIn = Number(data.expires_in)
  // expires_in 站点标注可选：缺失时从 JWT exp 推算，绝不回 0 让合并记录保留陈旧过期值（续期风暴）。
  const expires = Number.isFinite(expiresIn) && expiresIn > 0
    ? Date.now() + expiresIn * 1000
    : jwtExpiresMs(access)
  return {
    access,
    refresh: data.refresh_token ? String(data.refresh_token) : refreshToken,
    expires,
  }
}

export const me = (fetchImpl, jwt, opts = {}) => apiCall(fetchImpl, "/auth/me", { jwt, ...opts })
export const listKeys = (fetchImpl, jwt, opts = {}) => apiCall(fetchImpl, "/keys", { jwt, ...opts })
export const announcements = (fetchImpl, jwt, opts = {}) => apiCall(fetchImpl, "/announcements", { jwt, ...opts })
export const redeem = (fetchImpl, jwt, body, opts = {}) => apiCall(fetchImpl, "/redeem", { method: "POST", jwt, body, ...opts })
export const referralSummary = (fetchImpl, jwt, opts = {}) => apiCall(fetchImpl, "/referrals/summary", { jwt, ...opts })
export const updateKey = (fetchImpl, jwt, id, patch, opts = {}) =>
  apiCall(fetchImpl, `/keys/${encodeURIComponent(String(id))}`, { method: "PUT", jwt, body: patch, ...opts })
export const availableGroups = (fetchImpl, jwt, opts = {}) => apiCall(fetchImpl, "/groups/available", { jwt, ...opts })
export const subscriptionProgress = (fetchImpl, jwt, opts = {}) => apiCall(fetchImpl, "/subscriptions/progress", { jwt, ...opts })

export async function createKey(fetchImpl, jwt, { name, groupId, signal } = {}) {
  const body = { name: name || "magpie" }
  if (groupId !== undefined && groupId !== null) body.group_id = groupId
  const data = await apiCall(fetchImpl, "/keys", { method: "POST", jwt, body, signal })
  const key = String(data?.key ?? "").trim()
  if (!key) throw new SiteError(502, "key_shape", "创建 Key 的响应里没有明文 key")
  return { key, record: data }
}

// 严格数值：只认有限 number 或非空数字串；null/布尔/数组/空白 → null（0 与「没报」必须区分）
export function numOrNull(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "string") {
    const s = value.trim()
    if (!s || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) return null
    const n = Number(s)
    return Number.isFinite(n) ? n : null
  }
  return null
}

// 选 Key：只认 status=active（quota_exhausted/expired/inactive 都会立刻 429/401）；
// 没有 status 字段的老记录才退一步当可用。没有可用 Key 返回 null → 登录流程去创建。
export function pickKey(keys) {
  const list = listOf(keys).filter((k) => k && typeof k === "object" && String(k.key ?? "").trim())
  const active = list.filter((k) => String(k.status ?? "").toLowerCase() === "active")
  if (active.length) return active.find((k) => k.group_id) ?? active[0]
  const legacy = list.filter((k) => !k.status)
  return legacy.find((k) => k.group_id) ?? legacy[0] ?? null
}

// 订阅窗口归一：{subscription, progress{group_name,daily?,weekly?,monthly?}}
export function subscriptionWindows(data) {
  const out = []
  const rows = listOf(data)
  const money = (v) => (Number.isFinite(v) ? `$${v.toFixed(2)}` : "?")
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const sub = row.subscription && typeof row.subscription === "object" ? row.subscription : {}
    const progress = row.progress && typeof row.progress === "object" ? row.progress : row
    const groupName = String(progress.group_name ?? sub.group_name ?? sub.name ?? sub.group?.name ?? "订阅")
    for (const span of ["daily", "weekly", "monthly"]) {
      const w = progress[span]
      if (!w || typeof w !== "object") continue
      const limit = numOrNull(w.limit_usd)
      const usedUsd = numOrNull(w.used_usd)
      const pct = numOrNull(w.percentage)
      const remaining = numOrNull(w.remaining_usd)
      const pctUsed = pct !== null
        ? Math.max(0, Math.min(100, pct))
        : (limit !== null && limit > 0 && usedUsd !== null ? Math.min(100, (usedUsd / limit) * 100) : null)
      if (pctUsed === null) continue          // 上游没报就算未知，绝不填 0（0% 会被路由排到队首）
      const label = span === "daily" ? "日额度" : span === "weekly" ? "周额度" : "月额度"
      out.push({
        name: `${groupName} ${label}`,
        used: Math.round(pctUsed * 100) / 100,
        ...(limit !== null ? { limit } : {}),
        ...(usedUsd !== null ? { amount: usedUsd } : {}),
        display: usedUsd !== null && limit !== null
          ? `${money(usedUsd)} / ${money(limit)}${remaining !== null ? ` · 剩余 ${money(remaining)}` : ""}`
          : `已用 ${Math.round(pctUsed)}%`,
        ...(w.resets_at ? { resetsAt: String(w.resets_at) } : {}),
      })
    }
  }
  return out
}
