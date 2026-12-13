// 每日签到 —— stub fetch，零联网，真实源码 import
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkinStatus, claimCheckin, ineligibleResult, jwtStillValid, CHECKIN_EXPORTS, beijingDay, checkinSummary } from "../src/checkin.mjs"
import { OmniAIPlugin } from "../index.mjs"

const STATUS = "https://sub.omniai.cc/api/checkin/status"
const CLAIM = "https://sub.omniai.cc/api/checkin"
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const exp = (n) => `t.${Buffer.from(JSON.stringify({ exp: n })).toString("base64url")}.s`
const JWT = exp(4102444800)
const ciDirs = []
const ciDir = prefix => { const dir = mkdtempSync(join(tmpdir(), prefix)); ciDirs.push(dir); return dir }
after(() => { for (const dir of ciDirs) rmSync(dir, { recursive: true, force: true }) })

function router(routes) {
  return async (url, init = {}) => {
    const key = `${init.method ?? "GET"} ${url}`
    if (!routes[key]) throw new Error(`unexpected ${key}`)
    return routes[key](url, init)
  }
}

test("导出名明确为 checkinStatus / claimCheckin", () => {
  assert.deepEqual(CHECKIN_EXPORTS, ["checkinStatus", "claimCheckin"])
  assert.equal(typeof checkinStatus, "function")
  assert.equal(typeof claimCheckin, "function")
})

test("纯 Key 无 access/refresh → ineligible，且不会发请求", async () => {
  assert.equal(ineligibleResult({ type: "api", key: "sk-only" })?.outcome, "ineligible")
  assert.equal(ineligibleResult({ access: "jwt" }), null)
  assert.equal(ineligibleResult({ refresh: "r" }), null)
  const out = await claimCheckin(async () => { throw new Error("不应请求") }, "")
  assert.equal(out.outcome, "ineligible")
  assert.match(out.message, /需站点账号登录/)
})

test("checkinStatus enabled=false → inactive", async () => {
  const out = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ code: 0, data: { enabled: false } }) }), JWT)
  assert.equal(out.outcome, "inactive")
})

test("checkinStatus checked_in:true → done；can_checkin:false 单独 → inactive（不证明已领）", async () => {
  const a = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ code: 0, data: { checked_in: true, streak: 3 } }) }), JWT)
  assert.equal(a.outcome, "done")
  assert.equal(a.streak, 3)
  const b = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ code: 0, data: { can_checkin: false } }) }), JWT)
  assert.equal(b.outcome, "inactive", "can_checkin:false 单独不证明已领，应 inactive 可重试")
  // checked_in:true 是强证据，即使 can_checkin:false 也 done
  const c = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ code: 0, data: { checked_in: true, can_checkin: false } }) }), JWT)
  assert.equal(c.outcome, "done")
})

test("claimCheckin 成功 → claimed，amount 用 numOrNull，streak/until 透传", async () => {
  let seen = null
  const out = await claimCheckin(router({
    [`POST ${CLAIM}`]: (_url, init) => {
      seen = init
      return json({ code: 0, message: "签到成功", data: { amount: "0.5", streak: 2, next_reset_at: "2026-12-14T00:00:00Z" } })
    },
  }), JWT)
  assert.equal(out.outcome, "claimed")
  assert.equal(out.credit, 0.5)
  assert.equal(out.streak, 2)
  assert.equal(out.until, "2026-12-14T00:00:00Z")
  assert.equal(seen.method, "POST")
  assert.equal(seen.body, "")
  assert.match(seen.headers.authorization, /^Bearer /)
})

test("checkinStatus 明确未签 → pending；空 data → failed（绝不自动 pending 触发盲目 POST）", async () => {
  const fresh = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ code: 0, data: { checked_in: false, streak: 2 } }) }), JWT)
  assert.equal(fresh.outcome, "pending")
  assert.match(fresh.message, /还没签到/)
  const canTrue = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ code: 0, data: { can_checkin: true } }) }), JWT)
  assert.equal(canTrue.outcome, "pending")
  const bare = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ code: 0, data: {} }) }), JWT)
  assert.equal(bare.outcome, "failed", "空 data 不得自动 pending")
  assert.match(bare.message, /未提供签到资格信息/)
  // 只有无关字段（streak 等）也不构成可签证据
  const partial = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ code: 0, data: { streak: 2, amount: 10 } }) }), JWT)
  assert.equal(partial.outcome, "failed")
})

