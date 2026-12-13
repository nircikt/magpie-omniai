// audit5-review —— 独立复审 review-r4-final 确证缺陷的回归门（第二轮复核 7 项）。
// 全部 import 真实源码；stub fetch / 内存流 / 临时目录，零外网、零宿主写回。
// 断言写「应有行为」：修复前跑红 = 缺陷复现，修复后转绿。
//   R4-1  redeem 三重身份镜像（uid+key+email vs email-only 同卡不得双 POST）。
//   R4-2  合法 UTF-8 BOM 请求体字节保真（TextDecoder 默认剥 BOM，须查 buf 前三字节）。
//   R4-3  超帽 SSE 数字码 401 / 帧尾 type:error 必须映射错误终止，不吞成 200。
//   R4-4  readBoundedText 挂体须 idle/total/signal 收尾并 cancel reader。
//   R4-6  accountKeyOf/emailKeyOf 空串 metadata 必须回退顶层 uid/accountId。
//   R4-7  损坏 state 重建不得抹掉其他账号（账本全账号还原 + 锁内 merge）。
//   R4-8  compact 脱敏裸 key/secret_key/token_value，key_list hasKey 仍真。
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRelay } from "../src/relay.mjs"
import { createTools } from "../src/tools.mjs"
import { readBoundedText, BODY_LIMIT } from "../src/omniai-api.mjs"
import {
  createCheckinRunner, accountKeyOf, emailKeyOf, statePath, ledgerPath,
  readState, appendLedger,
} from "../src/scheduler.mjs"
import * as schedulerNS from "../src/scheduler.mjs"
import { checkinStatus, claimCheckin } from "../src/checkin.mjs"
import { resetSessionManager } from "../src/session-manager.mjs"

const enc = new TextEncoder()
const dirs = []
const temp = () => { const d = mkdtempSync(join(tmpdir(), "omniai-a5-review-")); dirs.push(d); return d }
after(() => { resetSessionManager(); for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })
function watchdog(p, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`WATCHDOG: ${label} not settled in ${ms}ms`)), ms) })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

// ---------- relay  harness ----------
const KEY = "k-a5-review-fixture"
const URL_CHAT = "https://fixture.invalid/v1/responses"
const relayWith = (impl) => createRelay({ fetchImpl: impl, getAuth: async () => ({ key: KEY }), tokenOf: (a) => a.key, baseURL: "https://fixture.invalid", getHeaders: () => ({}) })
function streamOf(bytes, { chunk = 16 * 1024, onCancel, stalled = false } = {}) {
  let at = 0
  return new ReadableStream({
    pull(c) { if (stalled && at > 0) return; if (at >= bytes.length) { c.close(); return } const n = Math.min(chunk, bytes.length - at); c.enqueue(bytes.subarray(at, at + n)); at += n },
    cancel() { onCancel?.() },
  })
}
const sseRes = (text, opts = {}) => new Response(streamOf(enc.encode(text), opts), { status: 200, headers: { "content-type": "text/event-stream" } })
async function drain(res) { const r = res.body.getReader(); const parts = []; for (;;) { const { value, done } = await r.read(); if (done) break; parts.push(value) } return Buffer.concat(parts) }

// ===== R4-2：合法 BOM 请求体字节保真 =====
test("R4-2: BOM request body (EF BB BF 41) forwarded byte-faithful, not stripped to 41", { timeout: 8000 }, async () => {
  let captured = null
  const impl = async (_url, init) => { captured = init.body; return json({ ok: true }) }
  const res = await watchdog(relayWith(impl)(URL_CHAT, { method: "POST", body: Buffer.from([0xEF, 0xBB, 0xBF, 0x41]) }), 5000, "BOM headers")
  assert.equal(res.status, 200)
  const bytes = Buffer.isBuffer(captured) ? captured : Buffer.from(typeof captured === "string" ? captured : "")
  assert.deepEqual([...bytes.subarray(0, 4)], [0xEF, 0xBB, 0xBF, 0x41], `BOM 被剥：上游收到 ${[...bytes.subarray(0, 4)]}`)
})

