// Round-4 expiry regressions. `expires: 0` is the browser-import fallback, so freshness must
// fall back to the JWT payload exp instead of declaring an expired session usable. Both the
// usage path and the checkin runner must spend the available refresh ticket rather than
// sending a dead token upstream / stalling in a session_unusable backoff forever.
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OmniAIPlugin } from "../index.mjs"
import { jwtUsable, jwtExpiresMs } from "../src/auth.mjs"
import { createCheckinRunner, stopAutoCheckin } from "../src/scheduler.mjs"
import { createSessionManager, resetSessionManager } from "../src/session-manager.mjs"
import { checkinStatus, claimCheckin, jwtStillValid } from "../src/checkin.mjs"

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
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const token = (uid, offsetSeconds) => `${b64({ alg: "HS256" })}.${b64({ exp: Math.floor(Date.now() / 1000) + offsetSeconds, uid })}.fixture`
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

test("r4 jwtUsable falls back to the payload exp when the record carries no expires", () => {
  const dead = token(9801, -7200)
  const live = token(9801, 86400)
  assert.ok(jwtExpiresMs(dead) > 0)
  assert.equal(jwtUsable({ access: dead, expires: 0 }), false)
  assert.equal(jwtUsable({ access: dead }), false)
  assert.equal(jwtUsable({ access: live, expires: 0 }), true)
  // Opaque (non-JWT) access tokens keep the previous behaviour: no exp evidence, still usable.
  assert.equal(jwtUsable({ access: "opaque-fixture-session", expires: 0 }), true)
  // An explicit host expiry stays authoritative in both directions.
  assert.equal(jwtUsable({ access: live, expires: Date.now() + 1000 }), false)
  assert.equal(jwtUsable({ access: dead, expires: Date.now() + 86400000 }), true)
})

test("r4 usage refreshes an expired session instead of sending the dead token", async () => {
  const directory = temp("omniai-audit5-expiry-usage-")
  const dead = token(9802, -7200)
  const live = token(9802, 86400)
  const host = { type: "oauth", key: "fixture-r4-9802", access: dead, refresh: "fixture-refresh-9802", expires: 0, metadata: { uid: 9802, email: "fixture-9802@example.invalid" } }
  writeFileSync(join(directory, "plugin-auth.json"), JSON.stringify({ omniai: host }), "utf8")
  const seen = []
  let refreshes = 0
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    const bearer = String(init.headers?.authorization ?? init.headers?.Authorization ?? "")
    if (target.includes("/refresh")) { refreshes++; return json({ code: 0, data: { access_token: live, refresh_token: "rt-97-new", expires_in: 86400 } }) }
    if (target.includes("/v1/usage")) return json({ code: 0, data: { balance: 3, quota: 10, used: 1 } })
    if (target.includes("subscription")) {
      seen.push(bearer.includes(live) ? "live" : bearer.includes(dead) ? "dead" : "none")
      if (!bearer.includes(live)) return json({ code: "AUTH_UNAUTHORIZED", message: "token expired" })
      return json({ code: 0, data: { plan: "pro", windows: [] } })
    }
    if (target.includes("/me")) {
      if (!bearer.includes(live)) return json({ code: "AUTH_UNAUTHORIZED", message: "token expired" })
      return json({ code: 0, data: { id: 9802, email: "fixture-9802@example.invalid", balance: 3 } })
    }
    return json({ code: 0, data: {} })
  }
  const plugin = await OmniAIPlugin({ directory, getAuth: async () => host }, { fetch: fetchImpl, checkinDirectory: directory })
  plugin._internal.resetUsageCache()
  const out = await plugin.auth.usage(() => host, {}, {})
  assert.ok(!seen.includes("dead"), `expired token must not reach upstream: ${JSON.stringify(seen)}`)
  assert.ok(refreshes >= 1, "the available refresh ticket must be used")
  assert.ok(!out?.error, JSON.stringify(out))
  assert.notEqual(out?.degraded, true, JSON.stringify(out))
})

test("r4 the checkin runner refreshes an expired session and still claims the day", async () => {
  const directory = temp("omniai-audit5-expiry-checkin-")
  const dead = token(9803, -7200)
  const live = token(9803, 86400)
  const auth = { key: "fixture-r4-9803", access: dead, refresh: "fixture-refresh-9803", expires: 0, metadata: { uid: 9803 } }
  let refreshes = 0
  let posts = 0
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    if (target.includes("/refresh")) { refreshes++; return json({ code: 0, data: { access_token: live, refresh_token: "rt-97-new", expires_in: 86400 } }) }
    if (target.includes("/api/checkin/status")) return json({ code: 0, data: { checked_in: false, can_checkin: true, streak: 1, next_reset_at: "2026-12-14T00:00:00+08:00" } })
    if (target.includes("/api/checkin") && String(init.method ?? "GET").toUpperCase() === "POST") { posts++; return json({ code: 0, data: { amount: 288, streak: 2 } }) }
    return json({ code: 0, data: {} })
  }
  const manager = createSessionManager({ fetchImpl, directory, readAuth: async () => auth, persist: async () => true })
  const runner = createCheckinRunner({
    directory, getAuth: () => auth, fetchImpl, status: checkinStatus, claim: claimCheckin,
    jwtStillValid, session: { ensure: (record, opts) => manager.ensure(record, opts) },
  })
  const out = await runner.tick()
  assert.ok(refreshes >= 1, `refresh ticket must be spent, tick=${JSON.stringify(out)}`)
  assert.equal(posts, 1)
  assert.equal(out.outcome, "claimed")
})