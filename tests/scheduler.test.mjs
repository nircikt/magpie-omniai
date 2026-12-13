// 每日自动签到调度器 —— 全部依赖注入，零真实账号、零联网、零真实长定时器
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import {
  workDir, statePath, ledgerPath, readState, writeState, accountKeyOf,
  nextBeijingMidnight, isDue, lockPath, acquireLock, releaseLock,
  createCheckinRunner, startAutoCheckin, stopAutoCheckin, SCHEDULER_EXPORTS,
} from "../src/scheduler.mjs"
import * as scheduler from "../src/scheduler.mjs"
import { beijingDay } from "../src/checkin.mjs"
import { createSessionManager, resetSessionManager } from "../src/session-manager.mjs"
import { OmniAIPlugin } from "../index.mjs"

const JWT = `t.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url")}.s`
const AUTH = { key: "sk-secret-123456", access: JWT, metadata: { uid: 42, email: "user@example.com" } }
const RETRY = 30 * 60 * 1000

const dirs = []
function tmp() {
  const d = mkdtempSync(join(tmpdir(), "omniai-sched-"))
  dirs.push(d)
  return d
}
// node:test 顶层 after 钩子：停全部循环 + 清临时目录
import { after } from "node:test"
after(() => {
  stopAutoCheckin()
  resetSessionManager()
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }) } catch { /* 已清 */ } }
})

test('standalone in-flight deadline settles before a child process exits', () => {
  const directory = tmp()
  const moduleUrl = new URL('../src/scheduler.mjs', import.meta.url).href
  const code = `import {createCheckinRunner} from ${JSON.stringify(moduleUrl)};
    const r=createCheckinRunner({directory:${JSON.stringify(directory)},getAuth:()=>({key:'fixture-deadline',access:'fixture-access'}),jwtStillValid:()=>true,timeoutMs:20,
      status:(_f,_j,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(new Error('timeout'),{name:'AbortError'})))),claim:()=>{throw Error('unexpected')}});
    const out=await r.tick();if(out.outcome!=='failed')process.exitCode=2;else console.log('settled');`
  const result = spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:3000})
  assert.equal(result.status,0,result.stderr)
  assert.match(result.stdout,/settled/)
})

const validJwt = () => true
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 记录调用的 status/claim stub
function spies({ statusOutcome = "pending", claimOutcome = "claimed", summary = {}, until, claimImpl } = {}) {
  const calls = { status: 0, claim: 0, signals: [] }
  return {
    calls,
    status: async (_fetch, _jwt, { signal } = {}) => {
      calls.status++
      calls.signals.push(signal)
      return { outcome: statusOutcome, summary, ...(until ? { until } : {}) }
    },
    claim: async (_fetch, _jwt, { signal } = {}) => {
      calls.claim++
      calls.signals.push(signal)
      if (claimImpl) return claimImpl(signal)
      return { outcome: claimOutcome, credit: 0.5, streak: 2, ...(until ? { until } : {}) }
    },
  }
}

function runner(opts = {}) {
  const directory = opts.directory ?? tmp()
  const s = spies(opts)
  const r = createCheckinRunner({
    fetchImpl: async () => { throw new Error("不应直接 fetch") },
    getAuth: async () => AUTH,
    status: s.status,
    claim: s.claim,
    jwtStillValid: validJwt,
    directory,
    scope: "test",
    ...opts,
  })
  return { ...r, calls: s.calls, directory }
}

// ===== 纯函数 =====

test("导出面完整且全部为函数", () => {
  for (const name of SCHEDULER_EXPORTS) {
    assert.equal(typeof scheduler[name], "function", `${name} 必须是函数`)
  }
  assert.ok(SCHEDULER_EXPORTS.includes("acquireLock"))
  assert.ok(SCHEDULER_EXPORTS.includes("releaseLock"))
})

test("workDir：options.directory 优先，默认 ~/.config/magpie/plugin-work/magpie-omniai", () => {
  assert.equal(workDir("X:\\some\\dir"), "X:\\some\\dir")
  assert.match(workDir(), /\.config[\\/]magpie[\\/]plugin-work[\\/]magpie-omniai$/)
  assert.equal(statePath("d"), join("d", "checkin-state.json"))
  assert.equal(ledgerPath("d"), join("d", "checkin-ledger.jsonl"))
})

test("accountKeyOf：uid 优先；否则 Key/邮箱哈希；日志键不含原文", () => {
  assert.equal(accountKeyOf(AUTH), "uid:42")
  const byKey = accountKeyOf({ key: "sk-secret-123456", accountId: "user@example.com" })
  assert.match(byKey, /^key:[0-9a-f]{12}$/)
  assert.ok(!byKey.includes("sk-secret"))
  const byEmail = accountKeyOf({ accountId: "user@example.com" })
  assert.match(byEmail, /^email:[0-9a-f]{12}$/)
  assert.ok(!byEmail.includes("user@example.com"))
  assert.equal(accountKeyOf({}), "default")
  // 同一 Key 稳定，不同 Key 不同
  assert.equal(byKey, accountKeyOf({ key: "sk-secret-123456" }))
  assert.notEqual(byKey, accountKeyOf({ key: "sk-other" }))
})

