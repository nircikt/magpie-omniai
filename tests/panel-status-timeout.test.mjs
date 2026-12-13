// 面板「正在读取签到状态…」永久卡死的回归锁。
//
// 现场（2026-12-13 23:00 用户截图 + netstat）：两条到 127.0.0.1:3500 的连接停在
// CLOSE_WAIT/FIN_WAIT_2，页面一直在「正在读取签到状态…」。服务端 await 的共享 job
// 用的是永不 abort 的信号、且没有任何 deadline，只要上游/账号锁慢一次，页面就再没有出口。
// 这里用一个永不 settle 的 status 工具把那条路径钉住：请求必须有界返回（超时 504），
// 且挂起任务不得毒化后续请求。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startCheckinPanel } from "../src/panel.mjs"

const TOKEN_FILE = "omniai-panel-token.json"
const SLOT = "omniai#slot-hang"

function harness(statusExecute) {
  const calls = []
  const status = {
    async execute(args, ctx) {
      calls.push(["status", args])
      return statusExecute(args, ctx, calls)
    },
  }
  const ok = { async execute() { return { ok: true, result: {} } } }
  const tools = {
    omniai_checkin_status: status,
    omniai_checkin: ok,
    omniai_redeem: ok,
    omniai_redeem_history: { async execute() { return { ok: true, page: 1, page_size: 20, count: 0, total: 0, history: [] } } },
  }
  return { tools, calls }
}

async function start(statusExecute) {
  const dir = mkdtempSync(join(tmpdir(), "omniai-panel-"))
  const { tools, calls } = harness(statusExecute)
  const panel = await startCheckinPanel({
    port: 0, tools, storeDir: dir,
    listAccounts: async () => [{ id: SLOT, label: "账号 mmi9kd" }],
  })
  const token = JSON.parse(readFileSync(join(dir, TOKEN_FILE), "utf8")).token
  const account = (await (await fetch(`http://127.0.0.1:${panel.port}/api/accounts`, { headers: { "x-omniai-ui-token": token } })).json()).accounts[0].id
  return { panel, token, account, calls, dir }
}

const postStatus = (panel, token, account, body = {}) => fetch(`http://127.0.0.1:${panel.port}/api/status`, {
  method: "POST",
  headers: { "x-omniai-ui-token": token, "content-type": "application/json", origin: `http://localhost:${panel.port}` },
  body: JSON.stringify({ account, ...body }),
  signal: AbortSignal.timeout(25_000),
})

test("上游永不返回时 status 必须有界失败（页面不再永久停在「正在读取签到状态…」）", { timeout: 90_000 }, async () => {
  const { panel, token, account } = await start(() => new Promise(() => {}))
  try {
    const t0 = Date.now()
    const res = await postStatus(panel, token, account)
    const elapsed = Date.now() - t0
    assert.equal(res.status, 504, "超时必须是 504（可诊断），不是 200 假绿也不是一直挂着")
    const body = await res.json()
    assert.match(String(body.message), /超时/)
    // 有界：必须在服务端 deadline（15s）附近返回，而不是等到客户端 25s 兜底
    assert.ok(elapsed < 22_000, `实际 ${elapsed}ms，超过服务端 deadline 上限`)
  } finally { await panel.close() }
})

test("挂起的共享 job 不毒化后续请求：第二次请求同样有界，且会重新发起上游任务", { timeout: 90_000 }, async () => {
  const { panel, token, account, calls } = await start(() => new Promise(() => {}))
  try {
    const first = await postStatus(panel, token, account)
    assert.equal(first.status, 504)
    assert.equal(calls.length, 1)
    const t0 = Date.now()
    const second = await postStatus(panel, token, account)
    const elapsed = Date.now() - t0
    assert.equal(second.status, 504)
    assert.equal(calls.length, 2, "挂起的 job 必须从 inflight 里撤掉，下一次请求要重新取数")
    assert.ok(elapsed < 22_000, `第二次等了 ${elapsed}ms`)
  } finally { await panel.close() }
})

test("上游正常时 status 仍按原语义返回，且超时改造不引入额外延迟", { timeout: 60_000 }, async () => {
  const { panel, token, account } = await start(async () => ({
    ok: true,
    status: { outcome: "done", summary: { enabled: true, checkedIn: true, canCheckin: false, amount: 298, baseAmount: 288, tomorrowAmount: 308, streak: 2, monthCount: 3, monthTotal: 874, month: "2026-12", periodKey: "2026-12-13", nextResetAt: "2026-12-14T00:00:00+08:00", history: [] } },
  }))
  try {
    const t0 = Date.now()
    const res = await postStatus(panel, token, account)
    const elapsed = Date.now() - t0
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.checkedIn, true)
    assert.equal(body.amount, 298)
    assert.ok(elapsed < 3_000, `正常路径被拖慢：${elapsed}ms`)
  } finally { await panel.close() }
})

test("history 同样有界：上游挂起时返回 504 而不是让页面一直转", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "omniai-panel-"))
  const tools = {
    omniai_checkin_status: { async execute() { return { ok: true, summary: { history: [] } } } },
    omniai_checkin: { async execute() { return { ok: true, result: {} } } },
    omniai_redeem: { async execute() { return { ok: true, result: {} } } },
    omniai_redeem_history: { async execute() { return new Promise(() => {}) } },
  }
  const panel = await startCheckinPanel({ port: 0, tools, storeDir: dir, listAccounts: async () => [{ id: SLOT, label: "账号 mmi9kd" }] })
  const token = JSON.parse(readFileSync(join(dir, TOKEN_FILE), "utf8")).token
  try {
    const accounts = await (await fetch(`http://127.0.0.1:${panel.port}/api/accounts`, { headers: { "x-omniai-ui-token": token } })).json()
    const t0 = Date.now()
    const res = await fetch(`http://127.0.0.1:${panel.port}/api/history`, {
      method: "POST",
      headers: { "x-omniai-ui-token": token, "content-type": "application/json", origin: `http://localhost:${panel.port}` },
      body: JSON.stringify({ account: accounts.accounts[0].id }),
      signal: AbortSignal.timeout(25_000),
    })
    const elapsed = Date.now() - t0
    assert.equal(res.status, 504)
    assert.ok(elapsed < 22_000, `history 等了 ${elapsed}ms`)
  } finally { await panel.close() }
})
