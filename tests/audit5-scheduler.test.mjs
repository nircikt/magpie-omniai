// audit5-scheduler -- round-5 independent audit regressions for src/scheduler.mjs.
// Defects: D (post-dispatch abort loses dedup), B (corrupt state authorizes POST),
//          C (site month period_key defeats the localDay gate), E (offset-less reset
//          parsed in host TZ), F (uid+key vs email-only identities disjoint),
//          L4 (vendor message dropped), A/L1 (locked result has no contract outcome),
//          L2 (stopAutoCheckinForDirectory export).
// Real source imports only; stub fetch; zero network; hermetic mkdtempSync roots
// removed in after(); stopAutoCheckin() + resetSessionManager() in after().
// New exports are read through the namespace so the file still loads against the
// unmodified scheduler (RED proof) instead of failing at import time.
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import {
  createCheckinRunner, startAutoCheckin, stopAutoCheckin,
  accountKeyOf, lockKeyOf, statePath, ledgerPath, readState, writeState, appendLedger,
  acquireLock, releaseLock, isDue, workDir, SCHEDULER_EXPORTS,
} from "../src/scheduler.mjs"
import * as schedulerNS from "../src/scheduler.mjs"
import { checkinStatus, claimCheckin, beijingDay } from "../src/checkin.mjs"
import { resetSessionManager } from "../src/session-manager.mjs"

const DAY = "2026-12-13"
const NOW = Date.parse("2026-12-13T02:00:00+08:00")
const RESET = "2026-12-14T02:00:00+08:00"
const RETRY = 30 * 60 * 1000
const VALID = ["claimed", "done", "ineligible", "inactive", "captcha", "failed"]

const dirs = []
function temp() { const d = mkdtempSync(join(tmpdir(), "omniai-audit5-sched-")); dirs.push(d); return d }
after(() => {
  stopAutoCheckin()
  resetSessionManager()
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true })
    assert.equal(existsSync(d), false)
  }
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const json = (data, status = 200) => new Response(JSON.stringify({ code: 0, data }), { status, headers: { "content-type": "application/json" } })
const noFetch = async () => { throw new Error("audit must not fetch directly") }
const validJwt = () => true
function watchdog(p, ms, label) {
  return Promise.race([p, sleep(ms).then(() => { throw new Error(`WATCHDOG: ${label} not settled in ${ms}ms`) })])
}
// Permanently-pending site mock: the local ledger, not a changing mock, must stop duplicates.
function siteMock({ posts = { n: 0 }, gets = { n: 0 }, delay = 30, periodKey = DAY, reset = RESET } = {}) {
  const fetchImpl = async (_url, init) => {
    if (init?.method === "POST") { posts.n++; await sleep(delay); return json({ amount: 10, streak: 7, period_key: periodKey, next_reset_at: reset, message: "fixture claimed" }) }
    gets.n++; return json({ enabled: true, checked_in: false, can_checkin: true, period_key: periodKey, next_reset_at: reset })
  }
  return { posts, gets, fetchImpl }
}
const authOf = (uid, extra = {}) => ({ key: `fixture-a5-${uid}`, access: "audit-session", metadata: { uid }, ...extra })
function mkRunner(directory, auth, extra = {}) {
  return createCheckinRunner({
    directory, now: () => NOW, fetchImpl: noFetch, getAuth: async () => auth,
    jwtStillValid: validJwt, status: checkinStatus, claim: claimCheckin, ...extra,
  })
}

