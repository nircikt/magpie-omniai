// Round-4 usage/session regressions: the usage path must adopt the rotated sidecar ticket
// for the credential's真实 host slot even when the host supplies no account scope, exactly
// like the checkin scheduler does. Sending a revoked old access upstream loses the
// subscription/balance windows and burns risk-control budget.
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OmniAIPlugin } from "../index.mjs"
import { createSessionStore } from "../src/session-store.mjs"
import { resetSessionManager } from "../src/session-manager.mjs"
import { stopAutoCheckin } from "../src/scheduler.mjs"

const dirs = []
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "omniai-audit5-usage-")); dirs.push(dir); return dir }
after(() => {
  stopAutoCheckin()
  resetSessionManager()
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true })
    assert.equal(existsSync(dir), false)
  }
})
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const mkJwt = (uid, tag) => `${b64({ alg: "HS256" })}.${b64({ exp: Math.floor(Date.now() / 1000) + 86400, uid, tag })}.fixture`
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

test("r4 usage adopts the rotated sidecar session for the credential's own slot without a host scope", async () => {
  const directory = temp()
  const slot = "omniai#slot96"
  const oldAccess = mkJwt(9601, "old")
  const newAccess = mkJwt(9601, "new")
  const host = {
    type: "oauth", key: "fixture-r4-9601", access: oldAccess, refresh: "fixture-refresh-old",
    expires: Date.now() + 86_400_000, accountId: "fixture-9601@example.invalid",
    metadata: { uid: 9601, email: "fixture-9601@example.invalid" },
  }
  writeFileSync(join(directory, "plugin-auth.json"), JSON.stringify({ [slot]: host }), "utf8")
  // A different process already consumed the one-time refresh ticket.
  const store = createSessionStore({ directory })
  assert.equal(store.write(slot, { ...host, access: newAccess, refresh: "fixture-refresh-new", expires: host.expires }, host), true)

  const seen = []
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    const bearer = String(init.headers?.authorization ?? init.headers?.Authorization ?? "")
    if (target.includes("/v1/usage")) return json({ code: 0, data: { balance: 12.5, quota: 100, used: 20 } })
    if (target.includes("subscription")) {
      seen.push(bearer.includes(newAccess) ? "new" : bearer.includes(oldAccess) ? "old" : "none")
      if (!bearer.includes(newAccess)) return json({ code: "AUTH_UNAUTHORIZED", message: "token revoked" })
      return json({ code: 0, data: { plan: "pro", windows: [] } })
    }
    if (target.includes("/me")) {
      if (!bearer.includes(newAccess)) return json({ code: "AUTH_UNAUTHORIZED", message: "token revoked" })
      return json({ code: 0, data: { id: 9601, email: "fixture-9601@example.invalid", balance: 12.5 } })
    }
    return json({ code: 0, data: {} })
  }
  const plugin = await OmniAIPlugin({ directory, getAuth: async () => host }, { fetch: fetchImpl, checkinDirectory: directory })
  plugin._internal.resetUsageCache()
  const out = await plugin.auth.usage(() => host, {}, {})
  assert.ok(!seen.includes("old"), `revoked access must not be sent upstream, saw ${JSON.stringify(seen)}`)
  assert.ok(!out?.error, `usage must not report an error: ${JSON.stringify(out)}`)
  assert.notEqual(out?.degraded, true, `rotated sidecar session must be adopted: ${JSON.stringify(out)}`)
})