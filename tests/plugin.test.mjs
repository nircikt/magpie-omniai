// 工厂与登录/额度行为 —— stub fetch，零联网
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OmniAIPlugin } from "../index.mjs"
import { pickKey, subscriptionWindows, listOf } from "../src/omniai-api.mjs"

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } })
const env = (data) => ({ code: 0, message: "success", data })

function router(routes) {
  return async (url, init = {}) => {
    const u = new URL(String(url))
    const key = `${init.method ?? "GET"} ${u.pathname}`
    const handler = routes[key] ?? routes[`* ${u.pathname}`]
    if (!handler) return json({ code: 404, message: `no route ${key}` }, 404)
    return handler(u, init)
  }
}

test("config 声明 provider 且不编造静态模型", async () => {
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: async () => json({}) })
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider.omniai.api, "https://sub.omniai.cc/v1")
  assert.equal(cfg.provider.omniai.name, "OmniAI")
  assert.deepEqual(cfg.provider.omniai.models, {})
})

test("config(null) 不抛（宿主可能给 null）", async () => {
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: async () => json({}) })
  await assert.doesNotReject(() => plugin.config(null))
})

test("未登录 loader 显式 401 + expired，不返回 {}（V4）", async () => {
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: async () => json({}) })
  const loader = await plugin.auth.loader(async () => null)
  const res = await loader.fetch("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  const body = await res.json()
  assert.equal(body.error.code, "sign_in_required")
})

test("邮箱+密码登录：自动取用现有 active Key 并带 JWT", async () => {
  const fetchImpl = router({
    "POST /api/v1/auth/login": () => json(env({
      access_token: "jwt-1", refresh_token: "ref-1", expires_in: 3600,
      user: { id: 7, email: "me@example.com" },
    })),
    "GET /api/v1/groups/available": () => json(env([{ id: 3, name: "Claude Pro", platform: "claude" }])),
    "GET /api/v1/keys": () => json(env([
      { id: 1, key: "sk-dead", status: "inactive", group_id: 3 },
      { id: 2, key: "sk-live-0123456789", status: "active", group_id: 3, name: "cli", quota: 20, quota_used: 5 },
    ])),
  })
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: fetchImpl })
  const method = plugin.auth.methods.find((m) => Array.isArray(m.prompts))
  const result = await method.authorize({ email: "me@example.com", password: "pw" })
  assert.equal(result.type, "success")                       // type 最后写
  assert.equal(result.key, "sk-live-0123456789")
  assert.equal(result.access, "jwt-1")
  assert.equal(result.refresh, "ref-1")
  assert.ok(Number.isFinite(result.expires) && result.expires > Date.now())
  assert.equal(result.accountId, "me@example.com")
  assert.equal(result.metadata.group, "Claude Pro")
  assert.equal(result.metadata.keyQuota, 20)
})

test("邮箱+密码登录：没有 Key 时按首个分组创建一个", async () => {
  let created = null
  const fetchImpl = router({
    "POST /api/v1/auth/login": () => json(env({ access_token: "jwt-2", user: { email: "a@b.c" } })),
    "GET /api/v1/groups/available": () => json(env([{ id: 9, name: "G9" }])),
    "GET /api/v1/keys": () => json(env([])),
    "POST /api/v1/keys": (_u, init) => {
      created = JSON.parse(init.body)
      return json(env({ id: 5, key: "sk-made-0000000000", name: created.name, group_id: created.group_id, status: "active" }))
    },
  })
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: fetchImpl })
  const method = plugin.auth.methods.find((m) => Array.isArray(m.prompts))
  const result = await method.authorize({ email: "a@b.c", password: "pw" })
  assert.equal(result.key, "sk-made-0000000000")
  assert.equal(created.group_id, 9)
  assert.equal(result.metadata.keyCreated, true)
})

test("两步验证账号：明确失败并提示改用 API Key", async () => {
  const fetchImpl = router({
    "POST /api/v1/auth/login": () => json(env({ requires_2fa: true, temp_token: "t" })),
  })
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: fetchImpl })
  const method = plugin.auth.methods.find((m) => Array.isArray(m.prompts))
  const result = await method.authorize({ email: "x@y.z", password: "pw" })
  assert.equal(result.type, "failed")
  assert.match(result.error, /两步验证|2FA/)
})