// ===== D (high): abort AFTER claim POST dispatched must persist bounded backoff + ledger =====
test("D: post-dispatch abort persists ambiguous backoff; next tick does not re-POST", async () => {
  const directory = temp()
  const auth = authOf(9201)
  const ctrl = new AbortController()
  const calls = { gets: 0, posts: 0 }
  let entered
  const started = new Promise((r) => { entered = r })
  const fetchImpl = async (_url, init) => {
    if (init?.method === "POST") {
      calls.posts++
      entered()
      // Honor abort like real fetch: reject once the dispatched POST is cancelled.
      await new Promise((res, rej) => {
        const t = setTimeout(res, 5000)
        init.signal?.addEventListener("abort", () => { clearTimeout(t); rej(Object.assign(new Error("aborted"), { name: "AbortError" })) }, { once: true })
      })
      return json({ amount: 10, streak: 7, period_key: DAY, next_reset_at: RESET })
    }
    calls.gets++
    return json({ enabled: true, checked_in: false, can_checkin: true, period_key: DAY, next_reset_at: RESET })
  }
  const r1 = createCheckinRunner({ directory, now: () => NOW, fetchImpl, getAuth: async () => auth, jwtStillValid: validJwt, status: checkinStatus, claim: claimCheckin, stopSignal: ctrl.signal })
  const p1 = r1.tick()
  await watchdog(started, 3000, "D claim dispatch")
  ctrl.abort()
  const out1 = await watchdog(p1, 3000, "D first tick")
  assert.equal(calls.posts, 1, "claim POST was dispatched exactly once")
  assert.equal(out1.ambiguous, true, `post-dispatch abort must report unknown outcome, got ${JSON.stringify(out1)}`)
  assert.equal(out1.inProgress, true)
  assert.equal(out1.dispatched, true, "lead contract: post-dispatch abort carries dispatched:true")
  assert.ok(!["claimed", "done"].includes(out1.outcome), "unknown outcome must never be claimed/done")
  const entry = readState(statePath(directory))[accountKeyOf(auth)]
  assert.equal(entry?.lastOutcome, "ambiguous")
  assert.equal(entry?.nextAttemptAt, NOW + RETRY, "bounded backoff must be persisted")
  assert.equal(entry?.lastClaimDay, undefined, "unknown outcome must not record a claim day")
  const ledger = readFileSync(ledgerPath(directory), "utf8")
  assert.ok(ledger.includes('"event":"ambiguous"'), "append-only ledger row required")
  // A fresh runner (new tick/process, same directory) must not POST again inside backoff.
  const r2 = createCheckinRunner({ directory, now: () => NOW, fetchImpl, getAuth: async () => auth, jwtStillValid: validJwt, status: checkinStatus, claim: claimCheckin })
  const out2 = await watchdog(r2.tick(), 3000, "D second tick")
  assert.equal(out2.skipped, "not_due")
  assert.equal(calls.posts, 1, `duplicate claim POST after ambiguous abort (posts=${calls.posts})`)
})

test("D boundary: abort before claim dispatch stays skipped aborted with no state write", async () => {
  const directory = temp()
  const auth = authOf(9202)
  const ctrl = new AbortController()
  let entered
  const started = new Promise((r) => { entered = r })
  const fetchImpl = async (_url, init) => {
    if (init?.method === "POST") throw new Error("claim must not be reached pre-dispatch")
    // GET status hangs until aborted: claim is never dispatched, so abort stays a clean skip.
    entered()
    await new Promise((res, rej) => {
      const t = setTimeout(res, 5000)
      init.signal?.addEventListener("abort", () => { clearTimeout(t); rej(Object.assign(new Error("aborted"), { name: "AbortError" })) }, { once: true })
    })
    return json({ enabled: true, checked_in: false, can_checkin: true, period_key: DAY, next_reset_at: RESET })
  }
  const r = createCheckinRunner({ directory, now: () => NOW, fetchImpl, getAuth: async () => auth, jwtStillValid: validJwt, status: checkinStatus, claim: claimCheckin, stopSignal: ctrl.signal })
  const p = r.tick()
  await watchdog(started, 3000, "D boundary status dispatch")
  ctrl.abort()
  const out = await watchdog(p, 3000, "D boundary")
  assert.equal(out.skipped, "aborted")
  assert.equal(existsSync(statePath(directory)), false, "pre-dispatch abort must not write state")
})

// ===== B (high): corrupt state must not permit a POST; reconstruct from ledger or fail closed =====
test("B: corrupt state + ledger-claimed today reconstructs done without any request", async () => {
  const directory = temp()
  const auth = authOf(9601)
  const account = accountKeyOf(auth)
  appendLedger(ledgerPath(directory), { t: new Date(NOW).toISOString(), account, event: "claimed", day: DAY, credit: 5, streak: 3 })
  writeFileSync(statePath(directory), "{corrupt json", "utf8") // present but unparseable
  const { posts, gets, fetchImpl } = siteMock()
  const out = await watchdog(mkRunner(directory, auth, { fetchImpl }).tick(), 3000, "B reconstruct")
  assert.equal(out.outcome, "done", `corrupt state with ledger proof must converge to done, got ${JSON.stringify(out)}`)
  assert.equal(out.recovered, true)
  assert.equal(posts.n, 0, "must not POST when ledger already recorded today")
  assert.equal(gets.n, 0, "must not even GET status")
  const entry = readState(statePath(directory))[account]
  assert.equal(entry?.lastClaimDay, DAY, "state repaired with authoritative localDay")
})

