// 每日签到 —— 站点自定义端点，数字 code 信封，不经过 /api/v1 的 apiCall
//
// 端点（站点实测 / MISSION F3）：
//   GET  https://sub.omniai.cc/api/checkin/status  → jwt Bearer
//   POST https://sub.omniai.cc/api/checkin         → jwt Bearer，空 body
// 返回 magpie auth.checkin 形状：
//   {outcome:"claimed|done|ineligible|inactive|failed|pending",credit?,streak?,message?,until?,summary?}
// 铁律：纯 Key 无 access/refresh → ineligible；401 → failed 且绝不 expired；
//       取消/超时不能被 soft 吞成 done；失败不能说「没有可领项」。
import { SITE } from "./provider.mjs"
import { numOrNull, readBoundedText } from "./omniai-api.mjs"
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

/**
 * 按 UTC+8（北京时间）计算当前日期字符串 "YYYY-MM-DD"，不依赖本机时区。
 */
export function beijingDay(nowMs = Date.now()) {
  const d = new Date(nowMs + 8 * 3600 * 1000)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, "0")
  const day = String(d.getUTCDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

/**
 * 把站点 status 的 data 归一成统一摘要对象，缺字段用 null。
 */
export function checkinSummary(statusData) {
  const d = statusData && typeof statusData === "object" ? statusData : {}
  const boolOrNull = (v) => (typeof v === "boolean" ? v : null)
  const history = Array.isArray(d.history)
    ? d.history.map((h) => ({
        date: h?.date ?? null,
        amount: numOrNull(h?.amount),
        at: h?.at ?? null,
      }))
    : null
  return {
    enabled: boolOrNull(d.enabled),
    checkedIn: boolOrNull(d.checked_in),
    canCheckin: boolOrNull(d.can_checkin),
    amount: numOrNull(d.amount),
    baseAmount: numOrNull(d.base_amount),
    tomorrowAmount: numOrNull(d.tomorrow_amount),
    streak: numOrNull(d.streak),
    monthCount: numOrNull(d.month_count),
    monthTotal: numOrNull(d.month_total),
    month: typeof d.month === "string" ? d.month : null,
    periodKey: typeof d.period_key === "string" ? d.period_key : null,
    nextResetAt: typeof d.next_reset_at === "string" ? d.next_reset_at : null,
    history,
  }
}

function headers(jwt) {
  return { accept: "application/json", "user-agent": UA, authorization: `Bearer ${jwt}` }
}

async function readJson(res, signal) {
  // 有界读体（复审 R4-5）：不再裸 res.text()，空闲/总时限/体积帽护栏，挂死 body 会收尾。
  let text = ""
  try { text = await readBoundedText(res, undefined, { signal }) } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error
    text = ""
  }
  try { return { payload: JSON.parse(text), text } } catch { return { payload: null, text } }
}

// data:null 不得回退成信封 payload 冒充数据（复审 R4-5，与 tools.readEnvelope 同口径）：
// 有 data 键就用 data（null→{} 空数据，走 failed/inactive 而非伪成功）；无 data 键才用裸 payload。
function dataOf(payload) {
  return (payload && typeof payload === "object" && Object.hasOwn(payload, "data")) ? payload.data : payload
}

function envelope(payload, status) {
  if (!payload || typeof payload !== "object") return { ok: false, code: String(status ?? ""), message: "" }
  // 站点严格 code===0 才成功；兼容 payload 无 code 但 success===true
  const n = numOrNull(payload.code)
  const code = n !== null ? String(n) : String(payload.code ?? "")
  const ok = (n === 0 || code === "0") || (payload.code === undefined && payload.success === true)
  return { ok, payload, code, message: redact(String(payload.message ?? payload.msg ?? "")) }
}

function isDone(payload, statusCode = 0) {
  if (statusCode === 409) return true
  if (typeof payload?.checked_in === "boolean" && payload.checked_in) return true
  if (typeof payload?.checked_in_today === "boolean" && payload.checked_in_today) return true
  // can_checkin===false 单独不证明已领，由 checkinStatus 分流为 inactive
  const code = String(payload?.code ?? statusCode ?? "")
  const text = `${code} ${payload?.message ?? payload?.msg ?? ""}`
  return /DAILY_CHECKIN_ALREADY|ALREADY_CHECKED|ALREADY_DONE|已签到|已领取/.test(text)
}