test("密码错误：返回 failed 而不是抛裸异常", async () => {
  const fetchImpl = router({
    "POST /api/v1/auth/login": () => json({ code: 401, message: "邮箱或密码错误" }, 401),
  })
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: fetchImpl })
  const method = plugin.auth.methods.find((m) => Array.isArray(m.prompts))
  const result = await method.authorize({ email: "x@y.z", password: "bad" })
  assert.equal(result.type, "failed")
  assert.match(result.error, /密码/)
})

test("usage：订阅窗口 + 余额窗口，used 是百分比数值", async () => {
  const fetchImpl = router({
    "GET /api/v1/subscriptions/progress": () => json(env([{
      subscription: { id: 1 },
      progress: { group_name: "Claude Pro", daily: { limit_usd: 10, used_usd: 2.5, remaining_usd: 7.5, percentage: 25, resets_at: "2026-12-14T00:00:00Z" } },
    }])),
    "GET /api/v1/auth/me": () => json(env({ email: "me@example.com", balance: 12.5 })),
  })
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: fetchImpl })
  plugin._internal.resetUsageCache()
  const out = await plugin.auth.usage(async () => ({ type: "api", key: "sk-x-0001", access: "jwt", expires: 0, metadata: { group: "Claude Pro", keyQuota: 20, keyQuotaUsed: 5 } }), {}, {})
  assert.ok(!out.error, JSON.stringify(out))
  const names = out.windows.map((w) => w.name)
  assert.ok(names.includes("Claude Pro 日额度"))
  assert.ok(names.includes("账户余额"))
  assert.ok(names.includes("Key 额度"))
  const daily = out.windows.find((w) => w.name === "Claude Pro 日额度")
  assert.equal(daily.used, 25)
  assert.equal(daily.limit, 10)
  assert.equal(daily.resetsAt, "2026-12-14T00:00:00Z")
  const bal = out.windows.find((w) => w.name === "账户余额")
  assert.equal(bal.balance, 12.5)
  assert.equal(bal.used, undefined)         // 钱包窗口不参与路由
})

test("usage：JWT 过期但有 refresh → 续期后读额度并按宿主形状 {path:{id},body} 写回", async () => {
  const sets = []
  const fetchImpl = router({
    "POST /api/v1/auth/refresh": () => json(env({ access_token: "jwt-new", refresh_token: "ref-2", expires_in: 3600 })),
    "GET /api/v1/subscriptions/progress": () => json(env([{ progress: { group_name: "G", daily: { limit_usd: 5, used_usd: 1, percentage: 20 } } }])),
    "GET /api/v1/auth/me": () => json(env({ balance: 1 })),
  })
  // 宿主实测：auth.set 只认 {path:{id},body}；裸对象静默丢弃（返回 {data:true} 但零写入）。
  const plugin = await OmniAIPlugin({ client: { auth: { set: async (v) => { sets.push(v); return { data: true } } } } }, { fetch: fetchImpl })
  plugin._internal.resetUsageCache()
  const out = await plugin.auth.usage(async () => ({ type: "api", key: "sk-x-0002", access: "old", expires: Date.now() - 1000, refresh: "ref-1" }), {}, {})
  assert.ok(!out.error, JSON.stringify(out))
  assert.ok(sets.length >= 1, "必须调用宿主 set 写回")
  assert.ok(sets[0].path && typeof sets[0].path.id === "string", "写回必须带 path.id（宿主 keyFor 映射槽位）")
  assert.equal(sets[0].body.access, "jwt-new")
  assert.equal(sets[0].body.key, "sk-x-0002")   // 写回不得丢 key
})

test("usage：纯 Key 登录（无 JWT）返回空窗口，不报错", async () => {
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: async () => json({}) })
  const out = await plugin.auth.usage(async () => ({ type: "api", key: "sk-only" }), {}, {})
  assert.deepEqual(out.windows, [])
  assert.equal(out.error, undefined)
})

