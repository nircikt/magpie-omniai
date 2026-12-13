// audit2-scheduler —— 0.3.1 独立审计（调度器 / checkin / index 自动签到装配）
// 只 import 真实产品源码；零真实账号、零联网、零真实 POST、零宿主写回。
// 覆盖焦点：超时对忽略 signal 传输、多 scope 并发写 state、同账号跨 scope 重复领取、
//           scope 重载泄漏、失败退避（ensure 软失败）、权威 until / 跨日。
//
// 约定：B1/B3 主代理已修，这里作回归锁（应 PASS）；B2/B4/B5 是本次确证缺陷（应 FAIL，
//       修复后转绿）。每条都直接驱动 ../src/scheduler.mjs 的真实导出，不重抄表达式。
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
  createCheckinRunner, startAutoCheckin, stopAutoCheckin,
  statePath, lockPath, readState, accountKeyOf,
} from "../src/scheduler.mjs"
import { beijingDay } from "../src/checkin.mjs"
import { resetSessionManager } from "../src/session-manager.mjs"

const JWT = `t.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url")}.s`
const AUTH = { key: "sk-a…ture", access: JWT, metadata: { uid: 42, email: "audit@example.com" } }
const RETRY = 30 * 60 * 1000
const validJwt = () => true
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const noFetch = async () => { throw new Error("审计不应直接 fetch") }

const dirs = []
function tmp() {
  const d = mkdtempSync(join(tmpdir(), "omniai-audit2-"))
  dirs.push(d)
  return d
}
after(() => {
  stopAutoCheckin()
  resetSessionManager()
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }) } catch { /* 已清 */ } }
})

// n 方屏障：第 n 个到达者放行所有等待者，确保两个 runner 在网络 await 处真正重叠。
function barrier(n) {
  let resolve
  const gate = new Promise((r) => { resolve = r })
  let count = 0
  return () => { if (++count >= n) resolve(); return gate }
}
// 外部看门狗：被审计代码若永挂，测试快速判红而不是拖死 node:test。
function watchdog(promise, ms, label) {
  return Promise.race([
    promise,
    sleep(ms).then(() => { throw new Error(`WATCHDOG: ${label} 未在 ${ms}ms 内 settle（永挂）`) }),
  ])
}

// ===== B1（回归锁，主代理已修）：忽略 signal 的挂起 status 必须在 timeoutMs 后 settle 为 failed 退避 =====
test("B1 回归：status 忽略 AbortSignal 永挂 → 超时 race 出 failed 退避，不永挂、不 POST", async () => {
  const nowMs = 1_000_000
  const directory = tmp()
  let claimCalls = 0
  const r = createCheckinRunner({
    directory, scope: "b1-hang", now: () => nowMs, timeoutMs: 40,
    fetchImpl: noFetch, getAuth: async () => AUTH, jwtStillValid: validJwt,
    // 关键：既不 resolve 也不 reject，且完全无视 signal（模拟宿主吞 AbortSignal 的传输）。
    status: () => new Promise(() => {}),
    claim: async () => { claimCalls++; return { outcome: "claimed", credit: 1 } },
  })
  const out = await watchdog(r.tick(), 2000, "B1 tick")
  assert.equal(out.outcome, "failed", "忽略 signal 的挂起必须被超时 race 成 failed")
  assert.equal(claimCalls, 0, "状态不明绝不 POST")
  const entry = readState(statePath(directory))["uid:42"]
  assert.equal(entry?.nextAttemptAt, nowMs + RETRY, "超时必须写失败退避")
  assert.ok(!existsSync(lockPath(directory, "b1-hang")), "settle 后调度锁必须释放")
})

