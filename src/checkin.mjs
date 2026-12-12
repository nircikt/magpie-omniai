// 每日签到 —— 站点自定义端点，数字 code 信封，不经过 /api/v1 的 apiCall
//
// 端点（站点实测 / MISSION F3）：
//   GET  https://sub.omniai.cc/api/checkin/status  → jwt Bearer
//   POST https://sub.omniai.cc/api/checkin         → jwt Bearer，空 body
// 返回 magpie auth.checkin 形状：
//   {outcome:"claimed|done|ineligible|inactive|failed",credit?,streak?,message?,until?}
// 铁律：纯 Key 无 access/refresh → ineligible；401 → failed 且绝不 expired；
//       取消/超时不能被 soft 吞成 done；失败不能说「没有可领项」。
import { SITE } from "./provider.mjs"
import { numOrNull } from "./omniai-api.mjs"
import { redact } from "./errors.mjs"

const STATUS_URL = `${SITE}/api/checkin/status`
const CLAIM_URL = `${SITE}/api/checkin`
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

function b64url(s) {
  try {
    const p = String(s ?? "").split(".")[0].replace(/-/g, "+").replace(/_/g, "/")
    return Buffer.from(p, "base64").toString("utf8")
  } catch { return "" }
}

export function jwtStillValid(jwt, nowMs = Date.now()) {
  const s = String(jwt ?? "").trim()
  if (!s) return false
  const parts = s.split(".")
  if (parts.length !== 3) return true           // 不按格式猜过期（站点JWT可能不是标准三段）
  try {
    const exp = JSON.parse(b64url(parts[1])).exp
    const n = numOrNull(exp)
    if (n === null || n <= 0) return true
    return n * 1000 - nowMs > 60_000
  } catch { return true }
}

export function ineligibleResult(auth) {
  // 站点账号登录才有签到资格：refresh 或 access 任一存在即视为有账号登录记录
  const hasSiteAccount = String(auth?.access ?? "").trim().length > 0 || String(auth?.refresh ?? "").trim().length > 0
  if (hasSiteAccount) return null
  return {
    outcome: "ineligible",
    message: "需站点账号登录（邮箱+密码）后才能签到；API Key 登录无签到资格",
  }
}

function headers(jwt) {
  return { accept: "application/json", "user-agent": UA, authorization: `Bearer ${jwt}` }
}

async function readJson(res) {
  const text = await res.text().catch(() => "")
  try { return { payload: JSON.parse(text), text } } catch { return { payload: null, text } }
}

function envelope(payload, status) {
  if (!payload || typeof payload !== "object") return { ok: false, code: String(status ?? ""), message: "" }
  // 站点信封是数字 code：0/200/20000 成功；其余失败；success:true 兼容
  const n = numOrNull(payload.code)
  const code = n !== null ? String(n) : String(payload.code ?? "")
  const ok = payload.success === true || n === 0 || n === 200 || n === 20000 || code === "0" || code === "200" || code === "20000"
  return { ok, payload, code, message: redact(String(payload.message ?? payload.msg ?? "")) }
}

function isDone(payload, statusCode = 0) {
  if (statusCode === 409) return true
  if (typeof payload?.checked_in === "boolean" && payload.checked_in) return true
  if (typeof payload?.checked_in_today === "boolean" && payload.checked_in_today) return true
  if (payload?.can_checkin === false) return true
  const code = String(payload?.code ?? statusCode ?? "")
  const text = `${code} ${payload?.message ?? payload?.msg ?? ""}`
  return /DAILY_CHECKIN_ALREADY|ALREADY_CHECKED|ALREADY_DONE|已签到|已领取/.test(text)
}

function creditOf(payload) {
  const candidates = [
    payload?.amount, payload?.reward_amount, payload?.reward, payload?.credit, payload?.quota_awarded,
    payload?.data?.amount, payload?.data?.reward_amount, payload?.data?.reward,
  ]
  for (const v of candidates) {
    const n = numOrNull(v)
    if (n !== null) return n
  }
  return null
}

function streakOf(payload) {
  const candidates = [payload?.streak, payload?.continuous_days, payload?.data?.streak, payload?.data?.continuous_days]
  for (const v of candidates) {
    const n = numOrNull(v)
    if (n !== null) return n
  }
  return null
}

function untilOf(payload) {
  const v = payload?.next_checkin_at ?? payload?.reset_at ?? payload?.until ?? payload?.tomorrow ?? payload?.data?.next_checkin_at
  return typeof v === "string" && v ? v : undefined
}

function failed(message, status = 0) {
  return { outcome: "failed", message: redact(message || `签到请求失败（HTTP ${status}）`) }
}

function authFailure(message) {
  // 401 只表示站点会话失效/未登录；绝不能标 sign_in:expired（聊天 Key 仍有效）
  const text = String(message ?? "").trim()
  const hint = /重新|登录|失效|过期|登录态/.test(text)
    ? text
    : "站点登录态失效，请重新用站点账号登录后再签到"
  return failed(hint, 401)
}

