// 每日签到 —— stub fetch，零联网，真实源码 import
import test from "node:test"
import assert from "node:assert/strict"
import { checkinStatus, claimCheckin, ineligibleResult, jwtStillValid, CHECKIN_EXPORTS } from "../src/checkin.mjs"
import { OmniAIPlugin } from "../index.mjs"

const STATUS = "https://sub.omniai.cc/api/checkin/status"
const CLAIM = "https://sub.omniai.cc/api/checkin"
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const exp = (n) => `t.${Buffer.from(JSON.stringify({ exp: n })).toString("base64url")}.s`
const JWT = exp(4102444800)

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

test("checkinStatus checked_in / can_checkin=false → done", async () => {
  const a = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ code: 0, checked_in: true, streak: 3 }) }), JWT)
  assert.equal(a.outcome, "done")
  assert.equal(a.streak, 3)
  const b = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ code: 0, can_checkin: false }) }), JWT)
  assert.equal(b.outcome, "done")
})

test("claimCheckin 成功 → claimed，amount 用 numOrNull，streak/until 透传", async () => {
  let seen = null
  const out = await claimCheckin(router({
    [`POST ${CLAIM}`]: (_url, init) => {
      seen = init
      return json({ code: 0, message: "签到成功", data: { amount: "0.5", streak: 2, next_checkin_at: "2026-12-14T00:00:00Z" } })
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

test("checkinStatus 未签且无权限拒绝 → pending（不是 ineligible，否则宿主直接放弃领取）", async () => {
  const fresh = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ code: 0, data: { checked_in_today: false, streak: 2 } }) }), JWT)
  assert.equal(fresh.outcome, "pending")
  assert.match(fresh.message, /还没签到/)
  const bare = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ code: 0, data: {} }) }), JWT)
  assert.equal(bare.outcome, "pending")
})

test("auth.checkin 集成：状态 pending 时必须真的去领取（今天第一次签到）", async () => {
  const hits = []
  const fetchImpl = async (url) => {
    const u = String(url)
    hits.push(u)
    if (u.endsWith("/api/checkin/status")) return json({ code: 0, data: { checked_in_today: false } })
    return json({ code: 0, data: { amount: 0.3 } })
  }
  const plugin = await OmniAIPlugin({ getAuth: async () => ({ type: "api", key: "sk-x", access: JWT, expires: Date.now() + 600_000 }) }, { fetch: fetchImpl })
  const out = await plugin.auth.checkin(async () => ({ type: "api", key: "sk-x", access: JWT, expires: Date.now() + 600_000 }), {}, {})
  assert.equal(out.outcome, "claimed", `必须领到奖励，实际 ${JSON.stringify(out)}`)
  assert.ok(hits.some((h) => h.endsWith("/api/checkin")), "必须打过领取端点")
})

test("claimCheckin amount 为 null → failed，不谎称成功", async () => {
  const out = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ code: 0, data: { amount: null } }) }), JWT)
  assert.equal(out.outcome, "failed")
  assert.match(out.message, /未给出有效/)
})

test("claimCheckin 409 / 已签 → done，不说没有可领项", async () => {
  const a = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ code: 409, message: "already" }, 409) }), JWT)
  assert.equal(a.outcome, "done")
  const b = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ code: 40012, message: "今日已签到" }) }), JWT)
  assert.equal(b.outcome, "done")
})

test("claimCheckin 401 → failed，绝不标 expired，也不说没有可领项", async () => {
  const out = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ code: 401, message: "unauthorized" }, 401) }), JWT)
  assert.equal(out.outcome, "failed")
  assert.equal(out.signIn, undefined)
  assert.match(out.message, /重新用站点账号登录/)
})

test("claimCheckin 站点关闭 → inactive；403 → ineligible", async () => {
  const a = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ code: 4002, message: "checkin disabled" }) }), JWT)
  assert.equal(a.outcome, "inactive")
  const b = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ code: 403 }, 403) }), JWT)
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
