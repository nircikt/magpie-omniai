// 面板服务契约：闸序、白名单、写语义。全部直测真实 src/panel.mjs，零外网。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startCheckinPanel, uiPortOf } from "../src/panel.mjs"

const SLOT = "omniai#mmi9kd"
const TOKEN_FILE = "omniai-panel-token.json"

function fakeTools(overrides = {}) {
  const calls = []
  const status = {
    async execute(args) {
      calls.push(["status", args])
      return {
        ok: true,
        status: {
          outcome: "done", streak: 2, until: "2026-12-14T00:00:00+08:00",
          summary: {
            enabled: true, checkedIn: true, canCheckin: false, amount: 298, baseAmount: 288,
            tomorrowAmount: 308, streak: 2, monthCount: 3, monthTotal: 874, month: "2026-12",
            periodKey: "2026-12-13", nextResetAt: "2026-12-14T00:00:00+08:00",
            history: [{ date: "2026-12-12", amount: 288, at: "x" }, { date: "2026-12-13", amount: 298 }],
            email: "leak@example.com", key: "sk-leak", jwt: "eyJhbGciOi.aaaa.bbbb",
          },
          message: "今天已经签到过了",
        },
      }
    },
  }
  const checkin = {
    async execute(args) {
      calls.push(["checkin", args])
      return { ok: true, result: { outcome: "claimed", streak: 3, amount: 308, summary: { checkedIn: true, canCheckin: false, amount: 308, tomorrowAmount: 318 } } }
    },
  }
  const redeem = {
    async execute(args) {
      calls.push(["redeem", args])
      if (args.code === "AMBIG") return { ok: false, ambiguous: true, do_not_retry: true, message: "结果未知，请查历史" }
      return { ok: true, result: { type: "balance", amount: 100, balance: 2084 }, balance: 2084, concurrency: 5, errors: [{ stage: "x" }], degraded: true }
    },
  }
  const history = {
    async execute(args) {
      calls.push(["history", args])
      return { ok: true, page: args.page, page_size: args.page_size, count: 1, total: 1, history: [{ type: "balance", amount: 100, status: "used", created_at: "2026-12-13T10:00:00Z", code: "SECRET-CODE" }] }
    },
  }
  const tools = { omniai_checkin_status: status, omniai_checkin: checkin, omniai_redeem: redeem, omniai_redeem_history: history, ...overrides }
  return { tools, calls }
}

async function start(overrides, listAccounts) {
  const dir = mkdtempSync(join(tmpdir(), "omniai-panel-"))
  const { tools, calls } = fakeTools(overrides)
  const panel = await startCheckinPanel({
    port: 0, tools, storeDir: dir,
    listAccounts: listAccounts || (async () => [{ id: SLOT, label: "账号 mmi9kd" }]),
  })
  const token = JSON.parse(readFileSync(join(dir, TOKEN_FILE), "utf8")).token
  return { panel, token, calls, dir }
}
const base = (panel, extra = {}) => ({ origin: "http://localhost:" + panel.port, ...extra })
const H = (token) => ({ "x-omniai-ui-token": token, "content-type": "application/json" })

test("uiPortOf：空值默认 3500，非法值明确报错", () => {
  assert.equal(uiPortOf(undefined), 3500)
  assert.equal(uiPortOf(""), 3500)
  assert.equal(uiPortOf("3501"), 3501)
  assert.throws(() => uiPortOf("abc"))
  assert.throws(() => uiPortOf(70000))
})