// ===== B3（回归锁，主代理已修）：多 scope 并发 persist 不得丢更新 =====
test("B3 回归：两个 scope 并发写同一 state 文件，两个账号条目都必须保留", async () => {
  const directory = tmp()
  const nowMs = Date.parse("2026-12-12T18:00:00Z")
  const wait = barrier(2)
  const mk = (uid, scope) => createCheckinRunner({
    directory, scope, now: () => nowMs,
    fetchImpl: noFetch, jwtStillValid: validJwt,
    getAuth: async () => ({ key: `sk-a…${uid}`, access: JWT, metadata: { uid } }),
    status: async () => { await wait(); return { outcome: "pending", summary: { periodKey: beijingDay(nowMs) } } },
    claim: async () => ({ outcome: "claimed", credit: 1, periodKey: beijingDay(nowMs) }),
  })
  const a = mk(101, "scopeA")
  const b = mk(102, "scopeB")
  const [ra, rb] = await Promise.all([watchdog(a.tick(), 3000, "B3 A"), watchdog(b.tick(), 3000, "B3 B")])
  assert.equal(ra.outcome, "claimed")
  assert.equal(rb.outcome, "claimed")
  const state = readState(statePath(directory))
  assert.equal(state["uid:101"]?.lastClaimDay, beijingDay(nowMs), "scopeA 的条目不得被 scopeB 覆盖")
  assert.equal(state["uid:102"]?.lastClaimDay, beijingDay(nowMs), "scopeB 的条目不得被 scopeA 覆盖")
})

// ===== B2（确证缺陷，应 FAIL）：锁粒度=scope，但资源=账号+日 → 同账号跨 scope 重复 POST =====
test("B2 缺陷：同一账号两个 scope 并发巡检，领取 POST 只能发一次（账号+日互斥）", async () => {
  const directory = tmp()
  const nowMs = Date.parse("2026-12-12T18:00:00Z")
  // 账号锁修复后，第二个 runner 在 acquireLock 处即被拒（到不了 status），
  // 原 barrier(2) 会永等第二个到达者 → 死锁。改 barrier(1)：先手正常领取，
  // 后手要么 locked（锁持有期间）要么 not_due（锁释放后重读账本），都不得再 POST。
  const wait = barrier(1)
  let claimCalls = 0
  // 两个 runner 指向同一账号（uid:42），但 scope 不同（宿主槽 omniai 与 omniai#slot）。
  const mk = (scope) => createCheckinRunner({
    directory, scope, now: () => nowMs,
    fetchImpl: noFetch, getAuth: async () => AUTH, jwtStillValid: validJwt,
    status: async () => { await wait(); return { outcome: "pending", summary: { periodKey: beijingDay(nowMs) } } },
    claim: async () => { claimCalls++; return { outcome: "claimed", credit: 1, periodKey: beijingDay(nowMs) } },
  })
  const a = mk("omniai")
  const b = mk("omniai#slot")
  const [ra, rb] = await Promise.all([watchdog(a.tick(), 3000, "B2 A"), watchdog(b.tick(), 3000, "B2 B")])
  assert.equal(claimCalls, 1, `同账号同日只允许一次领取 POST，实际 ${claimCalls} 次（scope 锁未覆盖账号资源）`)
  const other = [ra, rb].find((r) => r?.outcome !== "claimed")
  assert.ok(other?.skipped === "locked" || other?.skipped === "not_due",
    `后手必须被账号锁或账本重读拦下，实际 ${JSON.stringify(other)}`)
})

// ===== B4（确证缺陷，应 FAIL）：scope 变更重载后旧 scope 循环未被停 → 双循环 =====
test("B4 缺陷：index 重载改用新 scope 后，旧 scope 循环必须停（不得继续 tick）", async () => {
  const directory = tmp()
  let oldTicks = 0
  const base = {
    directory, jwtStillValid: validJwt, fetchImpl: noFetch,
    status: async () => ({ outcome: "done", summary: { periodKey: "2026-12-13" } }),
    claim: async () => { throw new Error("done 不应到 claim") },
  }
  // 旧实例：短间隔持续 tick，getAuth 计数作为存活证据。
  const h1 = startAutoCheckin({
    ...base, scope: "old-scope", intervalMs: 30, kickoffMs: 5,
    getAuth: async () => { oldTicks++; return AUTH },
  })
  await sleep(80)
  assert.ok(oldTicks >= 1, "旧实例应已在跑")
  // 模拟 index 重载：checkinScope 变为 new-scope，onBeforeStart 只停新 scope（现装配如此）。
  const h2 = startAutoCheckin({
    ...base, scope: "new-scope", intervalMs: 60_000, kickoffMs: 60_000,
    getAuth: async () => AUTH,
    onBeforeStart: () => stopAutoCheckin("new-scope"),
  })
  try {
    const baseline = oldTicks
    await sleep(120)
    const map = globalThis.__magpieOmniaiCheckinLoops
    assert.equal(map.has("old-scope"), false, "重载后旧 scope 循环必须从单例表移除")
    assert.equal(oldTicks, baseline, `旧 scope 循环仍在 tick（${baseline}→${oldTicks}），scope 变更泄漏旧实例`)
  } finally {
    h1.stop()
    h2.stop()
  }
})