test("nextBeijingMidnight：北京时间日界，不依赖本机时区", () => {
  const before = Date.parse("2026-12-12T15:59:59Z") // 北京 12-12 23:59:59
  assert.equal(beijingDay(before), "2026-12-12")
  assert.equal(nextBeijingMidnight(before), Date.parse("2026-12-12T16:00:00Z"))
  const at = Date.parse("2026-12-12T16:00:00Z")     // 北京 12-13 00:00:00
  assert.equal(beijingDay(at), "2026-12-13")
  assert.equal(nextBeijingMidnight(at), Date.parse("2026-12-13T16:00:00Z"))
})

test("isDue：同日已领/无资格/退避未到都不触发", () => {
  const nowMs = 1_000_000
  assert.equal(isDue({ entry: { lastClaimDay: "2026-12-13" }, periodKey: "2026-12-13", nowMs }), false)
  assert.equal(isDue({ entry: { ineligibleDay: "2026-12-13" }, periodKey: "2026-12-13", nowMs }), false)
  assert.equal(isDue({ entry: { nextAttemptAt: nowMs + 1 }, periodKey: "2026-12-13", nowMs }), false)
  assert.equal(isDue({ entry: { nextAttemptAt: nowMs }, periodKey: "2026-12-13", nowMs }), true)
  assert.equal(isDue({ entry: {}, periodKey: "2026-12-13", nowMs }), true)
})

// ===== 巡检语义 =====

test("pending → POST claimed；next_reset_at 权威覆盖本地午夜；persisted:true；账本无秘密", async () => {
  const nowMs = Date.parse("2026-12-12T18:00:00Z") // 北京 12-13 02:00
  const reset = "2026-12-13T18:00:00Z"             // 北京 12-14 02:00，≠ 本地午夜
  const noUidAuth = { key: "sk-secret-123456", access: JWT, accountId: "user@example.com" }
  const r = runner({
    now: () => nowMs,
    getAuth: async () => noUidAuth,
    statusOutcome: "pending",
    summary: { periodKey: "2026-12-13", nextResetAt: reset },
    until: reset,
  })
  const out = await r.tick()
  assert.equal(out.outcome, "claimed")
  assert.equal(out.persisted, true)
  assert.equal(r.calls.status, 1)
  assert.equal(r.calls.claim, 1)
  const state = readState(r.statePath)
  const entry = state[accountKeyOf(noUidAuth)]
  assert.equal(entry.lastClaimDay, "2026-12-13")
  assert.equal(entry.nextAttemptAt, Date.parse(reset))
  assert.notEqual(entry.nextAttemptAt, nextBeijingMidnight(nowMs))
  const ledger = readFileSync(r.ledgerPath, "utf8")
  assert.ok(ledger.includes('"event":"claimed"'))
  assert.ok(!ledger.includes("sk-secret"), "账本不得含 Key")
  assert.ok(!ledger.includes("user@example.com"), "账本不得含邮箱")
  assert.ok(!ledger.includes(JWT), "账本不得含 JWT")
})

test("同日成功不重复 POST：第二次 tick 连 status 都不发", async () => {
  const nowMs = Date.parse("2026-12-12T18:00:00Z")
  const r = runner({ now: () => nowMs, until: "2026-12-13T16:00:00Z" })
  assert.equal((await r.tick()).outcome, "claimed")
  const second = await r.tick()
  assert.equal(second.skipped, "not_due")
  assert.equal(r.calls.status, 1)
  assert.equal(r.calls.claim, 1)
})

test("仅明确 pending 才 POST：未知 outcome 按失败退避，不碰领取端点", async () => {
  const nowMs = 1_000_000
  const r = runner({ now: () => nowMs, statusOutcome: "mystery" })
  const out = await r.tick()
  assert.equal(out.outcome, "failed")
  assert.equal(r.calls.claim, 0)
  const entry = readState(r.statePath)["uid:42"]
  assert.equal(entry.nextAttemptAt, nowMs + RETRY)
  assert.equal(entry.lastClaimDay, undefined)
})

test("失败 30 分钟退避，且状态请求也遵守退避", async () => {
  let nowMs = 1_000_000
  const r = runner({ now: () => nowMs, claimOutcome: "failed" })
  const first = await r.tick()
  assert.equal(first.outcome, "failed")
  assert.equal(r.calls.status, 1)
  assert.equal(r.calls.claim, 1)
  assert.equal(readState(r.statePath)["uid:42"].nextAttemptAt, nowMs + RETRY)
  nowMs += RETRY - 60_000                      // 29 分钟后
  const early = await r.tick()
  assert.equal(early.skipped, "not_due")
  assert.equal(r.calls.status, 1, "退避期内不得发 status")
  nowMs += 120_000                             // 31 分钟后
  await r.tick()
  assert.equal(r.calls.status, 2)
})

