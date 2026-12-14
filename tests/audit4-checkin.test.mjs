// audit4-checkin —— 自动签到 / 调度审计回归
// 只 import 真实产品源码；零真实账号、零联网、零真实 POST、零宿主写回。
// R1/R2/R3 = 已确证并修复的缺陷；R4/R5 = 同日重复调用与 host 契约字段保真回归。
// 绿锁（G1..G8）= 已排除面的行为锁。
// 约定：hermetic mkdtempSync + after 清理；每条独立账号 uid 防退避串扰；看门狗兜底防永挂。
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import {
  createCheckinRunner, startAutoCheckin, stopAutoCheckin,
  statePath, lockPath, readState, writeState, accountKeyOf, lockKeyOf,
  acquireLock, releaseLock, nextBeijingMidnight,
} from "../src/scheduler.mjs"
import { beijingDay, checkinStatus, claimCheckin } from "../src/checkin.mjs"
import { resetSessionManager } from "../src/session-manager.mjs"
import { OmniAIPlugin } from "../index.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const json = (data, status = 200) => new Response(JSON.stringify({ code: 0, data }), { status, headers: { "content-type": "application/json" } })
const validJwt = () => true
const noFetch = async () => { throw new Error("审计不应直接 fetch") }
const DAY = "2026-12-13"
const RESET = "2026-12-14T00:00:00+08:00"
const NOW = Date.parse("2026-12-13T02:00:00+08:00")
const RETRY = 30 * 60 * 1000

const dirs = []
function tmp() { const d = mkdtempSync(join(tmpdir(), "omniai-audit4-")); dirs.push(d); return d }
after(() => {
  stopAutoCheckin()
  resetSessionManager()
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }) } catch { /* 已清 */ } }
})
function watchdog(p, ms, label) {
  return Promise.race([p, sleep(ms).then(() => { throw new Error(`WATCHDOG: ${label} 未在 ${ms}ms 内 settle`) })])
}
// G6 的取消只让调用方脱离等待，共享核心仍会稍后落盘；等它写完再让 after 清理，避免残留目录。
async function waitForState(directory, ms = 2000) {
  const deadline = Date.now() + ms
  for (;;) {
    const state = readState(statePath(directory))
    if (Object.keys(state).length) return state
    if (Date.now() >= deadline) throw new Error("G6 共享核心未在预算内落盘")
    await sleep(10)
  }
}
// 站点 mock：status 在首次 claim POST 之前恒 pending；claim 延迟使两通道真正重叠。
function siteMock({ delay = 60 } = {}) {
  const state = { claimed: false, posts: 0, gets: 0 }
  const fetchImpl = async (url, init) => {
    if (init?.method === "POST") { state.posts++; await sleep(delay); state.claimed = true; return json({ amount: 10, streak: 7, period_key: DAY, next_reset_at: RESET, message: "fixture claimed" }) }
    state.gets++; return json({ enabled: true, checked_in: state.claimed, can_checkin: !state.claimed, streak: 7, period_key: DAY, next_reset_at: RESET })
  }
  return { state, fetchImpl }
}
const authOf = (uid, extra = {}) => ({ key: `sk-audit-${uid}`, access: "audit-session", metadata: { uid, email: `u${uid}@example.com` }, ...extra })

// ===== R1（已修复回归）：host 原生 checkin 与内部 scheduler 并发，领取 POST 必须恰一次 =====
test("R1 回归：host 原生 checkin hook 与内部 scheduler 同账号同日并发，领取 POST 只能发一次", async () => {
  const directory = tmp()
  const { state, fetchImpl } = siteMock({ delay: 60 })
  const auth = authOf(4001)
  const plugin = await OmniAIPlugin({ getAuth: () => auth, account: "a4-r1" }, { fetch: fetchImpl, checkinDirectory: directory })
  const runner = createCheckinRunner({ directory, scope: "a4-r1", now: () => NOW, fetchImpl, getAuth: async () => auth, jwtStillValid: validJwt, status: checkinStatus, claim: claimCheckin })
  const [host, sch] = await Promise.all([
    watchdog(plugin.auth.checkin(() => auth, {}, {}), 5000, "R1 host"),
    watchdog(runner.tick(), 5000, "R1 sch"),
  ])
  assert.equal(state.posts, 1, `双通道并发领取 POST 应恰一次，实际 ${state.posts} 次（host hook 未走账号锁/共享账本）`)
  assert.ok(["claimed", "done"].includes(host?.outcome) && ["claimed", "done"].includes(sch?.outcome ?? ""), "两通道都应得到已领结论")
})