// ===== B5（确证缺陷，应 FAIL）：ensure 软失败（resolve 但票仍不可用）不写退避 → 轮换 refresh 被反复消费 =====
test("B5 缺陷：session.ensure 续期后仍无可用 JWT，必须写失败退避而非裸跳过", async () => {
  const directory = tmp()
  let nowMs = 1_000_000
  let ensureCalls = 0
  let statusCalls = 0
  const expired = { key: "sk-a…soft", access: "expired-access", refresh: "refresh-r1", expires: 1, metadata: { uid: 90 } }
  const r = createCheckinRunner({
    directory, scope: "b5-soft", now: () => nowMs,
    fetchImpl: noFetch, getAuth: async () => expired, jwtStillValid: () => false,
    // ensure 不抛错，但返回的 access 仍不可用（站点回了一张已过期票 / 时钟漂移）。
    session: { ensure: async (auth) => { ensureCalls++; return { ...auth, access: "still-expired", refresh: "refresh-r2", expires: 1 } } },
    status: async () => { statusCalls++; return { outcome: "pending" } },
    claim: async () => { throw new Error("不应到 claim") },
  })
  const first = await watchdog(r.tick(), 2000, "B5 first")
  assert.equal(ensureCalls, 1)
  assert.equal(statusCalls, 0, "无可用票绝不发 status")
  const entry = readState(statePath(directory))["uid:90"]
  assert.equal(entry?.nextAttemptAt, nowMs + RETRY, `续期软失败必须写退避（实际 entry=${JSON.stringify(entry ?? null)}）`)
  // 退避期内（1 分钟后，远小于 30 分钟）再 tick：不得再次消费轮换 refresh。
  nowMs += 60_000
  await watchdog(r.tick(), 2000, "B5 second")
  assert.equal(ensureCalls, 1, `退避期内重复消费 refresh（ensure 调用 ${ensureCalls} 次）`)
})

// ===== 权威 until / 跨日：done 与 claimed 必须以站点 next_reset_at 为准，缺省才退本地午夜 =====
test("权威 until：claimed 用站点 next_reset_at 覆盖本地午夜；跨日 fallback 用 tick 起点北京日", async () => {
  const nowMs = Date.parse("2026-12-12T18:00:00Z") // 北京 12-13 02:00
  const reset = "2026-12-13T18:00:00Z"             // 北京 12-14 02:00 ≠ 本地午夜
  const directory = tmp()
  const r = createCheckinRunner({
    directory, scope: "until", now: () => nowMs,
    fetchImpl: noFetch, getAuth: async () => AUTH, jwtStillValid: validJwt,
    status: async () => ({ outcome: "pending", summary: { periodKey: "2026-12-13", nextResetAt: reset } }),
    claim: async () => ({ outcome: "claimed", credit: 2, until: reset, periodKey: "2026-12-13" }),
  })
  const out = await watchdog(r.tick(), 2000, "until")
  assert.equal(out.outcome, "claimed")
  const entry = readState(statePath(directory))["uid:42"]
  assert.equal(entry.lastClaimDay, "2026-12-13")
  assert.equal(entry.nextAttemptAt, Date.parse(reset), "权威 next_reset_at 必须优先于本地午夜")
})