test("auth.checkin 集成：状态 pending 时必须真的去领取（今天第一次签到）", async () => {
  const hits = []
  const fetchImpl = async (url) => {
    const u = String(url)
    hits.push(u)
    if (u.endsWith("/api/checkin/status")) return json({ code: 0, data: { checked_in: false, can_checkin: true } })
    return json({ code: 0, data: { amount: 0.3 } })
  }
  const plugin = await OmniAIPlugin({ getAuth: async () => ({ type: "api", key: "sk-x", access: JWT, expires: Date.now() + 600_000 }) }, { fetch: fetchImpl, checkinDirectory: ciDir("omniai-ci-today-") })
  const out = await plugin.auth.checkin(async () => ({ type: "api", key: "sk-x", access: JWT, expires: Date.now() + 600_000 }), {}, {})
  assert.equal(out.outcome, "claimed", `必须领到奖励，实际 ${JSON.stringify(out)}`)
  assert.ok(hits.some((h) => h.endsWith("/api/checkin")), "必须打过领取端点")
})

test("auth.checkin 集成反例：status 空 data → 绝不发 POST 领取", async () => {
  const hits = []
  const fetchImpl = async (url, init = {}) => {
    hits.push(`${init.method ?? "GET"} ${url}`)
    return json({ code: 0, data: {} })
  }
  const plugin = await OmniAIPlugin({ getAuth: async () => ({ type: "api", key: "sk-x", access: JWT, expires: Date.now() + 600_000 }) }, { fetch: fetchImpl, checkinDirectory: ciDir("omniai-ci-empty-") })
  const out = await plugin.auth.checkin(async () => ({ type: "api", key: "sk-x", access: JWT, expires: Date.now() + 600_000 }), {}, {})
  assert.notEqual(out.outcome, "claimed")
  assert.notEqual(out.outcome, "pending")
  assert.ok(!hits.some((h) => h.startsWith("POST")), `状态不明时不得发领取 POST，实际 ${JSON.stringify(hits)}`)
})

test("claimCheckin amount 为 null → failed，不谎称成功", async () => {
  const out = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ code: 0, data: { amount: null } }) }), JWT)
  assert.equal(out.outcome, "failed")
  assert.match(out.message, /未给出有效/)
})

test("claimCheckin 409 / 已签 → done，不说没有可领项", async () => {
  const a = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ code: 409, message: "already" }, 409) }), JWT)
  assert.equal(a.outcome, "done")
  const b = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ code: 0, message: "今日已签到" }) }), JWT)
  assert.equal(b.outcome, "done")
})

test("claimCheckin 401 → failed，绝不标 expired，也不说没有可领项", async () => {
  const out = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ code: 401, message: "unauthorized" }, 401) }), JWT)
  assert.equal(out.outcome, "failed")
  assert.equal(out.signIn, undefined)
  assert.match(out.message, /重新用站点账号登录/)
})

test("claimCheckin 站点关闭 → inactive；403 → ineligible", async () => {
  const a = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ code: 0, message: "checkin disabled" }) }), JWT)
  assert.equal(a.outcome, "inactive")
  const b = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ code: 403, message: "forbidden" }, 403) }), JWT)
  assert.equal(b.outcome, "ineligible")
})

test("claimCheckin 取消 → 原样抛 AbortError，不吞成 done/claimed", async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  await assert.rejects(
    claimCheckin(async () => { throw new Error("never") }, JWT, { signal: ctrl.signal }),
    (error) => error.name === "AbortError" || ctrl.signal.aborted,
  )
})

test("jwtStillValid 不依赖真实 JWT 格式，exp 过期返回 false", () => {
  assert.equal(jwtStillValid("not-a-jwt"), true)
  const expired = exp(1)
  assert.equal(jwtStillValid(expired), false)
})

// ===== 新增测试 =====

test("envelope: code=200 不得判成功，只有 code=0 才成功", async () => {
  const out = await checkinStatus(router({
    [`GET ${STATUS}`]: () => json({ code: 200, message: "some error" }),
  }), JWT)
  // code=200 不是 0，envelope ok=false → 走 failed 分支
  assert.equal(out.outcome, "failed")
})

test("checkinStatus 带 next_reset_at → 返回 until 等于该值", async () => {
  const out = await checkinStatus(router({
    [`GET ${STATUS}`]: () => json({ code: 0, data: { next_reset_at: "2026-12-14T00:00:00+08:00", checked_in: false } }),
  }), JWT)
  assert.equal(out.until, "2026-12-14T00:00:00+08:00")
})

test("403 + message 含'暂停' → inactive；403 其它 message → ineligible", async () => {
  const paused = await checkinStatus(router({
    [`GET ${STATUS}`]: () => json({ code: 403, message: "每日签到已暂停" }, 403),
  }), JWT)
  assert.equal(paused.outcome, "inactive")
  assert.match(paused.message, /暂停/)

  const other = await checkinStatus(router({
    [`GET ${STATUS}`]: () => json({ code: 403, message: "无权限" }, 403),
  }), JWT)
  assert.equal(other.outcome, "ineligible")
})