test("status failed → 退避且不 POST；inactive 同样退避", async () => {
  const nowMs = 1_000_000
  const a = runner({ now: () => nowMs, statusOutcome: "failed" })
  assert.equal((await a.tick()).outcome, "failed")
  assert.equal(a.calls.claim, 0)
  assert.equal(readState(a.statePath)["uid:42"].nextAttemptAt, nowMs + RETRY)
  const b = runner({ now: () => nowMs, statusOutcome: "inactive" })
  assert.equal((await b.tick()).outcome, "inactive")
  assert.equal(b.calls.claim, 0)
  assert.equal(readState(b.statePath)["uid:42"].nextAttemptAt, nowMs + RETRY)
})

test("status done → 不 POST，lastClaimDay 与权威重置落盘", async () => {
  const nowMs = Date.parse("2026-12-12T18:00:00Z")
  const reset = "2026-12-13T16:00:00Z"
  const r = runner({ now: () => nowMs, statusOutcome: "done", summary: { periodKey: "2026-12-13", nextResetAt: reset } })
  const out = await r.tick()
  assert.equal(out.outcome, "done")
  assert.equal(out.persisted, true)
  assert.equal(r.calls.claim, 0)
  const entry = readState(r.statePath)["uid:42"]
  assert.equal(entry.lastClaimDay, "2026-12-13")
  assert.equal(entry.nextAttemptAt, Date.parse(reset))
})

test("缺 JWT：skipped no_site_session；绝不导入浏览器/写回宿主/发请求", async () => {
  let imported = 0, wrote = 0, fetched = 0
  const r = runner({
    getAuth: async () => ({ key: "sk-secret-123456" }),
    importSession: async () => { imported++; return { ok: true, access: JWT } },
    setAuth: async () => { wrote++ },
    fetchImpl: async () => { fetched++; throw new Error("不应请求") },
  })
  const out = await r.tick()
  assert.equal(out.skipped, "no_site_session")
  assert.equal(imported, 0, "importSession 分支必须已移除")
  assert.equal(wrote, 0)
  assert.equal(fetched, 0)
  assert.equal(r.calls.status, 0)
})

test("过期 access + refresh：锁内调用 session.ensure，status/claim 共用轮换 access", async () => {
  const directory = tmp()
  const oldAuth = { key: "sk-session-old", access: "expired-access", refresh: "refresh-original", expires: 1, metadata: { uid: 77 } }
  const calls = []
  let ensureCalls = 0
  const r = createCheckinRunner({
    directory, scope: "session-rotation", getAuth: async () => oldAuth,
    jwtStillValid: (token) => token === "access-rotated",
    session: { ensure: async (auth, opts) => {
      ensureCalls++
      assert.equal(auth, oldAuth)
      assert.equal(opts.scope, "session-rotation")
      assert.ok(opts.signal instanceof AbortSignal)
      assert.ok(existsSync(lockPath(directory, `account-${accountKeyOf(oldAuth)}`)), "ensure 必须在调度锁内")
      calls.push("ensure")
      return { ...auth, access: "access-rotated", refresh: "refresh-rotated", expires: Date.now() + 600_000 }
    } },
    fetchImpl: async () => { throw new Error("不应直接 fetch") },
    status: async (_fetch, jwt) => { calls.push(`status:${jwt}`); return { outcome: "pending" } },
    claim: async (_fetch, jwt) => { calls.push(`claim:${jwt}`); return { outcome: "claimed", credit: 1 } },
  })
  const out = await r.tick()
  assert.equal(out.outcome, "claimed")
  assert.equal(ensureCalls, 1)
  assert.deepEqual(calls, ["ensure", "status:access-rotated", "claim:access-rotated"])
  assert.ok(!existsSync(lockPath(directory, `account-${accountKeyOf(oldAuth)}`)))
})

test("session.ensure 的 degraded 标记透传到签到结果", async () => {
  const degradedAuth = { key: "sk-degraded", access: "fresh-degraded", refresh: "refresh-degraded", metadata: { uid: 78 } }
  Object.defineProperty(degradedAuth, "degraded", { value: true })
  const r = runner({
    getAuth: async () => ({ key: "sk-degraded", access: "expired", refresh: "refresh-old", expires: 1, metadata: { uid: 78 } }),
    jwtStillValid: (token) => token === "fresh-degraded",
    session: { ensure: async () => degradedAuth },
  })
  const out = await r.tick()
  assert.equal(out.outcome, "claimed")
  assert.equal(out.persisted, true)
  assert.equal(out.degraded, true)
})

