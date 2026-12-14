// 0.4.1 直连路由回归：options.proxy 必须把 proxy 注入本插件所有 fetch（目录/中继/同包工具），
// 覆盖面板回环服务落在宿主 via.run 作用域外、仍走全局代理被站点地区封锁（403 region_unavailable）的洞。
import test from "node:test"
import assert from "node:assert/strict"
import { OmniAIPlugin } from "../index.mjs"

// 单测对宿主代理环境免疫（AA1）：存档并清空 *_PROXY，避免出口包装替换注入的 fetch。
const PROXY_KEYS = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy", "NODE_USE_ENV_PROXY"]
const saved = PROXY_KEYS.map((k) => [k, process.env[k]])
for (const k of PROXY_KEYS) delete process.env[k]
test.after(() => { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const MODELS = { object: "list", data: [{ id: "gpt-6.3-astra", object: "model", owned_by: "openai", type: "model" }] }

// 记录每次 fetch 的 init.proxy；按路径回 valid 信封。
function spy() {
  const calls = []
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), proxy: init.proxy, hasProxy: "proxy" in init })
    const u = new URL(String(url))
    if (u.pathname === "/v1/models") return json(MODELS)
    if (u.pathname === "/v1/responses") return json({ id: "resp_1", output: [{ type: "message", content: [{ type: "output_text", text: "好" }] }], usage: { input_tokens: 1, output_tokens: 1 } })
    return json({ code: 0, message: "success", data: {} })
  }
  return { calls, fetch }
}

const auth = (key) => ({ type: "api", key })

test("options.proxy=direct：目录 fetch 显式 proxy:''（Bun 直连）", async () => {
  const s = spy()
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: s.fetch, proxy: "direct" })
  plugin._internal.resetCatalogCache()
  const models = await plugin.provider.models({}, { auth: auth("sk-direct-catalog") })
  assert.ok(Object.keys(models).length >= 1)
  const hit = s.calls.find((c) => c.url.endsWith("/v1/models"))
  assert.ok(hit, "目录必须打 /v1/models")
  assert.equal(hit.proxy, "", "direct 必须注入空 proxy")
})

test("options.proxy=direct：同包工具（面板路径）fetch 同样 proxy:''", async () => {
  const s = spy()
  const plugin = await OmniAIPlugin({ client: {}, getAuth: async () => auth("sk-direct-tool") }, { fetch: s.fetch, proxy: "direct" })
  plugin._internal.resetCatalogCache()
  const out = await plugin._internal.tools.omniai_models.execute({}, { abort: new AbortController().signal })
  assert.equal(out.ok, true)
  const hit = s.calls.find((c) => c.url.endsWith("/v1/models"))
  assert.ok(hit)
  assert.equal(hit.proxy, "", "工具/面板路径必须与目录同口径直连")
})

test("options.proxy=direct：中继 fetch 同样 proxy:''", async () => {
  const s = spy()
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: s.fetch, proxy: "direct" })
  const loader = await plugin.auth.loader(async () => auth("sk-direct-relay"))
  const res = await loader.fetch("https://sub.omniai.cc/v1/responses", { method: "POST", body: JSON.stringify({ model: "gpt-6.3-astra", input: "hi" }) })
  assert.equal(res.status, 200)
  const hit = s.calls.find((c) => c.url.endsWith("/v1/responses"))
  assert.ok(hit)
  assert.equal(hit.proxy, "")
})

test("未设置 options.proxy：保持原行为，不注入 proxy 键", async () => {
  const s = spy()
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: s.fetch })
  plugin._internal.resetCatalogCache()
  await plugin.provider.models({}, { auth: auth("sk-default") })
  const hit = s.calls.find((c) => c.url.endsWith("/v1/models"))
  assert.ok(hit)
  assert.equal(hit.hasProxy, false, "未配置时不得改动 init（宿主代理路由照旧）")
})

test("options.proxy 为代理 URL：原样透传该 URL", async () => {
  const s = spy()
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: s.fetch, proxy: "http://127.0.0.1:7897" })
  plugin._internal.resetCatalogCache()
  await plugin.provider.models({}, { auth: auth("sk-url") })
  const hit = s.calls.find((c) => c.url.endsWith("/v1/models"))
  assert.ok(hit)
  assert.equal(hit.proxy, "http://127.0.0.1:7897")
})

test("options.proxy 空白串：等同未设置，不注入 proxy", async () => {
  const s = spy()
  const plugin = await OmniAIPlugin({ client: {} }, { fetch: s.fetch, proxy: "   " })
  plugin._internal.resetCatalogCache()
  await plugin.provider.models({}, { auth: auth("sk-blank") })
  const hit = s.calls.find((c) => c.url.endsWith("/v1/models"))
  assert.ok(hit)
  assert.equal(hit.hasProxy, false)
})