// ===== R4-3：超帽 SSE 数字码 / 帧尾 type =====
test("R4-3a: 2MiB error frame with NUMERIC code 401 maps to 401 (not 502 stream_error)", { timeout: 30000 }, async () => {
  const frame = 'event: error\ndata: {"error":{"code":401,"message":"' + "x".repeat(2 * 1048576) + '"}}\n\n'
  let cancelled = false
  const res = await watchdog(relayWith(async () => sseRes(frame, { chunk: 524288, onCancel: () => { cancelled = true } }))(URL_CHAT, { method: "POST", body: "{}" }), 5000, "3a headers")
  let threw = null
  try { await watchdog(drain(res), 20000, "3a drain") } catch (e) { threw = e }
  assert.ok(threw, "数字码错误帧被吞成 200 正文")
  assert.equal(threw?.status, 401, `期望 401，实际 ${threw?.status}`)
  assert.equal(cancelled, true)
})

test("R4-3b: 2MiB frame with type:error at TAIL (no event line, no code) must terminate as error", { timeout: 30000 }, async () => {
  const frame = 'data: {"delta":"' + "x".repeat(2 * 1048576) + '","type":"error"}\n\n'
  const res = await watchdog(relayWith(async () => sseRes(frame, { chunk: 524288 }))(URL_CHAT, { method: "POST", body: "{}" }), 5000, "3b headers")
  let threw = null, drained = null
  try { drained = await watchdog(drain(res), 20000, "3b drain") } catch (e) { threw = e }
  assert.ok(threw, `帧尾 type:error 被吞：drain 完成 ${drained?.length} 字节 200 正文`)
  assert.ok(threw?.status >= 400, `期望映射错误，实际 ${threw?.status}`)
})

// ===== R4-4：readBoundedText 挂体收尾 =====
test("R4-4a: hung 200 body settles via idle/total watchdog and cancels the reader", { timeout: 8000 }, async () => {
  let cancelled = false, started = false
  const body = new ReadableStream({ pull(c) { if (!started) { started = true; c.enqueue(enc.encode("hi")); return } /* stall forever */ }, cancel() { cancelled = true } })
  const res = new Response(body, { status: 200 })
  let threw = null
  try { await watchdog(readBoundedText(res, BODY_LIMIT, { idleMs: 60, totalMs: 1000 }), 4000, "4a bounded") } catch (e) { threw = e }
  assert.ok(threw, "挂体永挂：readBoundedText 未在时限内 settle")
  assert.equal(threw?.status, 504, `期望 504 超时，实际 ${threw?.status}`)
  assert.equal(cancelled, true, "超时后必须 cancel 持有的 reader")
})

test("R4-4b: caller AbortSignal aborts readBoundedText and rethrows AbortError", { timeout: 8000 }, async () => {
  let cancelled = false, started = false
  const body = new ReadableStream({ pull(c) { if (!started) { started = true; c.enqueue(enc.encode("hi")); return } }, cancel() { cancelled = true } })
  const ctrl = new AbortController()
  const p = readBoundedText(new Response(body, { status: 200 }), BODY_LIMIT, { signal: ctrl.signal, idleMs: 5000, totalMs: 5000 })
  p.catch(() => {})
  await sleep(20)
  ctrl.abort()
  let threw = null
  try { await watchdog(p, 3000, "4b bounded") } catch (e) { threw = e }
  assert.ok(threw, "取消未收尾")
  assert.equal(threw?.name, "AbortError", `期望 AbortError，实际 ${threw?.name}`)
  assert.equal(cancelled, true)
})

test("R4-4c: oversize rejects even when upstream cancel never resolves", { timeout: 2000 }, async () => {
  let cancelled = false
  const body = new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(20)) },
    cancel() { cancelled = true; return new Promise(() => {}) },
  })
  await assert.rejects(watchdog(readBoundedText(new Response(body), 10), 500, "oversize cancellation"),
    (e) => e?.code === "response_too_large")
  assert.equal(cancelled, true)
})