async function request(fetchImpl, url, { method, jwt, signal }) {
  if (typeof fetchImpl !== "function") throw new Error("fetchImpl 不是函数")
  const init = { method, headers: headers(jwt), signal }
  if (method === "POST") init.body = ""
  let res
  try {
    res = await fetchImpl(url, init)
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error
    throw new Error(redact(`签到请求失败：${error?.message ?? error}`))
  }
  const { payload, text } = await readJson(res)
  return { res, payload, text }
}

// 只读状态：inactive / done / 可签到
export async function checkinStatus(fetchImpl, jwt, { signal } = {}) {
  const token = String(jwt ?? "").trim()
  if (!token || !jwtStillValid(token)) return ineligibleResult({})
  try {
    const { res, payload } = await request(fetchImpl, STATUS_URL, { method: "GET", jwt: token, signal })
    if (res.status === 401) return authFailure(payload?.message)
    if (res.status === 403 || res.status === 404) {
      return { outcome: "ineligible", message: "该账号无权使用站点签到" }
    }
    if (!res.ok) return failed(payload?.message || `签到状态查询失败（HTTP ${res.status}）`, res.status)
    const env = envelope(payload, res.status)
    if (!env.ok) {
      if (env.code === "401" || /AUTH|UNAUTHORIZED|INVALID_TOKEN/i.test(env.code)) return authFailure(env.message)
      if (/DISABLED|NOT_ENABLED|INACTIVE|CLOSED/.test(env.code)) return { outcome: "inactive", message: env.message || "站点未开启签到" }
      return failed(env.message || `签到状态查询失败（code ${env.code}）`, res.status)
    }
    if (payload?.enabled === false || payload?.data?.enabled === false) {
      return { outcome: "inactive", message: "站点当前未开启签到" }
    }
    if (isDone(payload)) {
      return {
        outcome: "done",
        ...(streakOf(payload) !== null ? { streak: streakOf(payload) } : {}),
        ...(untilOf(payload) ? { until: untilOf(payload) } : {}),
        message: "今天已经签到过了",
      }
    }
    // 站点没说「今天已签」也没说无权限 = 状态可签但未签：这是内部 pending 语义，
    // 绝不能报成 ineligible（ineligible 在宿主意指「不适用」，会让 auth.checkin 直接放弃领取）。
    return {
      outcome: "pending",
      message: redact(String(payload?.message ?? payload?.data?.message ?? "今天还没签到，可以领取")),
    }
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error
    return failed(error?.message ?? error)
  }
}

// 领取：成功 amount 用 numOrNull，null 不算成功；409/done 视为已签；401 只 failed 不 expired
export async function claimCheckin(fetchImpl, jwt, { signal } = {}) {
  const token = String(jwt ?? "").trim()
  if (!token || !jwtStillValid(token)) return ineligibleResult({})
  try {
    const { res, payload } = await request(fetchImpl, CLAIM_URL, { method: "POST", jwt: token, signal })
    if (res.status === 401) return authFailure(payload?.message)
    if (res.status === 403) return { outcome: "ineligible", message: "该账号无权领取签到奖励" }
    if (res.status === 409 || isDone(payload, payload, res.status)) {
      return {
        outcome: "done",
        ...(streakOf(payload) !== null ? { streak: streakOf(payload) } : {}),
        ...(untilOf(payload) ? { until: untilOf(payload) } : {}),
        message: "今天已经签到过了",
      }
    }
    if (!res.ok) return failed(payload?.message || `签到领取失败（HTTP ${res.status}）`, res.status)
    const env = envelope(payload, res.status)
    if (!env.ok) {
      if (env.code === "401" || /AUTH|UNAUTHORIZED|INVALID_TOKEN/i.test(env.code)) return authFailure(env.message)
      if (/ALREADY|DAILY_CHECKIN_ALREADY|CHECKED_IN/.test(env.code)) return { outcome: "done", message: "今天已经签到过了" }
      if (/DISABLED|NOT_ENABLED|INACTIVE|CLOSED/.test(env.code) || /disabled|not enabled|未开启|关闭/.test(env.message)) {
        return { outcome: "inactive", message: env.message || "站点未开启签到" }
      }
      return failed(env.message || `签到领取失败（code ${env.code}）`, res.status)
    }
    const credit = creditOf(payload)
    if (credit === null) {
      // 站点说成功却没给有限 amount：不能声称领取成功，也不能说「没有可领项」
      return failed("站点返回成功但未给出有效的签到奖励数额，请稍后查看站点余额或重新查询签到状态")
    }
    return {
      outcome: "claimed",
      credit,
      ...(streakOf(payload) !== null ? { streak: streakOf(payload) } : {}),
      ...(untilOf(payload) ? { until: untilOf(payload) } : {}),
      message: redact(String(payload?.message ?? payload?.data?.message ?? "签到成功")),
    }
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error
    return failed(error?.message ?? error)
  }
}

export const CHECKIN_EXPORTS = ["checkinStatus", "claimCheckin"]