test("session.ensure 内账号歧义：跳过且不写退避、不 POST", async () => {
  const r = runner({
    getAuth: async () => ({ key: "sk-ambiguous", access: "expired", refresh: "refresh-old", expires: 1, metadata: { uid: 79 } }),
    jwtStillValid: () => false,
    session: { ensure: async () => { throw Object.assign(new Error("multiple accounts"), { code: "account_ambiguous" }) } },
  })
  const out = await r.tick()
  assert.equal(out.skipped, "ambiguous")
  assert.equal(r.calls.status, 0)
  assert.equal(r.calls.claim, 0)
  assert.ok(!existsSync(r.statePath))
  assert.ok(!existsSync(lockPath(r.directory, "account-uid:79")))
})

test("真实 session-manager 接线：一次续期供同轮 status/claim，下一轮不重复消费 refresh", async () => {
  resetSessionManager()
  const directory = tmp()
  let current = { key: "sk-manager", access: "expired-manager", refresh: "refresh-manager-original", expires: 1, metadata: { uid: 80 } }
  let refreshes = 0
  const tokens = []
  const manager = createSessionManager({
    directory,
    readAuth: async () => current,
    persist: async (_scope, auth) => { current = auth; return true },
    refreshFn: async (_fetch, refresh) => {
      refreshes++
      assert.equal(refresh, "refresh-manager-original")
      return { access: "access-manager-rotated", refresh: "refresh-manager-rotated", expires: Date.now() + 600_000 }
    },
  })
  const r = createCheckinRunner({
    directory, scope: "manager", getAuth: async () => current,
    jwtStillValid: (token) => token === "access-manager-rotated",
    session: manager,
    fetchImpl: async () => { throw new Error("不应直接 fetch") },
    status: async (_fetch, jwt) => { tokens.push(jwt); return { outcome: "pending" } },
    claim: async (_fetch, jwt) => { tokens.push(jwt); return { outcome: "claimed", credit: 2 } },
  })
  assert.equal((await r.tick()).outcome, "claimed")
  assert.equal((await r.tick()).skipped, "not_due")
  assert.equal(refreshes, 1)
  assert.deepEqual(tokens, ["access-manager-rotated", "access-manager-rotated"])
  assert.equal(current.refresh, "refresh-manager-rotated")
})

test("实际插件 autoCheckin 接线：过期会话经 ensureSession 续期后供同轮 status/claim", async () => {
  resetSessionManager()
  const directory = tmp()
  const auth = { key: "sk-plugin-scheduler", access: "expired-plugin", refresh: "refresh-plugin", expires: 1, metadata: { uid: 81 } }
  writeFileSync(join(directory, "plugin-auth.json"), JSON.stringify({ "omniai#plugin-scheduler": auth }))
  const seen = []
  let refreshes = 0
  const plugin = await OmniAIPlugin({ directory, getAuth: async () => auth, account: "plugin-scheduler" }, {
    autoCheckin: true, checkinDirectory: directory,
    fetch: async (url, init = {}) => {
      if (String(url).endsWith("/api/v1/auth/refresh")) {
        refreshes++
        assert.equal(JSON.parse(init.body).refresh_token, "refresh-plugin")
        return new Response(JSON.stringify({ code: 0, data: { access_token: "access-plugin-rotated", refresh_token: "refresh-plugin-rotated", expires_in: 7200 } }), { headers: { "content-type": "application/json" } })
      }
      seen.push(`${init.method ?? "GET"}:${init.headers?.authorization ?? ""}`)
      if (init.method === "POST") return new Response(JSON.stringify({ code: 0, data: { amount: 3 } }), { headers: { "content-type": "application/json" } })
      return new Response(JSON.stringify({ code: 0, data: { enabled: true, checked_in: false, can_checkin: true } }), { headers: { "content-type": "application/json" } })
    },
  })
  try {
    const out = await plugin._internal.autoCheckin.tick()
    assert.equal(out.outcome, "claimed")
    assert.equal(refreshes, 1)
    assert.deepEqual(seen, ["GET:Bearer access-plugin-rotated", "POST:Bearer access-plugin-rotated"])
  } finally { plugin._internal.autoCheckin.stop() }
})

test("纯 Key 即使注入 session 也跳过，不调用 ensure", async () => {
  let ensured = 0
  const r = runner({
    getAuth: async () => ({ key: "sk-only" }),
    session: { ensure: async () => { ensured++; return AUTH } },
  })
  assert.equal((await r.tick()).skipped, "no_site_session")
  assert.equal(ensured, 0)
  assert.equal(r.calls.status, 0)
})

test("过期 access 且无 refresh：仍交 ensure 一次（可能收养 sidecar 票），拿不到可用票就跳过", async () => {
  let ensures = 0
  const auth = { key: "sk-no-refresh", access: "expired-access", expires: 1, metadata: { uid: 82 } }
  const r = runner({
    getAuth: async () => auth,
    jwtStillValid: () => false,
    session: { ensure: async (value) => { ensures++; assert.equal(value, auth); return value } },
  })
  assert.equal((await r.tick()).skipped, "no_site_session")
  assert.equal(ensures, 1)
  assert.equal(r.calls.status, 0)
  assert.equal(r.calls.claim, 0)
})