// ===== R2（已修复回归）：host hook 必须尊重共享 state 的退避窗口 =====
test("R2 回归：共享 state 已写失败退避（nextAttemptAt 在未来），host 原生 checkin 不得再发 status/claim", async () => {
  const directory = tmp()
  const { state, fetchImpl } = siteMock({ delay: 1 })
  const auth = authOf(4002)
  writeState(statePath(directory), { [accountKeyOf(auth)]: { lastOutcome: "failed", lastAttemptAt: Date.now(), nextAttemptAt: Date.now() + RETRY } })
  const plugin = await OmniAIPlugin({ getAuth: () => auth, account: "a4-r2" }, { fetch: fetchImpl, checkinDirectory: directory })
  const host = await watchdog(plugin.auth.checkin(() => auth, {}, {}), 5000, "R2 host")
  assert.equal(state.gets, 0, `退避窗口内 host hook 仍发 status GET ${state.gets} 次（未读共享 state）`)
  assert.equal(state.posts, 0, `退避窗口内 host hook 仍发 claim POST ${state.posts} 次`)
  assert.ok(host?.skipped === "not_due" || host?.outcome === "failed", `应被退避拦下，实际 ${JSON.stringify(host)}`)
})

// ===== R3（已修复回归）：同账号异记录形状（uid 有/无）并发，账号锁不得分裂 =====
test("R3 回归：同一 Key 账号，一条记录带 uid 一条不带，并发巡检领取 POST 只能发一次", async () => {
  const directory = tmp()
  const { state, fetchImpl } = siteMock({ delay: 60 })
  const withUid = { key: "sk-a…plit", access: "sess", metadata: { uid: 4003 } }
  const noUid = { key: "sk-a…plit", access: "sess" } // 同 Key 同账号，缺 uid
  assert.notEqual(accountKeyOf(withUid), accountKeyOf(noUid), "前置：两种形状确实产生不同账号键（缺陷根源）")
  const mk = (auth, scope) => createCheckinRunner({ directory, scope, now: () => NOW, fetchImpl, getAuth: async () => auth, jwtStillValid: validJwt, status: checkinStatus, claim: claimCheckin })
  const [a, b] = await Promise.all([watchdog(mk(withUid, "a4-r3A").tick(), 5000, "R3 A"), watchdog(mk(noUid, "a4-r3B").tick(), 5000, "R3 B")])
  assert.equal(state.posts, 1, `同账号异形状并发领取 POST 应恰一次，实际 ${state.posts} 次（账号键随记录形状分裂）`)
  const persisted = readState(statePath(directory))
  assert.equal(persisted[accountKeyOf(withUid)]?.lastClaimDay, DAY)
  assert.equal(persisted[lockKeyOf(withUid)]?.lastClaimDay, DAY, "稳定凭据镜像必须落盘，串行后不能再领取")
})

// ===== R4（已修复回归）：同日顺序调用第二次必须给出 done 结论，不再发 status/POST =====
test("R4 回归：同日顺序 tick 第二次 skipped=not_due 且 outcome=done，不再请求站点", async () => {
  const directory = tmp()
  const { state, fetchImpl } = siteMock({ delay: 1 })
  const auth = authOf(4004)
  const r = createCheckinRunner({ directory, scope: "a4-r4", now: () => NOW, fetchImpl, getAuth: async () => auth, jwtStillValid: validJwt, status: checkinStatus, claim: claimCheckin })
  assert.equal((await watchdog(r.tick(), 4000, "R4 first")).outcome, "claimed")
  const second = await watchdog(r.tick(), 4000, "R4 second")
  assert.equal(second.skipped, "not_due")
  assert.equal(second.outcome, "done", "同日已领必须给宿主 done，而非缺失结论的裸 skipped")
  assert.deepEqual(state, { claimed: true, posts: 1, gets: 1 })
})