test("闸序：Host/Origin/token 全部在业务之前，预检先于 token", async () => {
  const { panel, token, calls } = await start()
  try {
    const url = `http://127.0.0.1:${panel.port}/api/accounts`
    // Host 不匹配（伪造 Host 头）
    const badHost = await fetch(url, { headers: { host: "evil.example" } })
    assert.equal(badHost.status, 403)
    // 缺失 Origin：同源 GET 不带 Origin，token 闸仍是硬闸 → 无 token 403、带正确 token 200
    const noOrigin = await fetch(url)
    assert.equal(noOrigin.status, 403)
    const sameOrigin = await fetch(url, { headers: { "x-omniai-ui-token": token } })
    assert.equal(sameOrigin.status, 200)
    assert.equal(sameOrigin.headers.get("vary"), "Origin")
    // 预检不携带自定义 token 头，必须在 token 闸之前应答
    const preflight = await fetch(url, { method: "OPTIONS", headers: base(panel) })
    assert.equal(preflight.status, 204)
    assert.match(preflight.headers.get("access-control-allow-headers"), /x-omniai-ui-token/)
    // 错 token → 403
    const badToken = await fetch(url, { headers: base(panel, { "x-omniai-ui-token": "0".repeat(64) }) })
    assert.equal(badToken.status, 403)
    // 正确 token → 200 且账号是 opaque id（不回显存储键）
    const ok = await fetch(url, { headers: base(panel, { "x-omniai-ui-token": token }) })
    assert.equal(ok.status, 200)
    const body = await ok.json()
    assert.equal(body.accounts.length, 1)
    assert.notEqual(body.accounts[0].id, SLOT)
    assert.match(body.accounts[0].id, /^[a-f0-9]{16}$/)
    assert.equal(body.accounts[0].label, "账号 mmi9kd")
    assert.equal(calls.length, 0)
  } finally { await panel.close() }
})

test("status 白名单：只透出签到字段，邮箱/密钥/JWT 不出服务端", async () => {
  const { panel, token } = await start()
  try {
    const r = await fetch(`http://127.0.0.1:${panel.port}/api/status`, {
      method: "POST", headers: base(panel, H(token)),
      body: JSON.stringify({ account: (await (await fetch(`http://127.0.0.1:${panel.port}/api/accounts`, { headers: base(panel, { "x-omniai-ui-token": token }) })).json()).accounts[0].id }),
    })
    assert.equal(r.status, 200)
    const body = await r.json()
    assert.equal(body.ok, true)
    assert.equal(body.amount, 298)
    assert.equal(body.monthCount, 3)
    assert.equal(body.periodKey, "2026-12-13")
    assert.equal(body.history.length, 2)
    const raw = JSON.stringify(body)
    assert.ok(!raw.includes("leak@example.com"), "邮箱泄漏")
    assert.ok(!raw.includes("sk-leak"), "密钥泄漏")
    assert.ok(!raw.includes("eyJhbGciOi"), "JWT 泄漏")
    assert.ok(!raw.includes("leak"), "白名单外的字段泄漏")
  } finally { await panel.close() }
})

test("状态读取：20 秒内命中缓存，refresh:true 与写入后强制回源", async () => {
  const { panel, token, calls } = await start()
  try {
    const acct = (await (await fetch(`http://127.0.0.1:${panel.port}/api/accounts`, { headers: base(panel, { "x-omniai-ui-token": token }) })).json()).accounts[0].id
    const post = (body) => fetch(`http://127.0.0.1:${panel.port}/api/status`, { method: "POST", headers: base(panel, H(token)), body: JSON.stringify({ account: acct, ...body }) })
    const count = () => calls.filter(c => c[0] === "status").length
    const r1 = await post({})
    assert.equal(r1.status, 200)
    const body1 = await r1.json()
    assert.equal(count(), 1, "首次读取必须回源")
    const r2 = await post({})
    assert.equal(r2.status, 200)
    assert.equal((await r2.json()).amount, body1.amount)
    assert.equal(count(), 1, "20 秒内同账号应命中缓存，不再打上游")
    const r3 = await post({ refresh: true })
    assert.equal(r3.status, 200)
    assert.equal(count(), 2, "refresh:true 必须强制回源")
    const w = await fetch(`http://127.0.0.1:${panel.port}/api/checkin`, { method: "POST", headers: base(panel, H(token)), body: JSON.stringify({ account: acct }) })
    assert.equal(w.status, 200)
    await post({})
    assert.equal(count(), 3, "写入成功后缓存必须失效")
  } finally { await panel.close() }
})