test("session.ensure 普通失败：旧 access 暂可用也退避，绝不继续 status/claim", async () => {
  const nowMs = 1_000_000
  const r = runner({
    now: () => nowMs,
    getAuth: async () => ({ key: "sk-refresh-fail", access: "current-access", refresh: "refresh-fail", expires: Date.now() + 600_000, metadata: { uid: 83 } }),
    jwtStillValid: () => true,
    session: { ensure: async () => { throw Object.assign(new Error("refresh unavailable"), { code: "refresh_failed" }) } },
  })
  const out = await r.tick()
  assert.equal(out.outcome, "failed")
  assert.equal(r.calls.status, 0)
  assert.equal(r.calls.claim, 0)
  assert.equal(readState(r.statePath)["uid:83"].nextAttemptAt, nowMs + RETRY)
})

test("session.ensure 超时：abort 续期并退避，不发 status/claim", async () => {
  const nowMs = 1_000_000
  let ensureSignal
  const r = runner({
    now: () => nowMs, timeoutMs: 20,
    getAuth: async () => ({ key: "sk-refresh-timeout", access: "expired", refresh: "refresh-timeout", expires: 1, metadata: { uid: 84 } }),
    jwtStillValid: () => false,
    session: { ensure: (_auth, { signal }) => new Promise((_, reject) => {
      ensureSignal = signal
      signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
    }) },
  })
  const out = await r.tick()
  assert.equal(out.outcome, "failed")
  assert.equal(ensureSignal.aborted, true)
  assert.equal(r.calls.status, 0)
  assert.equal(r.calls.claim, 0)
  assert.equal(readState(r.statePath)["uid:84"].nextAttemptAt, nowMs + RETRY)
})

test("access 仍可用也先过 session.ensure：收养 sidecar 新票后 status/claim 用新 access", async () => {
  const directory = tmp()
  const current = { key: "sk-adopt", access: "access-current", refresh: "refresh-current", expires: Date.now() + 600_000, metadata: { uid: 86 } }
  const adopted = { ...current, access: "access-adopted", refresh: "refresh-adopted", expires: Date.now() + 3_600_000 }
  let ensures = 0
  const tokens = []
  const r = createCheckinRunner({
    directory, scope: "adopt",
    getAuth: async () => current,
    jwtStillValid: () => true,
    session: { ensure: async (auth, opts) => {
      ensures++
      assert.equal(auth, current)
      assert.equal(opts.scope, "adopt")
      return adopted
    } },
    fetchImpl: async () => { throw new Error("不应直接 fetch") },
    status: async (_fetch, jwt) => { tokens.push(`status:${jwt}`); return { outcome: "pending" } },
    claim: async (_fetch, jwt) => { tokens.push(`claim:${jwt}`); return { outcome: "claimed", credit: 1 } },
  })
  assert.equal((await r.tick()).outcome, "claimed")
  assert.equal(ensures, 1)
  assert.deepEqual(tokens, ["status:access-adopted", "claim:access-adopted"])
})

test("无 session.ensure：过期 access 明确 skipped no_session_manager，绝不自己消费 refresh", async () => {
  let fetched = 0
  const r = runner({
    getAuth: async () => ({ key: "sk-legacy", access: "expired", refresh: "refresh-legacy", expires: 1, metadata: { uid: 85 } }),
    jwtStillValid: () => false,
    fetchImpl: async () => { fetched++; throw new Error("不应请求") },
  })
  const out = await r.tick()
  assert.equal(out.skipped, "no_session_manager")
  assert.equal(fetched, 0)
  assert.equal(r.calls.status, 0)
  assert.equal(r.calls.claim, 0)
  assert.ok(!existsSync(r.statePath), "跳过不得写退避")
})

test("getAuth 抛 account_ambiguous → skipped ambiguous，不退避不 POST 不导入", async () => {
  const r = runner({
    getAuth: async () => { throw Object.assign(new Error("multiple accounts"), { code: "account_ambiguous" }) },
    importSession: async () => { throw new Error("绝不导入") },
  })
  const out = await r.tick()
  assert.equal(out.skipped, "ambiguous")
  assert.equal(r.calls.status, 0)
  assert.equal(r.calls.claim, 0)
  assert.ok(!existsSync(r.statePath), "歧义跳过不得写退避状态")
})

test("持久化失败如实 persisted:false + degraded:true（state 路径被目录占住）", async () => {
  const directory = tmp()
  mkdirSync(statePath(directory), { recursive: true })  // rename 到目录必失败
  const r = runner({ directory })
  const out = await r.tick()
  assert.equal(out.outcome, "claimed")
  assert.equal(out.persisted, false)
  assert.equal(out.degraded, true)
})