test("refresh：JWT 续期成功合并字段；401 时返回 undefined 保留旧值", async () => {
  const okFetch = router({
    "POST /api/v1/auth/refresh": () => json(env({ access_token: "n", refresh_token: "r2", expires_in: 60 })),
  })
  const ok = await (await OmniAIPlugin({ client: {} }, { fetch: okFetch }))
    .auth.refresh({ type: "api", key: "k", refresh: "r" }, {})
  assert.equal(ok.access, "n")
  assert.equal(ok.refresh, "r2")
  assert.ok(ok.expires > Date.now())
  assert.equal(ok.type, undefined)            // refresh 返回值不能带 type:"success"

  const badFetch = router({
    "POST /api/v1/auth/refresh": () => json({ code: 401, message: "invalid token" }, 401),
  })
  const bad = await (await OmniAIPlugin({ client: {} }, { fetch: badFetch }))
    .auth.refresh({ type: "api", key: "k", refresh: "r" }, {})
  assert.equal(bad, undefined)
})

test("provider.models：带 Key 走 /v1/models 动态目录", async () => {
  const fetchImpl = router({
    "GET /v1/models": () => json({ object: "list", data: [
      { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5", owned_by: "anthropic" },
      { id: "gpt-5.6-sol", display_name: "GPT-5.6 Sol", owned_by: "openai" },
    ] }),
  })
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: fetchImpl })
  const models = await plugin.provider.models({}, { auth: { type: "api", key: "sk-live" } })
  assert.deepEqual(Object.keys(models).sort(), ["claude-sonnet-4-5", "gpt-5.6-sol"])
  assert.equal(models["claude-sonnet-4-5"].toolcall, true)
  assert.equal(models["claude-sonnet-4-5"].api.url, "https://sub.omniai.cc/v1")
})

test("pickKey：优先 active 且绑定分组", () => {
  const picked = pickKey([
    { key: "a", status: "inactive", group_id: 1 },
    { key: "b", status: "active" },
    { key: "c", status: "active", group_id: 2 },
  ])
  assert.equal(picked.key, "c")
  assert.equal(pickKey([]), null)
})

test("subscriptionWindows：畸形行跳过、百分比缺失时按 used/limit 推算", () => {
  const wins = subscriptionWindows([
    null,
    { progress: { weekly: { limit_usd: 20, used_usd: 5 } } },
    { progress: { monthly: { percentage: 130, limit_usd: 100, used_usd: 130 } } },
  ])
  assert.equal(wins.length, 2)
  assert.equal(wins[0].used, 25)
  assert.equal(wins[1].used, 100)     // 上限夹到 100
  assert.deepEqual(listOf({ items: [1] }), [1])
  assert.deepEqual(listOf(null), [])
})

test("pickKey：quota_exhausted / expired 一律不选（否则登录即 429/401）", () => {
  assert.equal(pickKey([{ key: "a", status: "quota_exhausted", group_id: 1 }]), null)
  assert.equal(pickKey([{ key: "b", status: "expired" }]), null)
  assert.equal(pickKey([{ key: "c", status: "inactive" }]), null)
  assert.equal(pickKey([{ key: "d" }])?.key, "d")      // 老记录没 status 才当可用
})

test("登录：读 Key 列表失败 → failed，且绝不创建新 Key（POST 不幂等）", async () => {
  let created = 0
  const fetchImpl = router({
    "POST /api/v1/auth/login": () => json(env({ access_token: "jwt-3", user: { email: "k@x.y" } })),
    "GET /api/v1/keys": () => json({ code: 500, message: "internal" }, 500),
    "POST /api/v1/keys": () => { created++; return json(env({ key: "sk-should-not-exist" })) },
  })
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: fetchImpl })
  const method = plugin.auth.methods.find((m) => Array.isArray(m.prompts))
  const result = await method.authorize({ email: "k@x.y", password: "pw" })
  assert.equal(result.type, "failed")
  assert.match(result.error, /未创建新 Key|读取 API Key 列表失败/)
  assert.equal(created, 0)
})