test("claimCheckin 403 + 暂停 → inactive", async () => {
  const out = await claimCheckin(router({
    [`POST ${CLAIM}`]: () => json({ code: 403, message: "每日签到已暂停" }, 403),
  }), JWT)
  assert.equal(out.outcome, "inactive")
})

test("checkinStatus 完整 data → summary 各字段逐一相等", async () => {
  const fullData = {
    enabled: true,
    checked_in: false,
    can_checkin: true,
    amount: 10,
    base_amount: 10,
    tomorrow_amount: 20,
    streak: 3,
    month_count: 5,
    month_total: 60,
    month: "2026-12",
    period_key: "2026-12-13",
    next_reset_at: "2026-12-14T00:00:00+08:00",
    history: [
      { date: "2026-12-11", amount: 10, at: "2026-12-11T08:00:00Z" },
      { date: "2026-12-12", amount: 20, at: "2026-12-12T09:00:00Z" },
    ],
  }
  const out = await checkinStatus(router({
    [`GET ${STATUS}`]: () => json({ code: 0, data: fullData }),
  }), JWT)
  assert.equal(out.outcome, "pending")
  const s = out.summary
  assert.equal(s.enabled, true)
  assert.equal(s.checkedIn, false)
  assert.equal(s.canCheckin, true)
  assert.equal(s.amount, 10)
  assert.equal(s.baseAmount, 10)
  assert.equal(s.tomorrowAmount, 20)
  assert.equal(s.streak, 3)
  assert.equal(s.monthCount, 5)
  assert.equal(s.monthTotal, 60)
  assert.equal(s.month, "2026-12")
  assert.equal(s.periodKey, "2026-12-13")
  assert.equal(s.nextResetAt, "2026-12-14T00:00:00+08:00")
  assert.equal(s.history.length, 2)
  assert.equal(s.history[0].date, "2026-12-11")
  assert.equal(s.history[0].amount, 10)
  assert.equal(s.history[1].date, "2026-12-12")
})

test("month 参数：合法月份拼入 URL，非法忽略", async () => {
  let capturedUrl = ""
  const fetchImpl = async (url) => {
    capturedUrl = String(url)
    return json({ code: 0, data: {} })
  }
  await checkinStatus(fetchImpl, JWT, { month: "2026-11" })
  assert.ok(capturedUrl.includes("?month=2026-11"), `URL 应含 ?month=2026-11，实际 ${capturedUrl}`)

  capturedUrl = ""
  await checkinStatus(fetchImpl, JWT, { month: "bad value" })
  assert.ok(!capturedUrl.includes("month="), `非法 month 不应出现在 URL，实际 ${capturedUrl}`)
})

test("beijingDay: UTC+8 日期边界", () => {
  // UTC 2026-12-12T16:00:00Z = 北京 2026-12-13T00:00:00
  const ms = new Date("2026-12-12T16:00:00Z").getTime()
  assert.equal(beijingDay(ms), "2026-12-13")
  // UTC 2026-12-12T15:59:59Z = 北京 2026-12-12T23:59:59
  const ms2 = new Date("2026-12-12T15:59:59Z").getTime()
  assert.equal(beijingDay(ms2), "2026-12-12")
})

test("claimCheckin 成功 → credit 来自 data.amount，periodKey/until 正确", async () => {
  const out = await claimCheckin(router({
    [`POST ${CLAIM}`]: () => json({
      code: 0,
      data: {
        amount: 30,
        streak: 4,
        period_key: "2026-12-13",
        next_reset_at: "2026-12-14T00:00:00+08:00",
      },
    }),
  }), JWT)
  assert.equal(out.outcome, "claimed")
  assert.equal(out.credit, 30)
  assert.equal(out.streak, 4)
  assert.equal(out.periodKey, "2026-12-13")
  assert.equal(out.until, "2026-12-14T00:00:00+08:00")
})

test("checkinStatus 取消 → 原样抛 AbortError，不返回终态", async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  await assert.rejects(
    checkinStatus(async () => { throw new Error("never") }, JWT, { signal: ctrl.signal }),
    (error) => error.name === "AbortError" || ctrl.signal.aborted,
  )
})

test("checkinSummary 缺字段返回 null", () => {
  const s = checkinSummary({})
  assert.equal(s.enabled, null)
  assert.equal(s.checkedIn, null)
  assert.equal(s.amount, null)
  assert.equal(s.streak, null)
  assert.equal(s.history, null)
  assert.equal(s.periodKey, null)
})