test("ledger 写失败：claimed 仍 persisted:true 但 ledgerPersisted:false + degraded:true，不静默", async () => {
  const directory = tmp()
  mkdirSync(ledgerPath(directory), { recursive: true }) // append 到目录必失败
  const logs = []
  const r = runner({ directory, log: (m) => logs.push(m) })
  const out = await r.tick()
  assert.equal(out.outcome, "claimed")
  assert.equal(out.persisted, true)
  assert.equal(out.ledgerPersisted, false)
  assert.equal(out.degraded, true)
  assert.ok(logs.some((m) => m.includes("persist degraded")), "降级必须打日志")
})

test("status done + ledger 写失败 → degraded:true，不静默", async () => {
  const directory = tmp()
  mkdirSync(ledgerPath(directory), { recursive: true })
  const r = runner({ directory, statusOutcome: "done", summary: { periodKey: "2026-12-13" } })
  const out = await r.tick()
  assert.equal(out.outcome, "done")
  assert.equal(out.ledgerPersisted, false)
  assert.equal(out.degraded, true)
})

test("正常路径 degraded:false 且 ledgerPersisted:true", async () => {
  const r = runner()
  const out = await r.tick()
  assert.equal(out.outcome, "claimed")
  assert.equal(out.degraded, false)
  assert.equal(out.ledgerPersisted, true)
})

test("singleflight：并发 tick 复用同一 Promise，status 只发一次", async () => {
  let release
  const gate = new Promise((r) => { release = r })
  let statusCalls = 0
  const directory = tmp()
  const r = createCheckinRunner({
    fetchImpl: async () => { throw new Error("no") },
    getAuth: async () => AUTH,
    status: async () => { statusCalls++; await gate; return { outcome: "pending" } },
    claim: async () => ({ outcome: "claimed", credit: 1 }),
    jwtStillValid: validJwt,
    directory,
    scope: "sf",
  })
  const p1 = r.tick()
  const p2 = r.tick()
  assert.equal(p1, p2, "在途必须复用同一 Promise")
  release()
  const [a, b] = await Promise.all([p1, p2])
  assert.equal(a.outcome, "claimed")
  assert.equal(b.outcome, "claimed")
  assert.equal(statusCalls, 1)
})

test("超时：AbortSignal 传入所有调用，超时按失败退避（不是 aborted 跳过）", async () => {
  const nowMs = 1_000_000
  const seen = []
  const hang = (_f, _j, { signal }) => new Promise((_, reject) => {
    seen.push(signal)
    signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
  })
  const r = createCheckinRunner({
    fetchImpl: async () => { throw new Error("no") },
    getAuth: async () => AUTH,
    status: hang,
    claim: hang,
    jwtStillValid: validJwt,
    directory: tmp(),
    scope: "timeout",
    now: () => nowMs,
    timeoutMs: 30,
  })
  const out = await r.tick()
  assert.equal(out.outcome, "failed")
  assert.equal(out.persisted, true)
  assert.ok(seen[0] instanceof AbortSignal, "status 必须收到 AbortSignal")
  assert.equal(seen[0].aborted, true)
  assert.equal(readState(r.statePath)["uid:42"].nextAttemptAt, nowMs + RETRY)
})

test("claim 也拿到独立超时 signal：status 正常、claim 超时 → failed 退避", async () => {
  const nowMs = 1_000_000
  const seen = []
  const r = createCheckinRunner({
    fetchImpl: async () => { throw new Error("no") },
    getAuth: async () => AUTH,
    status: async (_f, _j, { signal }) => { seen.push(signal); return { outcome: "pending" } },
    claim: (_f, _j, { signal }) => new Promise((_, reject) => {
      seen.push(signal)
      signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
    }),
    jwtStillValid: validJwt,
    directory: tmp(),
    scope: "timeout2",
    now: () => nowMs,
    timeoutMs: 30,
  })
  const out = await r.tick()
  assert.equal(out.outcome, "failed")
  assert.equal(seen.length, 2)
  assert.ok(seen[0] instanceof AbortSignal && seen[1] instanceof AbortSignal)
  assert.equal(seen[0].aborted, false, "status 的 signal 不该被 claim 超时连坐")
  assert.equal(seen[1].aborted, true)
  assert.equal(readState(r.statePath)["uid:42"].nextAttemptAt, nowMs + RETRY)
})

// ===== 跨进程锁 =====