test("B: corrupt state without ledger evidence fails closed (no POST, degraded, backoff)", async () => {
  const directory = temp()
  const auth = authOf(9602)
  writeFileSync(statePath(directory), "not json at all", "utf8")
  const { posts, gets, fetchImpl } = siteMock()
  const out = await watchdog(mkRunner(directory, auth, { fetchImpl }).tick(), 3000, "B fail closed")
  assert.equal(out.skipped, "state_corrupt")
  assert.equal(out.outcome, "failed")
  assert.equal(out.degraded, true)
  assert.equal(posts.n, 0, "corrupt state must never permit a claim POST")
  assert.equal(gets.n, 0)
  const entry = readState(statePath(directory))[accountKeyOf(auth)]
  assert.equal(entry?.nextAttemptAt, NOW + RETRY, "bounded backoff written")
  const out2 = await watchdog(mkRunner(directory, auth, { fetchImpl }).tick(), 3000, "B backoff")
  assert.equal(out2.skipped, "not_due")
  assert.equal(posts.n, 0)
})

test("B distinction: absent state file is a genuine first run and claims normally", async () => {
  const directory = temp()
  const auth = authOf(9603)
  assert.equal(existsSync(statePath(directory)), false)
  const { posts, fetchImpl } = siteMock({ delay: 1 })
  const out = await watchdog(mkRunner(directory, auth, { fetchImpl }).tick(), 3000, "B first run")
  assert.equal(out.outcome, "claimed")
  assert.notEqual(out.skipped, "state_corrupt")
  assert.equal(posts.n, 1)
})

// ===== C (medium): site month period_key must not defeat the localDay dedup gate =====
test("C: month period_key with past next_reset_at does not double-POST the same day", async () => {
  const directory = temp()
  const auth = authOf(9501)
  const pastReset = "2026-12-13T01:00:00+08:00" // earlier than NOW (02:00)
  const { posts, fetchImpl } = siteMock({ delay: 1, periodKey: "2026-12", reset: pastReset })
  const first = await watchdog(mkRunner(directory, auth, { fetchImpl }).tick(), 3000, "C first")
  assert.equal(first.outcome, "claimed")
  assert.equal(first.periodKey, "2026-12", "host contract keeps the site period key")
  const second = await watchdog(mkRunner(directory, auth, { fetchImpl }).tick(), 3000, "C second")
  assert.equal(second.skipped, "not_due")
  assert.equal(second.outcome, "done", `same day must converge to done, got ${JSON.stringify(second)}`)
  assert.equal(posts.n, 1, `month key + past reset double-POSTed (posts=${posts.n})`)
  const entry = readState(statePath(directory))[accountKeyOf(auth)]
  assert.equal(entry?.lastClaimDay, DAY, "authoritative gate keyed on localDay")
  assert.equal(entry?.sitePeriodKey, "2026-12", "site period key stored separately")
})

test("C gate: isDue accepts a legacy month-key lastClaimDay covering today", () => {
  assert.equal(isDue({ entry: { lastClaimDay: "2026-12" }, periodKey: "2026-12-13", nowMs: NOW }), false)
  assert.equal(isDue({ entry: { lastClaimDay: "2026-12-13" }, periodKey: "2026-12-13", nowMs: NOW }), false)
  assert.equal(isDue({ entry: { lastClaimDay: "2026-11" }, periodKey: "2026-12-13", nowMs: NOW }), true)
  assert.equal(isDue({ entry: { ineligibleDay: "2026-12" }, periodKey: "2026-12-13", nowMs: NOW }), false)
})