test("登录：expires_in 为 null 时不写 expires（防 0 触发续期风暴）", async () => {
  const fetchImpl = router({
    "POST /api/v1/auth/login": () => json(env({ access_token: "jwt-4", refresh_token: "r", expires_in: null, user: { email: "e@x.y" } })),
    "GET /api/v1/keys": () => json(env([{ key: "sk-key-null-expiry-0001", status: "active", group_id: 1 }])),
    "GET /api/v1/groups/available": () => json(env([{ id: 1, name: "G" }])),
  })
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: fetchImpl })
  const method = plugin.auth.methods.find((m) => Array.isArray(m.prompts))
  const result = await method.authorize({ email: "e@x.y", password: "pw" })
  assert.equal(result.type, "success")
  assert.equal(result.expires, undefined)
})

test("usage：percentage/balance 为 null 时不编造 0（0% 会被路由排到队首）", async () => {
  const fetchImpl = router({
    "GET /api/v1/subscriptions/progress": () => json(env([{ progress: { group_name: "G", daily: { limit_usd: null, used_usd: null, percentage: null } } }])),
    "GET /api/v1/auth/me": () => json(env({ balance: null })),
  })
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: fetchImpl })
  plugin._internal.resetUsageCache()
  const out = await plugin.auth.usage(async () => ({ type: "api", key: "sk-x-0005", access: "jwt", expires: 0 }), {}, {})
  assert.deepEqual(out.windows, [])
})

test("provider 声明 Responses API（@ai-sdk/openai），否则会打已停用的 /v1/chat/completions", async () => {
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: async () => json({}) })
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider.omniai.npm, "@ai-sdk/openai")
})

const TOOL_NAMES = [
  "omniai_usage", "omniai_models", "omniai_checkin_status", "omniai_checkin",
  "omniai_announcements", "omniai_redeem", "omniai_key_list", "omniai_key_update",
  "omniai_points_summary", "omniai_redeem_history",
]

test("包内工具表：不返回 tool 钩子（无 MCP），十个工具短名与 JSON Schema 仍齐全", async () => {
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: async () => json({}) })
  assert.equal(plugin.tool, undefined, "0.4.0 起不暴露 tool 钩子")
  assert.ok(plugin._internal.tools && typeof plugin._internal.tools === "object")
  assert.deepEqual(Object.keys(plugin._internal.tools).sort(), [...TOOL_NAMES].sort())
  for (const name of TOOL_NAMES) {
    const tool = plugin._internal.tools[name]
    assert.ok(tool.description && typeof tool.description === "string", name)
    assert.equal(tool.args.type, "object", name)
    assert.equal(tool.args.additionalProperties, false, name)
    assert.ok(tool.args.properties && typeof tool.args.properties === "object", name)
    assert.equal(typeof tool.execute, "function", name)
  }
  assert.equal(plugin._internal.tools.omniai_redeem.needConfirm, true)
  assert.equal(plugin._internal.tools.omniai_key_update.needConfirm, true)
  assert.deepEqual(plugin._internal.tools.omniai_redeem.args.required, ["code"])
})

async function rejectionOf(promise) {
  try { await promise } catch (error) { return error }
  assert.fail("expected rejection")
}

test("tool execute：Key 类读工具走网关，JWT 类工具纯 Key 返回 need_sign_in", async () => {
  const calls = []
  const fetchImpl = router({
    "GET /v1/usage": (_u, init) => {
      calls.push(["usage", init.headers.authorization])
      return json({ success: true, data: { balance: 12.5, today: { used: 1 } } })
    },
    "GET /v1/models": () => json({ object: "list", data: [{ id: "gpt-6-astra" }] }),
    "GET /api/v1/announcements": () => json(env([{ id: 1, title: "hi" }])),
    "GET /api/v1/referrals/summary": () => json(env({ points: 3 })),
  })
  const auth = { type: "api", key: "sk-tool-0001" }
  let current = auth
  const plugin = await OmniAIPlugin({ getAuth: async () => current }, { fetch: fetchImpl })
  plugin._internal.resetCatalogCache()
  const usage = await plugin._internal.tools.omniai_usage.execute({}, {})
  assert.deepEqual(usage, { ok: true, usage: { balance: 12.5, today: { used: 1 } } })
  const models = await plugin._internal.tools.omniai_models.execute({}, {})
  assert.deepEqual(models, { ok: true, count: 1, models: ["gpt-6-astra"] })
  assert.equal(calls[0][1], "Bearer sk-tool-0001")

  current = { type: "api", key: "sk-tool-0001", access: "jwt-tool", expires: Date.now() + 600_000 }
  const jwtPlugin = plugin
  const announcements = await jwtPlugin._internal.tools.omniai_announcements.execute({ limit: 5 }, {})
  assert.deepEqual(announcements, { ok: true, count: 1, announcements: [{ id: 1, title: "hi" }] })
  const points = await jwtPlugin._internal.tools.omniai_points_summary.execute({}, {})
  assert.deepEqual(points, { ok: true, summary: { points: 3 } })

  for (const name of ["omniai_checkin_status", "omniai_checkin", "omniai_redeem", "omniai_key_list", "omniai_key_update"]) {
    current = auth
    const err = await rejectionOf(plugin._internal.tools[name].execute(name === "omniai_redeem" ? { code: "X", confirm: true } : name === "omniai_key_update" ? { id: 1, name: "n" } : {}, {}))
    assert.equal(err.code, "need_sign_in", name)
  }
})