test("R4-4d: tool abort cancels a body whose fetch ignores its signal", { timeout: 2000 }, async () => {
  let cancelled = false
  let readStarted
  const started = new Promise((resolve) => { readStarted = resolve })
  const tools = createTools({
    getAuth: async () => ({ key: "fixture-key", access: "fixture-access", expires: Date.now() + 300000 }),
    fetchImpl: async () => new Response(new ReadableStream({
      pull() { readStarted() },
      cancel() { cancelled = true },
    })),
  })
  const ctrl = new AbortController()
  const result = tools.omniai_points_summary.execute({}, { abort: ctrl.signal })
  result.catch(() => {})
  await started
  ctrl.abort()
  await assert.rejects(result, (error) => error?.name === "AbortError")
  await Promise.resolve()
  assert.equal(cancelled, true)
})

test("R4-4e: checkin body abort cancels reader even when fetch ignores signal", { timeout: 2000 }, async () => {
  let cancelled = false
  let readStarted
  const started = new Promise((resolve) => { readStarted = resolve })
  const ctrl = new AbortController()
  const result = checkinStatus(async () => new Response(new ReadableStream({
    pull() { readStarted() },
    cancel() { cancelled = true },
  })), "opaque-fixture-session", { signal: ctrl.signal })
  result.catch(() => {})
  await started
  ctrl.abort()
  await assert.rejects(result, (error) => error?.name === "AbortError")
  assert.equal(cancelled, true)
})

test("R4-4f: buffer-backed response uses byte limit, not UTF-16 character count", async () => {
  const text = "中".repeat(8)
  await assert.rejects(readBoundedText({ text: async () => text }, 20), (error) => error?.code === "response_too_large")
  assert.equal(await readBoundedText({ text: async () => text }, 24), text)
})

// ===== R4-6：身份空串回退 =====
test("R4-6: empty-string metadata.uid/email falls back to top-level uid/accountId", () => {
  assert.equal(accountKeyOf({ metadata: { uid: "" }, uid: "42", key: "k1" }), "uid:42")
  assert.equal(accountKeyOf({ metadata: { uid: "  " }, uid: "42" }), "uid:42")
  assert.equal(accountKeyOf({ metadata: { uid: "" }, uid: "42" }), accountKeyOf({ uid: "42" }))
  const e1 = emailKeyOf({ metadata: { email: "" }, accountId: "a@b.invalid" })
  const e2 = emailKeyOf({ accountId: "a@b.invalid" })
  assert.ok(e1 && e1.startsWith("email:"), `空串 email 未回退 accountId：${e1}`)
  assert.equal(e1, e2)
})

// ===== R4-7：损坏 state 全账号重建 =====
const DAY = "2026-12-13"
const NOW = Date.parse("2026-12-13T02:00:00+08:00")
const authOf = (uid) => ({ key: `fixture-rev-${uid}`, access: "audit-session", metadata: { uid } })
const noFetch = async () => { throw new Error("audit must not fetch directly") }
function mkRunner(directory, auth, fetchImpl) {
  return createCheckinRunner({ directory, now: () => NOW, fetchImpl, getAuth: async () => auth, jwtStillValid: () => true, status: checkinStatus, claim: claimCheckin })
}
test("R4-7: corrupt state rebuild preserves OTHER accounts' ledger-proven entries (no wipe, no re-POST)", { timeout: 8000 }, async () => {
  const directory = temp()
  const authA = authOf(7001), authB = authOf(7002)
  const acctA = accountKeyOf(authA), acctB = accountKeyOf(authB)
  appendLedger(ledgerPath(directory), { t: new Date(NOW).toISOString(), account: acctA, event: "claimed", day: DAY, credit: 5 })
  appendLedger(ledgerPath(directory), { t: new Date(NOW).toISOString(), account: acctB, event: "claimed", day: DAY, credit: 6 })
  writeFileSync(statePath(directory), "{corrupt json", "utf8")
  let posts = 0
  const fetchImpl = async (_u, init) => { if (init?.method === "POST") { posts++; return json({ code: 0, data: { amount: 1 } }) } return json({ code: 0, data: { enabled: true, checked_in: false, can_checkin: true } }) }
  const outA = await watchdog(mkRunner(directory, authA, fetchImpl).tick(), 4000, "7 A")
  assert.equal(outA.outcome, "done"); assert.equal(outA.recovered, true)
  const state = readState(statePath(directory))
  assert.equal(state[acctB]?.lastClaimDay, DAY, `其他账号 B 条目被抹掉：${JSON.stringify(state)}`)
  const outB = await watchdog(mkRunner(directory, authB, fetchImpl).tick(), 4000, "7 B")
  assert.equal(outB.skipped, "not_due")
  assert.equal(posts, 0, "全账号账本证据俱在，绝不应 POST")
  // rebuildStateFromLedger 直接还原全账号
  const base = schedulerNS.rebuildStateFromLedger(ledgerPath(directory), DAY, NOW)
  assert.equal(base[acctA]?.lastClaimDay, DAY); assert.equal(base[acctB]?.lastClaimDay, DAY)
})