test("写语义：checkin 只调一次工具；redeem 缺 confirm 不执行；超长卡密 400", async () => {
  const { panel, token, calls } = await start()
  try {
    const acct = (await (await fetch(`http://127.0.0.1:${panel.port}/api/accounts`, { headers: base(panel, { "x-omniai-ui-token": token }) })).json()).accounts[0].id
    const post = (path, body) => fetch(`http://127.0.0.1:${panel.port}${path}`, { method: "POST", headers: base(panel, H(token)), body: JSON.stringify({ account: acct, ...body }) })
    const noConfirm = await post("/api/redeem", { code: "CARD-1" })
    assert.equal(noConfirm.status, 200)
    assert.equal((await noConfirm.json()).needConfirm, true)
    assert.equal(calls.filter(c => c[0] === "redeem").length, 0)
    const tooLong = await post("/api/redeem", { code: "x".repeat(201), confirm: true })
    assert.equal(tooLong.status, 400)
    assert.equal(calls.filter(c => c[0] === "redeem").length, 0)
    const ok = await post("/api/redeem", { code: " CARD-2 ", confirm: true })
    const body = await ok.json()
    assert.equal(body.success, true)
    assert.equal(body.balance, 2084)
    assert.equal(body.degraded, true)
    assert.equal(body.errorCount, 1)
    const call = calls.find(c => c[0] === "redeem")
    assert.equal(call[1].code, "CARD-2", "卡密应 trim 后透传")
    assert.equal(call[1].confirm, true)
    const chk = await post("/api/checkin", {})
    assert.equal((await chk.json()).success, true)
    assert.equal(calls.filter(c => c[0] === "checkin").length, 1)
  } finally { await panel.close() }
})

test("ambiguous 写结果原样透传 do_not_retry，不伪装成功", async () => {
  const { panel, token } = await start()
  try {
    const acct = (await (await fetch(`http://127.0.0.1:${panel.port}/api/accounts`, { headers: base(panel, { "x-omniai-ui-token": token }) })).json()).accounts[0].id
    const r = await fetch(`http://127.0.0.1:${panel.port}/api/redeem`, { method: "POST", headers: base(panel, H(token)), body: JSON.stringify({ account: acct, code: "AMBIG", confirm: true }) })
    const body = await r.json()
    assert.equal(body.success, false)
    assert.equal(body.ambiguous, true)
    assert.equal(body.do_not_retry, true)
    assert.ok(!body.host_refresh)
  } finally { await panel.close() }
})

test("history 白名单：卡密字段不外泄；分页参数校验", async () => {
  const { panel, token } = await start()
  try {
    const acct = (await (await fetch(`http://127.0.0.1:${panel.port}/api/accounts`, { headers: base(panel, { "x-omniai-ui-token": token }) })).json()).accounts[0].id
    const post = (body) => fetch(`http://127.0.0.1:${panel.port}/api/history`, { method: "POST", headers: base(panel, H(token)), body: JSON.stringify({ account: acct, ...body }) })
    const bad = await post({ page: 0 })
    assert.equal(bad.status, 400)
    const ok = await post({ page: 1, page_size: 20 })
    const body = await ok.json()
    assert.equal(body.ok, true)
    assert.equal(body.history[0].type, "balance")
    assert.ok(!JSON.stringify(body).includes("SECRET-CODE"), "历史里的卡密字段泄漏")
    assert.equal(body.history[0].code, undefined)
  } finally { await panel.close() }
})

test("工具 SiteError → 保留状态码与语义码；非 4xx → 502", async () => {
  const boom = { async execute() { throw Object.assign(new Error("站点登录已过期"), { status: 401, code: "session_expired" }) } }
  const { panel, token } = await start({ omniai_checkin_status: boom })
  try {
    const acct = (await (await fetch(`http://127.0.0.1:${panel.port}/api/accounts`, { headers: base(panel, { "x-omniai-ui-token": token }) })).json()).accounts[0].id
    const r = await fetch(`http://127.0.0.1:${panel.port}/api/status`, { method: "POST", headers: base(panel, H(token)), body: JSON.stringify({ account: acct }) })
    assert.equal(r.status, 401)
    const body = await r.json()
    assert.equal(body.code, "session_expired")
    assert.match(body.message, /登录已过期/)
  } finally { await panel.close() }
})

test("账号列表损坏/不可读 → 503，不伪装未登录；未知 opaque id → 400", async () => {
  const { panel, token } = await start({}, async () => { throw new Error("boom") })
  try {
    const r = await fetch(`http://127.0.0.1:${panel.port}/api/accounts`, { headers: base(panel, { "x-omniai-ui-token": token }) })
    assert.equal(r.status, 503)
  } finally { await panel.close() }
  const second = await start()
  try {
    const r = await fetch(`http://127.0.0.1:${second.panel.port}/api/status`, { method: "POST", headers: base(second.panel, H(second.token)), body: JSON.stringify({ account: "deadbeefdeadbeef" }) })
    assert.equal(r.status, 400)
  } finally { await second.panel.close() }
})