test("tool execute：写操作带确认标记，Key 列表脱敏，redeem/update 发正确方法与路径", async (t) => {
  const calls = []
  const fetchImpl = router({
    "GET /api/v1/keys": () => json(env([{ id: 7, name: "cli", key: "sk-plaintext-0009", status: "active" }])),
    "POST /api/v1/redeem": (_u, init) => { calls.push(["POST", "/api/v1/redeem", JSON.parse(init.body)]); return json(env({ ok: true })) },
    "GET /api/v1/auth/me": () => json(env({ balance: 12, concurrency: 3 })),
    "PUT /api/v1/keys/7": (_u, init) => { calls.push(["PUT", "/api/v1/keys/7", JSON.parse(init.body)]); return json(env({ ok: true })) },
  })
  const auth = { type: "api", key: "sk-tool-0002", access: "jwt-tool-2", expires: Date.now() + 600_000 }
  const plugin = await OmniAIPlugin({ getAuth: async () => auth }, { fetch: fetchImpl })
  // 持久 claim 隔离到临时目录：不污染真实工作目录，跨运行不互相拦截。
  const claimDir = mkdtempSync(join(tmpdir(), "omniai-plugin-test-"))
  t.after(() => { try { rmSync(claimDir, { recursive: true, force: true }) } catch { /* 已清 */ } })

  const keys = await plugin._internal.tools.omniai_key_list.execute({}, {})
  assert.equal(keys.count, 1)
  assert.equal(keys.keys[0].hasKey, true)
  assert.equal(JSON.stringify(keys).includes("sk-plaintext-0009"), false)

  assert.equal(plugin._internal.tools.omniai_redeem.needConfirm, true)
  const redeem = await plugin._internal.tools.omniai_redeem.execute({ code: "CARD-1", confirm: true }, { directory: claimDir })
  assert.deepEqual(redeem, { ok: true, result: {}, balance: 12, concurrency: 3 })
  assert.deepEqual(calls[0], ["POST", "/api/v1/redeem", { code: "CARD-1" }])

  assert.equal(plugin._internal.tools.omniai_key_update.needConfirm, true)
  // needConfirm 必须有真实闸门：未确认不得发出 PUT（第四轮 R4-T4 修复前此处无闸）。
  const unconfirmed = await plugin._internal.tools.omniai_key_update.execute({ id: 7, name: "renamed" }, {})
  assert.deepEqual(unconfirmed, { ok: false, needConfirm: true, message: "请明确 confirm:true 后再修改 Key" })
  assert.equal(calls.length, 1)
  const updated = await plugin._internal.tools.omniai_key_update.execute({ id: 7, name: "renamed", confirm: true }, {})
  assert.deepEqual(updated, { ok: true, result: { ok: true } })
  assert.deepEqual(calls[1], ["PUT", "/api/v1/keys/7", { name: "renamed" }])

  const bad = await rejectionOf(plugin._internal.tools.omniai_key_update.execute({ id: 7 }, {}))
  assert.equal(bad.code, "invalid_args")
})