// ===== E (low-med): offset-less next_reset_at normalized to +08:00 across host TZ =====
test("E: offset-less reset yields the same nextAttemptAt under UTC / New_York / Singapore", () => {
  const directory = temp()
  const repo = new URL("../src/", import.meta.url).href
  const expected = Date.parse("2026-12-14T02:00:00+08:00")
  const code = `import {createCheckinRunner, statePath, readState} from ${JSON.stringify(repo + "scheduler.mjs")};
    const dir = ${JSON.stringify(directory)};
    const NOW = Date.parse("2026-12-13T02:00:00+08:00");
    const r = createCheckinRunner({directory:dir, now:()=>NOW, fetchImpl:async()=>{throw new Error("no")},
      getAuth:async()=>({key:"fixture-e", access:"sess", metadata:{uid:9301}}), jwtStillValid:()=>true,
      status:async()=>({outcome:"done", summary:{periodKey:"2026-12-13", nextResetAt:"2026-12-14T02:00:00"}}),
      claim:async()=>{throw new Error("no")}});
    const out = await r.tick();
    const entry = readState(statePath(dir))["uid:9301"];
    console.log(JSON.stringify({next:entry.nextAttemptAt, outcome:out.outcome}));`
  for (const tz of ["UTC", "America/New_York", "Asia/Singapore"]) {
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, TZ: tz }, encoding: "utf8", timeout: 15000 })
    assert.equal(res.status, 0, `TZ=${tz} child failed: ${res.stderr}`)
    const parsed = JSON.parse(res.stdout.trim())
    assert.equal(parsed.outcome, "done")
    assert.equal(parsed.next, expected, `TZ=${tz} nextAttemptAt drifted (got ${parsed.next}, want ${expected})`)
  }
})

// ===== F (low): email/accountId mirror makes disjoint record shapes intersect =====
test("F: uid+key record and email-only record of the same account serialize to one POST", async () => {
  const directory = temp()
  const email = "fixture-f@example.invalid"
  const withUidKey = { key: "fixture-f-key", access: "sess", metadata: { uid: 9401, email } }
  const emailOnly = { access: "sess", accountId: email } // no key, no uid
  assert.equal(typeof schedulerNS.emailKeyOf, "function", "emailKeyOf export required")
  assert.equal(schedulerNS.emailKeyOf(withUidKey), schedulerNS.emailKeyOf(emailOnly), "email mirror must match across shapes")
  assert.notEqual(accountKeyOf(withUidKey), accountKeyOf(emailOnly), "precondition: account keys differ by shape")
  const { posts, gets, fetchImpl } = siteMock({ delay: 40 })
  const mk = (auth, scope) => createCheckinRunner({ directory, scope, now: () => NOW, fetchImpl, getAuth: async () => auth, jwtStillValid: validJwt, status: checkinStatus, claim: claimCheckin })
  const [a, b] = await Promise.all([watchdog(mk(withUidKey, "fA").tick(), 5000, "F A"), watchdog(mk(emailOnly, "fB").tick(), 5000, "F B")])
  assert.equal(posts.n, 1, `disjoint identities double-POSTed (posts=${posts.n})`)
  assert.deepEqual([a.outcome, b.outcome].sort(), ["claimed", "done"])
  const state = readState(statePath(directory))
  assert.equal(state[accountKeyOf(withUidKey)]?.lastClaimDay, DAY)
  assert.equal(state[lockKeyOf(withUidKey)]?.lastClaimDay, DAY, "existing uid/key double mirror preserved")
  assert.equal(state[schedulerNS.emailKeyOf(withUidKey)]?.lastClaimDay, DAY, "email mirror persisted")
  assert.equal(gets.n, 1, "shared ledger lets the second caller skip status")
})

// ===== L4 (lead-confirmed): vendor message must survive failed/inactive/unknown/ineligible =====
test("L4: status failed/inactive/unknown/ineligible pass the vendor message through", async () => {
  const cases = [["inactive", "签到活动维护中，预计 2 小时后恢复"], ["failed", "site down"], ["mystery", "unknown reason"], ["ineligible", "无权签到"]]
  for (const [outcome, msg] of cases) {
    const directory = temp()
    const auth = authOf(9701, { key: `fixture-l4-${outcome}` })
    const r = createCheckinRunner({ directory, now: () => NOW, fetchImpl: noFetch, getAuth: async () => auth, jwtStillValid: validJwt, status: async () => ({ outcome, message: msg }), claim: async () => { throw new Error("no claim") } })
    const out = await watchdog(r.tick(), 3000, `L4 ${outcome}`)
    assert.equal(out.message, msg, `outcome ${outcome} dropped vendor message: ${JSON.stringify(out)}`)
  }
})

test("L4: upstream CHECKIN_DISABLED envelope reaches the runner result with its message", async () => {
  const directory = temp()
  const auth = authOf(9703)
  const fetchImpl = async () => new Response(JSON.stringify({ code: "CHECKIN_DISABLED", message: "签到活动维护中，预计 2 小时后恢复" }), { headers: { "content-type": "application/json" } })
  const out = await watchdog(mkRunner(directory, auth, { fetchImpl }).tick(), 3000, "L4 disabled")
  assert.equal(out.outcome, "inactive")
  assert.equal(typeof out.message, "string")
  assert.match(out.message, /维护/)
})