function creditOf(payload) {
  const candidates = [
    payload?.data?.amount, payload?.amount, payload?.reward_amount, payload?.reward, payload?.credit, payload?.quota_awarded,
    payload?.data?.reward_amount, payload?.data?.reward,
  ]
  for (const v of candidates) {
    const n = numOrNull(v)
    if (n !== null) return n
  }
  return null
}

function streakOf(payload) {
  const candidates = [payload?.data?.streak, payload?.streak, payload?.continuous_days, payload?.data?.continuous_days]
  for (const v of candidates) {
    const n = numOrNull(v)
    if (n !== null) return n
  }
  return null
}

function untilOf(payload) {
  // 优先读站点权威字段 next_reset_at
  const v = payload?.next_reset_at
    ?? payload?.data?.next_reset_at
    ?? payload?.next_checkin_at
    ?? payload?.reset_at
    ?? payload?.until
    ?? payload?.tomorrow
    ?? payload?.data?.next_checkin_at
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

function isPausedMessage(msg) {
  const s = String(msg ?? "")
  return /暂停|paused|DISABLED/i.test(s)
}

// 出口地区/地理封锁是网络出口属性，不是账号权限：归 transient failed（调度器短退避、不写
// ineligibleDay），绝不误判 ineligible 把当天永久锁死且不自愈（陷阱 #563）。站点 body 形如
// {error:{code:"region_unavailable",message:"Our services are currently unavailable in your region."}}。
function regionBlocked(payload) {
  const code = String(payload?.error?.code ?? payload?.code ?? "").toLowerCase()
  if (code === "region_unavailable") return true
  if (/region|geo|country/.test(code) && /unavail|block|restrict|forbid/.test(code)) return true
  const msg = String(payload?.error?.message ?? payload?.message ?? payload?.msg ?? "")
  return /unavailable in your (region|country)|not available in your (region|country)|region[_ ]unavailable|geo[_ ]?restrict/i.test(msg)
}

function isValidMonth(m) {
  return /^\d{4}-\d{2}$/.test(String(m ?? ""))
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
  const { payload, text } = await readJson(res, signal)
  return { res, payload, text }
}

// 只读状态：inactive / done / pending / ineligible
export async function checkinStatus(fetchImpl, jwt, { signal, month } = {}) {
  const token = String(jwt ?? "").trim()
  if (!token || !jwtStillValid(token)) return ineligibleResult({})
  try {
    let url = STATUS_URL
    if (isValidMonth(month)) {
      url += `?month=${encodeURIComponent(month)}`
    }
    const { res, payload } = await request(fetchImpl, url, { method: "GET", jwt: token, signal })
    if (res.status === 401) return authFailure(payload?.message)
    if (res.status === 403) {
      if (regionBlocked(payload)) return failed("站点暂不可用：出口地区被限制（region_unavailable），请改用直连或稍后重试", 403)
      const msg = String(payload?.message ?? payload?.msg ?? "")
      if (isPausedMessage(msg)) {
        return { outcome: "inactive", message: redact(msg) || "签到已暂停，请稍后再试" }
      }
      return { outcome: "ineligible", message: "该账号无权使用站点签到" }
    }
    if (res.status === 404) {
      return { outcome: "ineligible", message: "该账号无权使用站点签到" }
    }
    if (!res.ok) return failed(payload?.message || `签到状态查询失败（HTTP ${res.status}）`, res.status)
    const env = envelope(payload, res.status)
    if (!env.ok) {
      if (env.code === "401" || /AUTH|UNAUTHORIZED|INVALID_TOKEN/i.test(env.code)) return authFailure(env.message)
      if (/DISABLED|NOT_ENABLED|INACTIVE|CLOSED/.test(env.code)) return { outcome: "inactive", message: env.message || "站点未开启签到" }
      return failed(env.message || `签到状态查询失败（code ${env.code}）`, res.status)
    }
    const data = dataOf(payload) ?? {}
    if (data.enabled === false) {
      return { outcome: "inactive", message: "站点当前未开启签到" }
    }
    const summary = checkinSummary(data)
    const until = untilOf(payload) ?? untilOf(data) ?? summary.nextResetAt ?? undefined
    // done 只认强证据：checked_in:true / checked_in_today:true / 409 / 精确已签到语义
    if (isDone(data, res.status) || isDone(payload, res.status)) {
      return {
        outcome: "done",
        ...(streakOf(data) !== null ? { streak: streakOf(data) } : {}),
        ...(until ? { until } : {}),
        summary,
        message: "今天已经签到过了",
      }
    }
    // can_checkin:false 单独不证明已领（可能是暂停/未到时间/资格问题）→ inactive，可稍后重试
    if (data.can_checkin === false) {
      return {
        outcome: "inactive",
        ...(until ? { until } : {}),
        summary,
        message: "当前不可签到（站点未确认可领取），稍后重试",
      }
    }
    // pending（宿主会据此发 POST 领取）必须有明确的可签证据：checked_in:false 或 can_checkin:true。
    // 空 data / 字段缺失绝不自动 pending，避免 scheduler 在状态不明时盲目发领取请求。
    if (data.checked_in === false || data.can_checkin === true) {
      return {
        outcome: "pending",
        ...(until ? { until } : {}),
        summary,
        message: redact(String(payload?.message ?? data?.message ?? "今天还没签到，可以领取")),
      }
    }
    return {
      outcome: "failed",
      ...(until ? { until } : {}),
      summary,
      message: "站点状态未提供签到资格信息（缺少 checked_in/can_checkin），暂不自动领取，请稍后重新查询",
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
    if (res.status === 403) {
      if (regionBlocked(payload)) return failed("站点暂不可用：出口地区被限制（region_unavailable），请改用直连或稍后重试", 403)
      const msg = String(payload?.message ?? payload?.msg ?? "")
      if (isPausedMessage(msg)) {
        return { outcome: "inactive", message: redact(msg) || "签到已暂停，请稍后再试" }
      }
      return { outcome: "ineligible", message: "该账号无权领取签到奖励" }
    }
    if (res.status === 409 || isDone(payload, res.status) || isDone(payload?.data, res.status)) {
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
      if (/ALREADY|DAILY_CHECKIN_ALREADY|CHECKED_IN/.test(env.code) || /ALREADY|DAILY_CHECKIN_ALREADY|CHECKED_IN|已签到|已领取/.test(env.message)) {
        return { outcome: "done", message: "今天已经签到过了" }
      }
      if (/DISABLED|NOT_ENABLED|INACTIVE|CLOSED/.test(env.code) || /disabled|not enabled|未开启|关闭/.test(env.message)) {
        return { outcome: "inactive", message: env.message || "站点未开启签到" }
      }
      return failed(env.message || `签到领取失败（code ${env.code}）`, res.status)
    }
    const data = dataOf(payload) ?? {}
    // code:0 但 message 表示功能关闭/暂停：不算领取成功，inactive 可稍后重试
    if (data.enabled === false || /disabled|not enabled|paused|未开启|关闭|暂停/i.test(env.message)) {
      return { outcome: "inactive", message: env.message || "站点未开启签到" }
    }
    const credit = creditOf(payload)
    if (credit === null) {
      // 站点说成功却没给有限 amount：不能声称领取成功，也不能说「没有可领项」
      return failed("站点返回成功但未给出有效的签到奖励数额，请稍后查看站点余额或重新查询签到状态")
    }
    const until = untilOf(payload) ?? untilOf(data) ?? undefined
    const periodKey = typeof data.period_key === "string" ? data.period_key : (typeof payload?.period_key === "string" ? payload.period_key : undefined)
    return {
      outcome: "claimed",
      credit,
      ...(streakOf(data) !== null ? { streak: streakOf(data) } : {}),
      ...(until ? { until } : {}),
      ...(periodKey ? { periodKey } : {}),
      message: redact(String(payload?.message ?? data?.message ?? "签到成功")),
    }
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error
    return failed(error?.message ?? error)
  }
}

export const CHECKIN_EXPORTS = ["checkinStatus", "claimCheckin"]