// ===== R5（已修复回归）：首次 claimed/done 保留上游 streak/next_reset_at/message/summary =====
test("R5 回归：claimed 与 status done 都透传 streak/until/message/summary 且不混进凭据字段", async () => {
  const directory = tmp()
  const { fetchImpl } = siteMock({ delay: 1 })
  const auth = authOf(4005)
  const mk = (scope) => createCheckinRunner({ directory, scope, now: () => NOW, fetchImpl, getAuth: async () => auth, jwtStillValid: validJwt, status: checkinStatus, claim: claimCheckin })
  const claimed = await watchdog(mk("a4-r5a").tick(), 4000, "R5 claimed")
  assert.equal(claimed.outcome, "claimed")
  assert.equal(claimed.streak, 7)
  assert.equal(claimed.until, RESET)
  assert.equal(claimed.message, "fixture claimed")
  assert.equal(claimed.periodKey, DAY)
  assert.equal(claimed.summary, undefined)
  const doner = createCheckinRunner({ directory: tmp(), scope: "a4-r5b", now: () => NOW, fetchImpl: noFetch, getAuth: async () => auth, jwtStillValid: validJwt,
    status: async () => ({ outcome: "done", streak: 7, until: RESET, message: "already claimed", summary: { periodKey: DAY, nextResetAt: RESET, streak: 7 }, access: "must-not-copy" }), claim: async () => { throw new Error("done 不应 claim") } })
  const done = await watchdog(doner.tick(), 4000, "R5 done")
  assert.equal(done.streak, 7)
  assert.equal(done.until, RESET)
  assert.equal(done.message, "already claimed")
  assert.deepEqual(done.summary, { periodKey: DAY, nextResetAt: RESET, streak: 7 })
  assert.equal(done.access, undefined)
})

// ===== G1（绿锁）：昨天 done，今天 00:00:01 必须可领 =====
test("G1 跨日：state 昨天 done，今天 00:00:01（+08）tick 必须可领", async () => {
  const directory = tmp()
  const todayNow = Date.parse("2026-12-13T00:00:01+08:00")
  let posts = 0
  const fetchImpl = async (url, init) => { if (init?.method === "POST") { posts++; return json({ amount: 10, period_key: "2026-12-13", next_reset_at: RESET }) } return json({ enabled: true, checked_in: false, can_checkin: true, period_key: "2026-12-13" }) }
  const auth = authOf(4101)
  writeState(statePath(directory), { [accountKeyOf(auth)]: { lastClaimDay: "2026-12-12", lastOutcome: "done", nextAttemptAt: Date.parse("2026-12-13T00:00:00+08:00") } })
  const r = createCheckinRunner({ directory, scope: "a4-g1", now: () => todayNow, fetchImpl, getAuth: async () => auth, jwtStillValid: validJwt, status: checkinStatus, claim: claimCheckin })
  const out = await watchdog(r.tick(), 4000, "G1")
  assert.equal(out?.outcome, "claimed")
  assert.equal(posts, 1)
  assert.equal(readState(statePath(directory))[accountKeyOf(auth)]?.lastClaimDay, "2026-12-13")
})

// ===== G2（绿锁）：beijingDay / nextBeijingMidnight 固定 +08，不随本机时区漂移 =====
test("G2 时区免疫：UTC / Asia/Singapore / America/New_York 三进程计算北京日与次日午夜一致", async () => {
  const repo = new URL("../src/", import.meta.url).href
  const code = `import {beijingDay} from ${JSON.stringify(repo + "checkin.mjs")};import {nextBeijingMidnight} from ${JSON.stringify(repo + "scheduler.mjs")};const t=Date.parse("2026-12-13T16:30:00Z");console.log(JSON.stringify({day:beijingDay(t),mid:new Date(nextBeijingMidnight(t)).toISOString()}))`
  const results = []
  for (const tz of ["UTC", "Asia/Singapore", "America/New_York"]) {
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, TZ: tz }, encoding: "utf8", timeout: 10000 })
    results.push(JSON.parse(out.trim()))
  }
  for (const r of results) { assert.equal(r.day, "2026-12-14"); assert.equal(r.mid, "2026-12-14T16:00:00.000Z") }
})