test("页面：入口壳与回环页都带签到/兑换元素，CSP 允许回环连接", async () => {
  const { panel } = await start()
  try {
    const r = await fetch(`http://127.0.0.1:${panel.port}/`, { headers: { origin: "null" } })
    assert.equal(r.status, 200)
    const csp = r.headers.get("content-security-policy") || ""
    assert.match(csp, /frame-ancestors/)
    assert.match(csp, /connect-src http:\/\/127\.0\.0\.1:\*/)
    const html = await r.text()
    for (const id of ["checkin", "redeem", "cal", "history", "account"]) assert.ok(html.includes(`id="${id}"`), "缺少元素 " + id)
    assert.match(html, /每日签到/)
    assert.match(html, /兑换码/)
    assert.match(html, /兑换码区分大小写/)
    assert.match(html, /每个兑换码只能使用一次/)
    // 卡片里粘贴的卡密只经 ?code= 进兑换视图，页面填入后必须从地址栏清掉，且不自动提交
    assert.match(html, /var PRESET=/)
    assert.match(html, /history\.replaceState/)
    // 兑换码不再重复出现「标题 + 标签」两遍：section-head 之后直接是输入框（带 aria-label）
    assert.match(html, /aria-label="兑换码"/)
    assert.ok(!/<label>兑换码<input/.test(html), "不应再有重复的可见标签")
    // 收起必须是就地折叠：宿主给面板壳的 wails.localhost 地址一次性，history 回退会「拒绝连接」
    assert.match(html, /id="collapse"/)
    assert.match(html, /id="collapsed"/)
    assert.match(html, /setCollapsed/)
    assert.match(html, /postSize\(34\)/)
    // 回归：读取提示必须在成功路径被清掉，否则数据已渲染、文案还挂着「正在读取签到状态…」
    assert.match(html, /textContent='';\s*renderStatus\(r\)/)
    assert.ok(!/history\.back\(\)/.test(html), "不得用 history.back 收起")
    assert.match(html, /id="top">/, "顶部工具栏不能默认隐藏，否则收起按钮不可达")
    // 流畅性：内容就绪前不上报高度（避免卡片先缩后涨的抖动），合并到一帧、同值不重发
    assert.match(html, /var lastSize=0/)
    assert.match(html, /requestAnimationFrame/)
    assert.match(html, /if\(!ready&&!document\.body\.classList\.contains\('collapsed'\)\)return/)
    assert.ok(!/observe\(document\.body\);resize\(\)/.test(html), "首帧不应无条件上报高度")
  } finally { await panel.close() }
  // 桥接壳：兑换码只随导航进 redeem 视图，编码后拼接，不落地存储；必须有显式「兑换」按钮
  const shell = readFileSync(new URL("../ui/panel.js", import.meta.url), "utf8")
  assert.match(shell, /view=redeem&code=/)
  assert.match(shell, /encodeURIComponent/)
  assert.match(shell, /entry-redeem/)
  assert.ok(!/localStorage|sessionStorage/.test(shell), "壳不应落地兑换码")
  const shellHtml = readFileSync(new URL("../ui/panel.html", import.meta.url), "utf8")
  assert.match(shellHtml, /id="entry-redeem"[^>]*>兑换</)
  // 样式契约：hidden 必须压过 .grid/.cal 的 display，栅格列必须 minmax(0,1fr) 防溢出
  const css = readFileSync(new URL("../ui/panel.css", import.meta.url), "utf8")
  assert.match(css, /\[hidden\]\{display:none!important\}/)
  assert.equal(css.match(/minmax\(0,1fr\)/g).length, 3)
  assert.match(shellHtml, /class="entry-actions"/)
  assert.ok(!shellHtml.includes('class="lbl"'))
  assert.match(css, /row-gap:14px/)
  assert.match(css, /body\.entry\{padding/)
  assert.ok(!/^\.entry\{padding/m.test(css), "入口内边距必须写在 body.entry 上")
  assert.match(css, /height:34px;border-radius:4px/)
  assert.match(css, /--text:#18181b/)
  assert.match(css, /--primary:#27272a/)
})

test("面板缺少必需工具时启动即失败（契约闸）", async () => {
  const { tools } = fakeTools()
  await assert.rejects(() => startCheckinPanel({ port: 0, tools: { ...tools, omniai_redeem: undefined }, storeDir: mkdtempSync(join(tmpdir(), "omniai-panel-")), listAccounts: async () => [] }), /omniai_redeem/)
})