// ===== R4-1：redeem 三重身份镜像 =====
test("R4-1: uid+key+email shape and email-only shape share ONE claim for the same card (one POST)", { timeout: 8000 }, async () => {
  const directory = temp()
  let posts = 0
  const fetchImpl = (_url, init) => { if (init?.method === "POST") { posts++; return json({ code: 500, message: "unknown" }) } return json({ code: 0, data: {} }) }
  const uidKeyEmail = { type: "api", key: "sk-rev-1", access: "jwt-rev", expires: Date.now() + 3600000, uid: "88", accountId: "rev@example.invalid", metadata: { uid: "88", email: "rev@example.invalid" } }
  const emailOnly = { type: "api", access: "jwt-rev2", expires: Date.now() + 3600000, accountId: "rev@example.invalid", metadata: { email: "rev@example.invalid" } }
  const toolsA = createTools({ fetchImpl, getAuth: () => uidKeyEmail })
  const toolsB = createTools({ fetchImpl, getAuth: () => emailOnly })
  const out1 = await toolsA.omniai_redeem.execute({ code: "REV-CARD", confirm: true }, { directory })
  assert.equal(out1.ambiguous, true)
  const out2 = await toolsB.omniai_redeem.execute({ code: "REV-CARD", confirm: true }, { directory })
  assert.equal(out2.ok, false)
  assert.equal(out2.do_not_retry, true)
  assert.equal(posts, 1, `email-only 形状未共享邮箱镜像 → 同卡双 POST（posts=${posts}）`)
})

// ===== R4-8：compact 脱敏 + key_list hasKey =====
test("R4-8: key_list hasKey stays true while plaintext key/secret_key/token_value are redacted", { timeout: 8000 }, async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/keys")) return json({ code: 0, data: [{ id: 7, name: "cli", key: "K1-SECRET", status: "active" }] })
    return json({ code: 0, data: { balance: 12, key: "K1-SECRET", secret_key: "SK-SECRET", token_value: "TV-SECRET", tokens: 99 } })
  }
  const tools = createTools({ fetchImpl, getAuth: async () => ({ type: "api", key: "sk-rev-2", access: "jwt-rev", expires: Date.now() + 3600000 }) })
  const keys = await tools.omniai_key_list.execute({}, {})
  assert.equal(keys.count, 1)
  assert.equal(keys.keys[0].hasKey, true, "key_list hasKey 被全局 compact 误剥")
  assert.equal(JSON.stringify(keys).includes("K1-SECRET"), false)
  const points = await tools.omniai_points_summary.execute({}, {})
  assert.equal(points.summary.tokens, 99)
  for (const value of ["K1-SECRET", "SK-SECRET", "TV-SECRET"]) {
    assert.equal(JSON.stringify(points).includes(value), false)
  }
})