// 0.4.2 回归：出口地区封锁（403 region_unavailable）必须归 transient failed，绝不误判 ineligible
// 落盘 ineligibleDay 把当天永久锁死（陷阱 #563）；面板失败原因回退读 result.result.message（#563 补记）。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkinStatus, claimCheckin, beijingDay } from "../src/checkin.mjs"
import { createCheckinRunner, readState } from "../src/scheduler.mjs"
import { startCheckinPanel } from "../src/panel.mjs"

const STATUS = "https://sub.omniai.cc/api/checkin/status"
const CLAIM = "https://sub.omniai.cc/api/checkin"
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const JWT = `t.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url")}.s`
const REGION = { error: { code: "region_unavailable", message: "Our services are currently unavailable in your region." } }
const dirs = []
const tmp = (p) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d }
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const router = (routes) => async (url, init = {}) => {
  const key = `${init.method ?? "GET"} ${url}`
  if (!routes[key]) throw new Error(`unexpected ${key}`)
  return routes[key](url, init)
}

test("checkinStatus 403 region_unavailable（error.code）→ failed，不是 ineligible", async () => {
  const out = await checkinStatus(router({ [`GET ${STATUS}`]: () => json(REGION, 403) }), JWT)
  assert.equal(out.outcome, "failed")
  assert.match(out.message, /region_unavailable|直连/)
})

test("checkinStatus 403 地区封锁仅凭 message（无 code）→ failed", async () => {
  const out = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ message: "Our services are currently unavailable in your region." }, 403) }), JWT)
  assert.equal(out.outcome, "failed")
})

test("claimCheckin 403 region_unavailable → failed，不是 ineligible", async () => {
  const out = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json(REGION, 403) }), JWT)
  assert.equal(out.outcome, "failed")
  assert.match(out.message, /region_unavailable|直连/)
})

test("真 403（非地区）仍 ineligible；暂停仍 inactive（不被地区分支误吞）", async () => {
  const forbid = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ message: "forbidden" }, 403) }), JWT)
  assert.equal(forbid.outcome, "ineligible")
  const claimForbid = await claimCheckin(router({ [`POST ${CLAIM}`]: () => json({ message: "forbidden" }, 403) }), JWT)
  assert.equal(claimForbid.outcome, "ineligible")
  const paused = await checkinStatus(router({ [`GET ${STATUS}`]: () => json({ message: "签到已暂停" }, 403) }), JWT)
  assert.equal(paused.outcome, "inactive")
})

// 端到端：真实 checkinStatus + 地区 403 fetch 接入调度器 → 不写 ineligibleDay、短退避可自愈。
function regionRunner(statusOutcomeFetch, scope) {
  const directory = tmp("omniai-region-")
  return createCheckinRunner({
    directory, scope,
    fetchImpl: statusOutcomeFetch,
    getAuth: async () => ({ key: "sk-region", access: JWT, metadata: { uid: 42 } }),
    jwtStillValid: () => true,
    status: (fetch, jwt, opts) => checkinStatus(fetch, jwt, opts),
    claim: (fetch, jwt, opts) => claimCheckin(fetch, jwt, opts),
  })
}

test("调度器：地区 403 → failed 退避，绝不写 ineligibleDay（当天不被锁死）", async () => {
  const r = regionRunner(router({ [`GET ${STATUS}`]: () => json(REGION, 403) }), "region-no-lock")
  const out = await r.tick()
  assert.equal(out.outcome, "failed")
  const entry = readState(r.statePath)["uid:42"]
  assert.equal(entry.ineligibleDay, undefined, "地区封锁不得写 ineligibleDay")
  assert.ok(Number(entry.nextAttemptAt) > Date.now(), "短退避")
  assert.ok(Number(entry.nextAttemptAt) < Date.now() + 3600_000, "退避须是短重试而非锁到明天")
})

test("调度器对照：真 ineligible 仍写 ineligibleDay（保留既有防重语义）", async () => {
  const r = regionRunner(router({ [`GET ${STATUS}`]: () => json({ message: "forbidden" }, 403) }), "real-ineligible")
  const out = await r.tick()
  assert.equal(out.outcome, "ineligible")
  assert.equal(readState(r.statePath)["uid:42"].ineligibleDay, beijingDay())
})

test("面板 publicWrite：顶层无 message 时回退 result.result.message（失败有可读原因）", async () => {
  const dir = tmp("omniai-panel-msg-")
  const tools = {
    omniai_checkin_status: { execute: async () => ({ ok: true, status: { outcome: "pending", summary: { enabled: true, checkedIn: false, canCheckin: true } } }) },
    omniai_checkin: { execute: async () => ({ ok: false, result: { outcome: "failed", skipped: "not_due", message: "签到未执行，请稍后查看签到状态" } }) },
    omniai_redeem: { execute: async () => ({ ok: true }) },
    omniai_redeem_history: { execute: async () => ({ ok: true, history: [] }) },
  }
  const panel = await startCheckinPanel({ port: 0, tools, storeDir: dir, listAccounts: async () => [{ id: "omniai#mmi9kd", label: "账号 mmi9kd" }] })
  try {
    const token = JSON.parse(readFileSync(join(dir, "omniai-panel-token.json"), "utf8")).token
    const accounts = await (await fetch(`http://127.0.0.1:${panel.port}/api/accounts`, { headers: { "x-omniai-ui-token": token } })).json()
    const id = accounts.accounts[0].id
    const res = await fetch(`http://127.0.0.1:${panel.port}/api/checkin`, {
      method: "POST", headers: { "x-omniai-ui-token": token, "content-type": "application/json" },
      body: JSON.stringify({ account: id }),
    })
    const body = await res.json()
    assert.equal(body.success, false)
    assert.equal(body.message, "签到未执行，请稍后查看签到状态", "必须回退读到嵌套 result.message")
  } finally { await panel.close() }
})