// ===== G3（绿锁）：state-rmw 锁被活 pid 持有 → persist 如实 degraded，绝不裸写覆盖 =====
test("G3 锁边界：state-rmw 锁被占用时 persist 返回 degraded，不裸写、不抹掉他人条目", async () => {
  const directory = tmp()
  const held = acquireLock(directory, "state-rmw", { staleMs: 5000 })
  assert.ok(held.ok)
  const auth = authOf(4102)
  writeState(statePath(directory), { "uid:9999": { lastClaimDay: "2026-12-12" } })
  const r = createCheckinRunner({ directory, scope: "a4-g3", now: () => NOW, fetchImpl: noFetch, getAuth: async () => auth, jwtStillValid: validJwt, status: async () => ({ outcome: "pending", summary: { periodKey: DAY } }), claim: async () => ({ outcome: "claimed", credit: 1, periodKey: DAY }) })
  const out = await watchdog(r.tick(), 4000, "G3")
  const state = readState(statePath(directory))
  assert.equal(out?.persisted, false, "拿不到 state-rmw 锁必须如实 persisted=false")
  assert.equal(out?.degraded, true)
  assert.equal(state[accountKeyOf(auth)], undefined, "不得裸写自己的条目")
  assert.ok(state["uid:9999"], "他人条目必须保留")
  releaseLock(held)
})

// ===== G4（绿锁）：活 pid 永不抢；死 pid + 陈旧可原子搬走 =====
test("G4 锁活性：活 pid 持锁即使超陈旧阈值也不抢；死 pid 陈旧锁可搬走", async () => {
  const directory = tmp()
  const live = acquireLock(directory, "a4-live", { staleMs: 1 })
  await sleep(5)
  const stealLive = acquireLock(directory, "a4-live", { staleMs: 1 })
  assert.ok(live.ok)
  assert.equal(stealLive.ok, false, "活 pid 永不抢")
  assert.equal(stealLive.reason, "held")
  releaseLock(live)
  const dir = lockPath(directory, "a4-dead")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: 999999, at: Date.now() - 60000, token: "dead" }))
  const stealDead = acquireLock(directory, "a4-dead", { staleMs: 5000 })
  assert.ok(stealDead.ok, "死 pid + 陈旧应可搬走")
  releaseLock(stealDead)
})

// ===== G5（绿锁）：callWithTimeout 永挂兜底 + 迟到拒绝不产生未处理拒绝 =====
test("G5 超时：忽略 signal 的永挂 status 被 race 成 failed；迟到拒绝无 unhandledRejection", async () => {
  const directory = tmp()
  let unhandled = null
  const onU = (r) => { unhandled = String(r?.message ?? r) }
  process.on("unhandledRejection", onU)
  let lateReject
  const auth = authOf(4103)
  const r = createCheckinRunner({ directory, scope: "a4-g5", now: () => NOW, timeoutMs: 40, fetchImpl: noFetch, getAuth: async () => auth, jwtStillValid: validJwt, status: () => new Promise((_, rej) => { lateReject = rej }), claim: async () => ({ outcome: "claimed", credit: 1 }) })
  const out = await watchdog(r.tick(), 2000, "G5")
  lateReject(new Error("late boom"))
  await sleep(30)
  process.removeListener("unhandledRejection", onU)
  assert.equal(out?.outcome, "failed")
  assert.equal(unhandled, null, "迟到拒绝不得成为未处理拒绝")
})

