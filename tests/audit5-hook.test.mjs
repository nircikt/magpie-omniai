// Round-4 assembly regressions: the host checkin hook must always answer with a contract
// outcome, disabling auto check-in must stop the previous scope's loop, a synchronously
// throwing getAuth must not reject the hook, vendor failure reasons must survive, and the
// tool must flag an in-flight claim as ambiguous instead of a plain failure.
// Real source imports only; every file stays in a tracked temp root.
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OmniAIPlugin } from "../index.mjs"
import { stopAutoCheckin, workDir } from "../src/scheduler.mjs"
import { resetSessionManager } from "../src/session-manager.mjs"

const VALID = ["claimed", "done", "ineligible", "inactive", "captcha", "failed"]
const dirs = []
const temp = (prefix) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir }
after(() => {
  stopAutoCheckin()
  resetSessionManager()
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true })
    assert.equal(existsSync(dir), false)
  }
})
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const sessionJwt = (uid) => `${b64({ alg: "HS256" })}.${b64({ exp: Math.floor(Date.now() / 1000) + 86400, uid })}.fixture`
const record = (uid = 9101) => ({
  type: "oauth", key: `fixture-r4-${uid}`, access: sessionJwt(uid), refresh: `fixture-refresh-${uid}`,
  expires: Date.now() + 86_400_000, metadata: { uid, email: `fixture-${uid}@example.invalid` },
})
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
const pendingStatus = () => json({ code: 0, data: { checked_in: false, can_checkin: true, streak: 1, next_reset_at: "2026-12-14T00:00:00+08:00" } })
const claimed = () => json({ code: 0, data: { amount: 288, streak: 2, next_reset_at: "2026-12-14T00:00:00+08:00" } })
function fixture(auth, { claimDelay = 0, statusImpl } = {}) {
  const directory = temp("omniai-audit5-hook-")
  writeFileSync(join(directory, "plugin-auth.json"), JSON.stringify({ omniai: auth }), "utf8")
  const calls = { gets: 0, posts: 0 }
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    if (target.includes("/api/checkin/status")) { calls.gets++; return statusImpl ? statusImpl() : pendingStatus() }
    if (target.includes("/api/checkin") && String(init.method ?? "GET").toUpperCase() === "POST") {
      calls.posts++
      if (claimDelay) await sleep(claimDelay)
      return claimed()
    }
    return json({ code: 0, data: {} })
  }
  return { directory, calls, fetchImpl }
}
const build = (auth, f, options = {}) =>
  OmniAIPlugin({ directory: f.directory, getAuth: async () => auth }, { fetch: f.fetchImpl, checkinDirectory: f.directory, ...options })

test("r4 concurrent host checkin still answers with a contract outcome while one POST is in flight", async () => {
  const auth = record(9101)
  // Claim slower than the runner's 2500ms lock wait budget: the second caller cannot wait it out.
  const f = fixture(auth, { claimDelay: 3200 })
  const plugin = await build(auth, f)
  const first = plugin.auth.checkin(() => auth, {}, {})
  await sleep(150)
  const second = await plugin.auth.checkin(() => auth, {}, {})
  const winner = await first
  assert.equal(f.calls.posts, 1)
  assert.equal(winner.outcome, "claimed")
  assert.ok(VALID.includes(second?.outcome), `second caller must carry a contract outcome, got ${JSON.stringify(second)}`)
  assert.equal(typeof second.message, "string")
  assert.ok(second.message.length > 0)
  // Once the winner's ledger is committed the same hook reports done without another POST.
  const after = await plugin.auth.checkin(() => auth, {}, {})
  assert.equal(after.outcome, "done")
  assert.equal(f.calls.posts, 1)
})

test("r4 disabling autoCheckin stops the loop even when the pinned account scope changed", async () => {
  const auth = record(9102)
  const f = fixture(auth)
  writeFileSync(join(f.directory, "plugin-auth.json"), JSON.stringify({ omniai: auth, "omniai#slotA": auth }), "utf8")
  await build(auth, f, { autoCheckin: true, checkinAccount: "omniai#slotA" })
  const loops = globalThis["__magpieOmniaiCheckinLoops"]
  assert.ok(loops instanceof Map && loops.size > 0)
  // Same edit disables the feature and clears the pinned account.
  await build(auth, f, { autoCheckin: false })
  const dirKey = workDir(f.directory)
  const alive = [...loops.values()].filter((handle) => handle?.directory === dirKey)
  assert.deepEqual(alive.map((handle) => handle.scope), [])
})

test("r4 a synchronously throwing getAuth never rejects the checkin hook", async () => {
  const auth = record(9103)
  const f = fixture(auth)
  const plugin = await build(auth, f)
  const boom = () => { throw Object.assign(new Error("ambiguous"), { code: "account_ambiguous" }) }
  const out = await plugin.auth.checkin(boom, {}, {})
  assert.ok(VALID.includes(out?.outcome), `expected a contract outcome, got ${JSON.stringify(out)}`)
  assert.equal(typeof out.message, "string")
  // usage already tolerates the same getter shape; both paths must agree.
  const usage = await plugin.auth.usage(boom, {}, {})
  assert.ok(Array.isArray(usage.windows))
  assert.equal(f.calls.posts, 0)
})

test("r4 vendor status failure reasons reach the host instead of a bare outcome", async () => {
  const auth = record(9104)
  const f = fixture(auth, {
    statusImpl: () => json({ code: "CHECKIN_DISABLED", message: "签到活动维护中，预计 2 小时后恢复" }),
  })
  const plugin = await build(auth, f)
  const out = await plugin.auth.checkin(() => auth, {}, {})
  assert.equal(out.outcome, "inactive")
  assert.equal(typeof out.message, "string")
  assert.match(out.message, /维护/)
  assert.equal(f.calls.posts, 0)
})

test("r4 the checkin tool marks an in-flight claim ambiguous rather than a plain failure", async () => {
  const auth = record(9105)
  const f = fixture(auth, { claimDelay: 3200 })
  const plugin = await build(auth, f)
  const winner = plugin.auth.checkin(() => auth, {}, {})
  await sleep(150)
  const out = await plugin._internal.tools.omniai_checkin.execute({}, { directory: f.directory })
  assert.equal(out.ok, false)
  assert.equal(out.ambiguous, true, `in-flight claim must be ambiguous, got ${JSON.stringify(out)}`)
  assert.equal(typeof out.message, "string")
  assert.equal((await winner).outcome, "claimed")
  assert.equal(f.calls.posts, 1)
})