// Key 级额度 GET {BASE}/usage —— stub fetch，零联网，真实源码 import
import test from "node:test"
import assert from "node:assert/strict"
import { keyUsage, keyUsageWindows } from "../src/usage-key.mjs"

const BASE = "https://sub.omniai.cc/v1"
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

test("keyUsage unrestricted 钱包：balance/remaining 是有限数字，缺值不编造", async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers })
    return json({ mode: "unrestricted", isValid: true, planName: "钱包余额", balance: 1759.9651492, remaining: 1759.9651492, unit: "USD", usage: { total: { cost: 2.03 } } })
  }
  const out = await keyUsage(fetchImpl, "sk-test-key-0001")
  assert.equal(seen[0].url, `${BASE}/usage`)
  assert.equal(seen[0].headers.authorization, "Bearer sk-test-key-0001")
  assert.equal(out.length, 1)
  assert.equal(out[0].name, "账户余额")
  assert.equal(out[0].balance, 1759.9651492)
  assert.equal(out[0].used, undefined)
})

test("keyUsage unrestricted 订阅：日/周/月窗口按 limit>0 产百分比，缺 limit 不产", async () => {
  const fetchImpl = async () => json({
    mode: "unrestricted", planName: "Claude Pro", remaining: 7.5, unit: "USD", balance: null,
    subscription: {
      daily_usage_usd: 2.5, daily_limit_usd: 10,
      weekly_usage_usd: 5, weekly_limit_usd: null,
      monthly_usage_usd: 12, monthly_limit_usd: 0,
      weekly_window_start: "2026-12-08T00:00:00Z",
    },
  })
  const out = await keyUsage(fetchImpl, "sk-test-key-0002")
  assert.equal(out.length, 2)
  assert.equal(out[0].name, "Claude Pro 日额度")
  assert.equal(out[0].used, 25)
  assert.equal(out[0].limit, 10)
  assert.equal(out[0].resetsAt, undefined)
  assert.equal(out.find((w) => w.name === "账户余额").balance, 7.5)
})

test("keyUsage quota_limited：quota/rate_limits 只在有限且 limit>0 时产 used，reset_at → resetsAt，expires_at → aside", async () => {
  const fetchImpl = async () => json({
    mode: "quota_limited", isValid: true, status: "active",
    quota: { limit: 20, used: 5, remaining: 15 },
    rate_limits: [
      { window: "5h", limit: 10, used: 2, remaining: 8, reset_at: "2026-12-13T06:00:00Z" },
      { window: "1d", limit: 0, used: 4, remaining: -1, reset_at: "2026-12-14T00:00:00Z" },
      { window: "7d", limit: 50, used: "bad", remaining: 50 },
    ],
    expires_at: "2026-12-20T00:00:00Z", days_until_expiry: 7,
  })
  const out = await keyUsage(fetchImpl, "sk-test-key-0003")
  const quota = out.find((w) => w.name === "Key 总额度")
  assert.equal(quota.used, 25)
  assert.equal(quota.limit, 20)
  const rl5h = out.find((w) => w.name === "速率限制 5 小时")
  assert.equal(rl5h.used, 20)
  assert.equal(rl5h.resetsAt, "2026-12-13T06:00:00Z")
  // limit=0 / used 非数字：只出 balance/aside，不产 used
  const rl1d = out.find((w) => w.name === "速率限制 日")
  assert.equal(rl1d?.used, undefined)
  assert.equal(rl1d?.balance, -1)
  const rl7d = out.find((w) => w.name === "速率限制 周")
  assert.equal(rl7d?.used, undefined)
  const expiry = out.find((w) => w.name === "Key 到期")
  assert.equal(expiry.aside, "2026-12-20T00:00:00Z")
})

test("keyUsage limit=0 时绝不产 used 百分比", () => {
  const out = keyUsageWindows({ mode: "quota_limited", quota: { limit: 0, used: 5, remaining: -5 }, rate_limits: [] })
  assert.equal(out.some((w) => Number.isFinite(w.used)), false)
  assert.equal(out[0].balance, -5)
})

test("keyUsage 403 静默空数组，不抛", async () => {
  const out = await keyUsage(async () => json({ error: { message: "forbidden" } }, 403), "sk-test-key-0004")
  assert.deepEqual(out, [])
})

test("keyUsage 401 抛 ApiError(401) 且错误文本脱敏", async () => {
  await assert.rejects(
    keyUsage(async () => json({ error: { message: "bad key sk-abcdefghijklmnop" } }, 401), "sk-test-key-0005"),
    (error) => error.status === 401 && !String(error.message).includes("sk-abcdefghijklmnop"),
  )
})

test("keyUsage 429 / 5xx 抛 ApiError 且保留 status", async () => {
  await assert.rejects(
    keyUsage(async () => json({ message: "slow" }, 429), "sk-test-key-0006"),
    (error) => error.status === 429,
  )
  await assert.rejects(
    keyUsage(async () => json({ message: "boom" }, 500), "sk-test-key-0007"),
    (error) => error.status === 500,
  )
})

test("keyUsage signal 取消时透传 AbortError", async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  await assert.rejects(
    keyUsage(async () => { throw new Error("never") }, "sk-test-key-0008", { signal: ctrl.signal }),
    (error) => error.name === "AbortError" || ctrl.signal.aborted,
  )
})
