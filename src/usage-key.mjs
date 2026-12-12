// Key 级额度：GET {BASE}/usage（Bearer sk-…）
//
// 真实响应（Wei-Shaw/sub2api 源码 + 2026-12-13 真 Key 实测）：
//   unrestricted 钱包：{mode:"unrestricted",isValid:true,planName:"钱包余额",balance,remaining,unit:"USD",usage:{...}}
//   unrestricted 订阅：{mode:"unrestricted",isValid:true,planName:"G",remaining,subscription:{daily_*...}}
//   quota_limited：  {mode:"quota_limited",status,isValid,quota:{limit,used,remaining},rate_limits:[{window,limit,used,remaining,reset_at}],expires_at,days_until_expiry}
// 铁律：缺值不编造；limit<=0 不产 used 百分比；403 无分组静默空数组；其余错误抛 SiteError/ApiError 且文案脱敏。
import { BASE } from "./provider.mjs"
import { ApiError, redact } from "./errors.mjs"
import { numOrNull } from "./omniai-api.mjs"

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
const WINDOW_LABELS = { "5h": "5 小时", "1d": "日", "7d": "周" }

export function keyUsage(fetchImpl, key, { signal } = {}) {
  const token = String(key ?? "").trim()
  if (!token) return Promise.resolve([])
  return (async () => {
    let res
    try {
      res = await fetchImpl(`${BASE}/usage`, {
        method: "GET",
        headers: { accept: "application/json", "user-agent": UA, authorization: `Bearer ${token}` },
        signal,
      })
    } catch (error) {
      // 取消必须原样上抛，不能被脱敏吞掉
      if (signal?.aborted || error?.name === "AbortError") throw error
      throw new ApiError(502, "upstream_error", redact(`额度查询失败：${error?.message ?? error}`), { signIn: "kept" })
    }
    // 403 表示 Key 的分组/订阅无额度读取权限：宿主不该把这当账号过期
    if (res.status === 403) return []
    let payload = null
    const text = await res.text().catch(() => "")
    try { payload = JSON.parse(text) } catch { payload = null }
    if (!res.ok) {
      const code = String(payload?.code ?? payload?.error?.code ?? res.status)
      const msg = redact(String(payload?.message ?? payload?.error?.message ?? text.slice(0, 200) ?? `HTTP ${res.status}`))
      if (res.status === 401) throw new ApiError(401, "invalid_api_key", msg || "API Key 已失效", { signIn: "expired" })
      if (res.status === 429) throw new ApiError(429, "rate_limited", msg || "额度查询被限流", { retryAfter: 60 })
      throw new ApiError(res.status, code || "site_error", msg || `额度查询失败（HTTP ${res.status}）`, { signIn: "kept" })
    }
    return keyUsageWindows(payload)
  })()
}

// 纯函数：/{BASE}/usage 响应 → magpie windows（便于直接单测映射）
export function keyUsageWindows(data) {
  if (!data || typeof data !== "object") return []
  const mode = String(data.mode ?? "")
  const out = []
  const unit = String(data.unit ?? "USD").toUpperCase() === "CNY" ? "CNY" : "USD"
  const money = (n) => `${unit === "CNY" ? "¥" : "$"}${n.toFixed(2)}`

  const balance = numOrNull(data.balance)
  const remaining = numOrNull(data.remaining)
  if (mode === "unrestricted") {
    const sub = data.subscription && typeof data.subscription === "object" ? data.subscription : {}
    const plan = String(data.planName ?? "").trim()
    const spans = [
      ["daily", "日额度", sub.daily_usage_usd, sub.daily_limit_usd],
      ["weekly", "周额度", sub.weekly_usage_usd, sub.weekly_limit_usd],
      ["monthly", "月额度", sub.monthly_usage_usd, sub.monthly_limit_usd],
    ]
    for (const [span, label, usedRaw, limitRaw] of spans) {
      const used = numOrNull(usedRaw)
      const limit = numOrNull(limitRaw)
      if (used === null || limit === null || limit <= 0) continue
      out.push({
        name: plan ? `${plan} ${label}` : label,
        used: Math.round(Math.min(100, Math.max(0, (used / limit) * 100)) * 100) / 100,
        amount: used,
        limit,
        display: `${money(used)} / ${money(limit)}`,
        ...(span === "weekly" && sub.weekly_window_start ? { resetsAt: String(sub.weekly_window_start) } : {}),
        ...(span === "monthly" && sub.expires_at ? { resetsAt: String(sub.expires_at) } : {}),
      })
    }
    const wallet = balance !== null ? balance : remaining
    if (wallet !== null) out.push({ name: "账户余额", balance: wallet, display: money(wallet) })
    return out
  }

  if (mode === "quota_limited") {
    const quota = data.quota && typeof data.quota === "object" ? data.quota : {}
    const qlimit = numOrNull(quota.limit)
    const qused = numOrNull(quota.used)
    const qremain = numOrNull(quota.remaining)
    if (qlimit !== null && qlimit > 0 && qused !== null) {
      out.push({
        name: "Key 总额度",
        used: Math.round(Math.min(100, Math.max(0, (qused / qlimit) * 100)) * 100) / 100,
        amount: qused,
        limit: qlimit,
        display: `${money(qused)} / ${money(qlimit)}${qremain !== null ? ` · 剩余 ${money(qremain)}` : ""}`,
      })
    } else if (qremain !== null) {
      // limit 缺失/为 0 时绝不算百分比，只显示余额
      out.push({ name: "Key 剩余额度", balance: qremain, display: money(qremain) })
    }
    const limits = Array.isArray(data.rate_limits) ? data.rate_limits : []
    for (const row of limits) {
      if (!row || typeof row !== "object") continue
      const limit = numOrNull(row.limit)
      const used = numOrNull(row.used)
      const rem = numOrNull(row.remaining)
      const window = String(row.window ?? "").trim()
      const name = `速率限制 ${WINDOW_LABELS[window] ?? (window || "窗口")}`
      if (limit !== null && limit > 0 && used !== null) {
        out.push({
          name,
          used: Math.round(Math.min(100, Math.max(0, (used / limit) * 100)) * 100) / 100,
          amount: used,
          limit,
          display: `${money(used)} / ${money(limit)}${rem !== null ? ` · 剩余 ${money(rem)}` : ""}`,
          ...(row.reset_at ? { resetsAt: String(row.reset_at) } : {}),
        })
      } else if (rem !== null) {
        out.push({ name, balance: rem, display: money(rem), ...(row.reset_at ? { resetsAt: String(row.reset_at) } : {}) })
      }
    }
    if (typeof data.expires_at === "string" && data.expires_at) {
      const days = numOrNull(data.days_until_expiry)
      out.push({
        name: "Key 到期",
        display: `到期 ${data.expires_at}${days !== null ? `（${days > 0 ? "剩 " : days === 0 ? "今日" : "已过期 "}${days > 0 ? `${days} 天` : days === 0 ? "" : `${Math.abs(days)} 天`}）` : ""}`,
        aside: data.expires_at,
      })
    }
    return out
  }

  // 未知 mode：只报站点确实给了的有限数字，不猜窗口
  if (balance !== null) out.push({ name: "账户余额", balance, display: money(balance) })
  else if (remaining !== null) out.push({ name: "剩余额度", balance: remaining, display: money(remaining) })
  return out
}