test("锁被存活进程持有 → skipped locked，零请求", async () => {
  const directory = tmp()
  const dir = lockPath(directory, `account-${accountKeyOf(AUTH)}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: process.pid, at: Date.now(), token: "other" }))
  const r = runner({ directory })
  const out = await r.tick()
  assert.equal(out.skipped, "locked")
  assert.equal(r.calls.status, 0)
  assert.equal(r.calls.claim, 0)
  assert.ok(existsSync(dir), "他人的锁绝不删")
})

test("持有者确认死亡且陈旧 → 原子搬走接管，完成后释放自己的锁", async () => {
  const dead = spawnSync(process.execPath, ["-e", "0"])
  assert.equal(dead.status, 0)
  const directory = tmp()
  const nowMs = 10_000_000
  const dir = lockPath(directory, `account-${accountKeyOf(AUTH)}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: dead.pid, at: nowMs - 11 * 60 * 1000, token: "dead" }))
  const r = runner({ directory, now: () => nowMs })
  const out = await r.tick()
  assert.equal(out.outcome, "claimed")
  assert.ok(!existsSync(dir), "自己的锁完成后必须释放")
})

test("不确定存活（无元数据、mtime 新鲜）→ 保守跳过，不 POST", async () => {
  const directory = tmp()
  mkdirSync(lockPath(directory, `account-${accountKeyOf(AUTH)}`), { recursive: true })
  const r = runner({ directory })
  const out = await r.tick()
  assert.equal(out.skipped, "locked")
  assert.equal(r.calls.claim, 0)
})

test("锁 IO 错误（directory 是文件）→ skipped locked，绝不 POST", async () => {
  const directory = join(tmp(), "afile")
  writeFileSync(directory, "x")
  const r = runner({ directory })
  const out = await r.tick()
  assert.equal(out.skipped, "locked")
  assert.match(out.reason, /^lock_io:/)
  assert.equal(r.calls.status, 0)
})

test("acquireLock/releaseLock：token 不符不删他人锁", () => {
  const directory = tmp()
  const a = acquireLock(directory, "s")
  assert.equal(a.ok, true)
  const b = acquireLock(directory, "s")
  assert.equal(b.ok, false)
  releaseLock({ ok: true, dir: a.dir, token: "wrong-token" })
  assert.ok(existsSync(a.dir), "token 不符绝不能删")
  releaseLock(a)
  assert.ok(!existsSync(a.dir))
})

test("owner 元数据写失败 → 释放占位并按失败处理，不留无主锁", () => {
  const directory = tmp()
  const out = acquireLock(directory, "s", {
    writeMeta: () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }) },
  })
  assert.equal(out.ok, false)
  assert.match(out.reason, /^lock_meta:/)
  assert.ok(!existsSync(lockPath(directory, "s")), "写不出元数据的占位必须立即释放")
  // 释放后可正常再抢
  const again = acquireLock(directory, "s")
  assert.equal(again.ok, true)
  releaseLock(again)
})

test("陈旧锁搬后复核：搬走的是别人新锁（快照不符）→ 原样放回并停止，不抢占", () => {
  const dead = spawnSync(process.execPath, ["-e", "0"])
  const directory = tmp()
  const nowMs = 20_000_000
  const dir = lockPath(directory, "s")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: dead.pid, at: nowMs - 11 * 60 * 1000, token: "dead" }))
  const bMeta = { pid: process.pid, at: nowMs, token: "B-live" }
  const out = acquireLock(directory, "s", {
    now: () => nowMs,
    // 模拟竞态：A rename 之后发现搬走的其实是 B 刚建好的活锁
    afterStaleMove: (aside) => { writeFileSync(join(aside, "owner.json"), JSON.stringify(bMeta)) },
  })
  assert.equal(out.ok, false)
  assert.equal(out.reason, "held")
  assert.ok(existsSync(dir), "别人的锁必须原样放回")
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "owner.json"), "utf8")), bMeta)
})

test("陈旧锁搬后复核：搬走后原位被 B 抢先新建 → EEXIST 即 held，B 锁完好", () => {
  const dead = spawnSync(process.execPath, ["-e", "0"])
  const directory = tmp()
  const nowMs = 20_000_000
  const dir = lockPath(directory, "s")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: dead.pid, at: nowMs - 11 * 60 * 1000, token: "dead" }))
  const bMeta = { pid: process.pid, at: nowMs, token: "B-live" }
  const out = acquireLock(directory, "s", {
    now: () => nowMs,
    afterStaleMove: (_aside, original) => {
      mkdirSync(original)
      writeFileSync(join(original, "owner.json"), JSON.stringify(bMeta))
    },
  })
  assert.equal(out.ok, false)
  assert.equal(out.reason, "held")
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "owner.json"), "utf8")), bMeta, "B 的活锁绝不能被动")
})

// ===== 生命周期：重载 / scope / stop =====