// ===== G6（绿锁）：取消 mid-claim → AbortError 上抛，绝不 done/claimed（host + tool）=====
test("G6 取消：claim 中途 abort，host hook 与 tool 都上抛 AbortError，不报 done/claimed", async () => {
  const mkFetch = (ctrl, counter) => async (url, init) => {
    if (init?.method === "POST") {
      counter.posts++
      await new Promise((res, rej) => { const t = setTimeout(res, 300); init.signal?.addEventListener("abort", () => { clearTimeout(t); rej(Object.assign(new Error("aborted"), { name: "AbortError" })) }, { once: true }) })
      return json({ amount: 10, period_key: DAY })
    }
    return json({ enabled: true, checked_in: false, can_checkin: true, period_key: DAY })
  }
  const auth = authOf(4104)
  const hostDir = tmp()
  const ctrl = new AbortController()
  const c1 = { posts: 0 }
  const p1 = await OmniAIPlugin({ getAuth: () => auth, account: "a4-g6h" }, { fetch: mkFetch(ctrl, c1), checkinDirectory: hostDir })
  setTimeout(() => ctrl.abort(), 50)
  await assert.rejects(watchdog(p1.auth.checkin(() => auth, {}, { signal: ctrl.signal }), 3000, "G6 host"), (e) => e?.name === "AbortError")
  assert.ok(Object.keys(await waitForState(hostDir)).length, "host 脱离后共享核心仍须落盘")
  const toolDir = tmp()
  const ctrl2 = new AbortController()
  const c2 = { posts: 0 }
  const p2 = await OmniAIPlugin({ getAuth: () => auth, account: "a4-g6t" }, { fetch: mkFetch(ctrl2, c2), checkinDirectory: toolDir })
  setTimeout(() => ctrl2.abort(), 50)
  await assert.rejects(watchdog(p2._internal.tools.omniai_checkin.execute({}, { abort: ctrl2.signal, directory: toolDir }), 3000, "G6 tool"), (e) => e?.name === "AbortError")
  assert.ok(Object.keys(await waitForState(toolDir)).length, "tool 脱离后共享核心仍须落盘，防 after 清理后异步重建 tmp")
})

// ===== G7（绿锁）：scheduler 退避窗口内再 tick 不重发 status / 不重消费 ensure =====
test("G7 退避：failed 后 nextAttemptAt 生效，退避窗口内再 tick 跳过 status 与 ensure", async () => {
  const directory = tmp()
  let gets = 0, ensures = 0
  const auth = { key: "sk-a…05", access: "sess", refresh: "r", metadata: { uid: 4105 } }
  const r = createCheckinRunner({ directory, scope: "a4-g7", now: () => NOW, fetchImpl: noFetch, jwtStillValid: validJwt, getAuth: async () => auth, session: { ensure: async (a) => { ensures++; return a } }, status: async () => { gets++; return { outcome: "failed", message: "site down" } }, claim: async () => ({ outcome: "claimed" }) })
  const first = await watchdog(r.tick(), 2000, "G7 first")
  const second = await watchdog(r.tick(), 2000, "G7 second")
  assert.equal(first?.outcome, "failed")
  assert.equal(second?.skipped, "not_due")
  assert.equal(gets, 1)
  assert.equal(ensures, 1)
  assert.equal(readState(statePath(directory))[accountKeyOf(auth)]?.nextAttemptAt, NOW + RETRY)
})

// ===== G8（绿锁）：scope 重载停前任循环；stop 清空单例表 =====
test("G8 常驻循环：scope 重载停前任（同目录），stop 后单例表清空", async () => {
  const directory = tmp()
  let oldTicks = 0
  const auth = authOf(4106)
  const base = { directory, jwtStillValid: validJwt, fetchImpl: noFetch, status: async () => ({ outcome: "done", summary: { periodKey: DAY } }), claim: async () => { throw new Error("done 不应 claim") } }
  const h1 = startAutoCheckin({ ...base, scope: "a4-old", intervalMs: 20, kickoffMs: 5, getAuth: async () => { oldTicks++; return auth } })
  await sleep(60)
  const h2 = startAutoCheckin({ ...base, scope: "a4-new", intervalMs: 60000, kickoffMs: 60000, getAuth: async () => auth, onBeforeStart: () => stopAutoCheckin("a4-new") })
  const baseline = oldTicks
  await sleep(80)
  const map = globalThis.__magpieOmniaiCheckinLoops
  assert.equal(oldTicks, baseline, "前任循环必须停")
  assert.equal(map.has("a4-old"), false)
  h2.stop()
  stopAutoCheckin()
  assert.equal(map.size, 0)
})