// ===== A / L1 (lead-confirmed): locked result must carry a contract outcome =====
test("A/L1: lock wait exhausted returns failed+inProgress+message, or done when ledger already claimed", async () => {
  const auth = authOf(9801)
  const account = accountKeyOf(auth)
  // Case 1: held, no claim evidence -> contract-valid failed with inProgress and a reason.
  const d1 = temp()
  const held1 = acquireLock(d1, `account-${account}`, { staleMs: 60000 })
  assert.ok(held1.ok)
  const r1 = createCheckinRunner({ directory: d1, now: () => NOW, fetchImpl: noFetch, getAuth: async () => auth, jwtStillValid: validJwt, status: async () => ({ outcome: "pending" }), claim: async () => ({ outcome: "claimed" }), lockWaitMs: 60 })
  const out1 = await watchdog(r1.tick(), 3000, "A held")
  releaseLock(held1)
  assert.equal(out1.skipped, "locked", "diagnostics keep skipped locked")
  assert.ok(VALID.includes(out1.outcome), `locked result must carry a contract outcome, got ${JSON.stringify(out1)}`)
  assert.equal(out1.outcome, "failed")
  assert.equal(out1.inProgress, true)
  assert.equal(typeof out1.message, "string")
  assert.ok(out1.message.length > 0)
  // Case 2: held, but the append-only ledger already recorded today's claim -> done.
  const d2 = temp()
  appendLedger(ledgerPath(d2), { t: new Date(NOW).toISOString(), account, event: "claimed", day: DAY, credit: 9, streak: 4 })
  const held2 = acquireLock(d2, `account-${account}`, { staleMs: 60000 })
  assert.ok(held2.ok)
  const r2 = createCheckinRunner({ directory: d2, now: () => NOW, fetchImpl: noFetch, getAuth: async () => auth, jwtStillValid: validJwt, status: async () => ({ outcome: "pending" }), claim: async () => ({ outcome: "claimed" }), lockWaitMs: 60 })
  const out2 = await watchdog(r2.tick(), 3000, "A ledger done")
  releaseLock(held2)
  assert.equal(out2.skipped, "locked")
  assert.equal(out2.outcome, "done")
  assert.equal(out2.credit, 9)
  assert.equal(out2.streak, 4)
})

// ===== L2 (lead-confirmed): stopAutoCheckinForDirectory stops every loop in that directory =====
test("L2: stopAutoCheckinForDirectory stops the leaked previous-scope loop, leaves other dirs", () => {
  assert.equal(typeof schedulerNS.stopAutoCheckinForDirectory, "function", "stopAutoCheckinForDirectory export required")
  assert.ok(SCHEDULER_EXPORTS.includes("stopAutoCheckinForDirectory"), "name appended to SCHEDULER_EXPORTS")
  const dirA = temp()
  const dirB = temp()
  const base = { intervalMs: 60000, kickoffMs: 60000, getAuth: async () => null, jwtStillValid: validJwt, fetchImpl: noFetch, status: async () => ({ outcome: "done" }), claim: async () => ({ outcome: "done" }) }
  const a = startAutoCheckin({ ...base, scope: "L2-old", directory: dirA })
  const b = startAutoCheckin({ ...base, scope: "L2-b", directory: dirB })
  const map = globalThis.__magpieOmniaiCheckinLoops
  assert.ok(map.has("L2-old") && map.has("L2-b"))
  // Disabling under a changed scope only stops that scope; the old loop leaks.
  stopAutoCheckin("L2-new")
  assert.ok(map.has("L2-old"), "previous scope survives a scope-only stop (the leak)")
  const stopped = schedulerNS.stopAutoCheckinForDirectory(dirA)
  assert.equal(stopped, 1)
  assert.ok(!map.has("L2-old"), "directory-wide stop must catch the leaked loop")
  assert.equal(a.timer.hasRef(), false)
  assert.equal(a.kickoff.hasRef(), false)
  assert.ok(map.has("L2-b"), "other directory untouched")
  assert.equal(workDir(dirA), a.directory)
  stopAutoCheckin()
  assert.equal(map.size, 0)
  assert.ok(b.timer.hasRef() === false)
})