test("startAutoCheckin：onBeforeStart 最先调用；同 scope 重载替换并停旧（含 kickoff）", async () => {
  const order = []
  let auth1 = 0, auth2 = 0
  const h1 = startAutoCheckin({
    scope: "reload", intervalMs: 60_000, kickoffMs: 10,
    getAuth: async () => { auth1++; return AUTH },
    fetchImpl: async () => { throw new Error("no") },
    status: async () => ({ outcome: "done" }), claim: async () => ({ outcome: "done" }),
    jwtStillValid: validJwt, directory: tmp(),
    onBeforeStart: () => order.push("before1"),
  })
  const h2 = startAutoCheckin({
    scope: "reload", intervalMs: 60_000, kickoffMs: 60_000,
    getAuth: async () => { auth2++; return AUTH },
    fetchImpl: async () => { throw new Error("no") },
    status: async () => ({ outcome: "done" }), claim: async () => ({ outcome: "done" }),
    jwtStillValid: validJwt, directory: tmp(),
    onBeforeStart: () => { order.push("before2"); assert.equal(h1.kickoff.hasRef(), false) },
  })
  assert.deepEqual(order, ["before1", "before2"])
  assert.equal(h1.kickoff.hasRef(), false, "旧 kickoff 必须被清")
  assert.equal(h1.timer.hasRef(), false)
  await sleep(60)
  assert.equal(auth1, 0, "旧实例被替换后不得再跑")
  const map = globalThis.__magpieOmniaiCheckinLoops
  assert.equal(map.get("reload"), h2)
  h2.stop()
  assert.ok(!map.has("reload"))
})

test("timer/kickoff unref：不给进程续命", () => {
  const h = startAutoCheckin({
    scope: "unref", intervalMs: 60_000, kickoffMs: 60_000,
    getAuth: async () => null, jwtStillValid: validJwt, directory: tmp(),
    fetchImpl: async () => { throw new Error("no") },
    status: async () => ({ outcome: "done" }), claim: async () => ({ outcome: "done" }),
  })
  assert.equal(h.timer.hasRef(), false)
  assert.equal(h.kickoff.hasRef(), false)
  h.stop()
})

test("stopAutoCheckin(scope) 只停指定实例；无参停全部", () => {
  const base = {
    intervalMs: 60_000, kickoffMs: 60_000,
    getAuth: async () => null, jwtStillValid: validJwt, directory: tmp(),
    fetchImpl: async () => { throw new Error("no") },
    status: async () => ({ outcome: "done" }), claim: async () => ({ outcome: "done" }),
  }
  // 不同配置目录的循环互不影响；同目录只允许一只（scope 变更重载停前任，见 B4 回归）。
  const a = startAutoCheckin({ ...base, scope: "A", directory: tmp() })
  const b = startAutoCheckin({ ...base, scope: "B", directory: tmp() })
  const map = globalThis.__magpieOmniaiCheckinLoops
  stopAutoCheckin("A")
  assert.ok(!map.has("A"))
  assert.equal(map.get("B"), b)
  assert.equal(a.timer.hasRef(), false)
  assert.ok(map.has("B"), "B 不受影响")
  stopAutoCheckin()
  assert.equal(map.size, 0)
})

test("stop() abort 在途请求：tick 返回 skipped aborted，锁被释放", async () => {
  const directory = tmp()
  let started, signalSeen
  const h = startAutoCheckin({
    scope: "stop-abort", intervalMs: 60_000, kickoffMs: 60_000,
    getAuth: async () => AUTH, jwtStillValid: validJwt, directory,
    fetchImpl: async () => { throw new Error("no") },
    status: (_f, _j, { signal }) => new Promise((_, reject) => {
      signalSeen = signal
      signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
      started()
    }),
    claim: async () => { throw new Error("不应到 claim") },
  })
  const gate = new Promise((r) => { started = r })
  const p = h.tick()
  await gate
  h.stop()
  const out = await p
  assert.equal(out.skipped, "aborted")
  assert.equal(signalSeen.aborted, true)
  assert.ok(!existsSync(lockPath(directory, `account-${accountKeyOf(AUTH)}`)), "abort 后锁必须释放")
})

test("重载停旧会 abort 旧实例在途请求", async () => {
  const directory = tmp()
  let started, signalSeen
  const base = {
    intervalMs: 60_000, kickoffMs: 60_000,
    getAuth: async () => AUTH, jwtStillValid: validJwt, directory,
    fetchImpl: async () => { throw new Error("no") },
    claim: async () => { throw new Error("不应到 claim") },
  }
  const h1 = startAutoCheckin({
    ...base, scope: "reload-abort",
    status: (_f, _j, { signal }) => new Promise((_, reject) => {
      signalSeen = signal
      signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
      started()
    }),
  })
  const gate = new Promise((r) => { started = r })
  const p = h1.tick()
  await gate
  const h2 = startAutoCheckin({ ...base, scope: "reload-abort", status: async () => ({ outcome: "done" }) })
  const out = await p
  assert.equal(out.skipped, "aborted")
  assert.equal(signalSeen.aborted, true)
  h2.stop()
})

test("writeState 失败清理 tmp 残留", () => {
  const directory = tmp()
  const path = statePath(directory)
  mkdirSync(path, { recursive: true })
  assert.equal(writeState(path, { a: 1 }), false)
  assert.ok(!existsSync(`${path}.tmp-${process.pid}`), "失败后 tmp 必须清掉")
})