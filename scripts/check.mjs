// 发布前自检 —— 动态 import 真调用 + 运行时行为断言 + 全源码扫描
// 用法：node scripts/check.mjs   （退出码 0 = 全过）
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(fileURLToPath(import.meta.url)) + "/.."
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const problems = []
const ok = []
const check = (cond, label) => (cond ? ok : problems).push(label)
const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } })

// ---------- 1. manifest ----------
check(pkg.type === "module", "package.json type=module")
check(!!pkg.main && pkg.main === pkg.exports, "main 与 exports 指向同一入口")
check(!!pkg.magpie?.name, "magpie.name 存在（显示名）")
check(!!pkg.magpie?.providers && Object.keys(pkg.magpie.providers).length === 1, "magpie.providers 恰好一个 provider")
check((pkg.engines?.node ?? "") !== "", "engines.node 已声明")
check(/^[a-z0-9@/._-]+$/.test(pkg.name), "package name 是 ASCII slug")
check(Array.isArray(pkg.files) && pkg.files.includes("tests"), "V15 files 含 tests")
check(Array.isArray(pkg.files) && pkg.files.some((f) => f === "scripts" || f.startsWith("scripts/")), "V15 files 含 scripts")
check(!(pkg.files ?? []).some((f) => f.includes("verify-release")), "V15 发布工具不入包")

// ---------- 2. 图标 ----------
const icon = pkg.magpie?.icon ?? ""
if (icon.startsWith("data:image/svg+xml")) {
  let svg = ""
  try { svg = Buffer.from(icon.split(",")[1], "base64").toString("utf8") } catch { /* 留空 */ }
  check(svg.includes("<svg") && svg.includes("</svg>"), "SVG 图标可解码且闭合")
  const dq = (svg.match(/"/g) ?? []).length
  check(dq % 2 === 0, `SVG 引号成对（" 出现 ${dq} 次）`)
  check(!/[\w-]+="[^">]*'[^">]*"/.test(svg), "SVG 属性值无混用未转义引号")
} else {
  check(icon === "" || icon.startsWith("https://"), "图标是 https 或 data:image")
}

const pid = Object.keys(pkg.magpie.providers)[0]
const entryUrl = new URL(pkg.main ?? "./index.mjs", `file://${root}/`).href
const srcUrl = new URL("src/", entryUrl)

// ---------- 3. 工厂与钩子 ----------
let hooks = null
let factory = null
try {
  const mod = await import(entryUrl)
  const factories = Object.entries(mod).filter(([, v]) => typeof v === "function")
  check(factories.length === 1, `入口只导出一个工厂（发现 ${factories.length}）`)
  factory = factories[0][1]
  hooks = await factory({ client: {} }, { fetch: globalThis.fetch })
  check(typeof hooks.config === "function" && !!hooks.auth && typeof hooks.provider?.models === "function", "返回 config/auth/provider 钩子")
  check(hooks.auth?.provider === pid, "auth.provider 与 magpie.providers id 一致")
  check(hooks.provider?.id === pid, "provider.id 与 magpie.providers id 一致")

  const cfg = {}
  await hooks.config(cfg)
  const declared = cfg.provider?.[pid]
  check(!!declared && declared.api === "https://sub.omniai.cc/v1", "config 声明 api 基址")
  check(declared && typeof declared.models === "object", "config 声明 models 对象（站点目录需登录，允许为空）")
  for (const [id, m] of Object.entries(declared?.models ?? {})) {
    check(m.api?.id === id, `静态模型 ${id} api.id 与 key 一致`)
    check(typeof m.capabilities?.input?.image === "boolean", `静态模型 ${id} capabilities.input.image 是布尔`)
  }
  check(hooks.auth.methods?.length >= 2, "auth.methods 至少两种登录方式")
  const promptMethod = hooks.auth.methods.find((m) => m.type === "api" && Array.isArray(m.prompts))
  check(!!promptMethod, "站点账号登录自带 prompts（email/password）")

  // 未登录 loader：401 + expired
  const loader = await hooks.auth.loader(async () => null)
  const un = await loader.fetch("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  check(un.status === 401 && un.headers.get("x-magpie-sign-in") === "expired", "未登录 loader 显式 401 + expired")
  const unBody = await un.json().catch(() => ({}))
  check(unBody?.error?.code === "sign_in_required", "未登录业务码 sign_in_required")

  // 未登录 provider.models：允许为空对象（不编造模型）
  const pm = await hooks.provider.models({ ...(declared ?? {}) }, { auth: { type: "api", key: "" } })
  check(pm && typeof pm === "object", "provider.models 未登录返回对象")
} catch (error) {
  problems.push(`工厂/钩子断言失败：${error?.message ?? error}`)
}

// ---------- 4. 运行时行为（stub fetch，不联网）----------
try {
  const { createRelay } = await import(new URL("relay.mjs", srcUrl))
  const mkRelay = (impl) => createRelay({
    fetchImpl: impl,
    getAuth: async () => ({ type: "api", key: "k-check" }),
    tokenOf: (a) => a.key,
    baseURL: "https://sub.omniai.cc/v1",
    getHeaders: () => ({ "user-agent": "check/1.0" }),
  })

  // 连接失败 → 503 kept，且只发一次（POST 绝不重试）
  let calls = 0
  const r1 = mkRelay(async () => { calls++; throw new Error("ECONNRESET") })
  const out1 = await r1("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  check(out1.status === 503 && calls === 1 && out1.headers.get("x-magpie-sign-in") === "kept", `连接失败 503 kept 且单次（实际 ${out1.status}/${calls}）`)

  // 401 INVALID_API_KEY → 401 expired
  const r2 = mkRelay(async () => json({ code: "INVALID_API_KEY", message: "Invalid API key" }, 401))
  const out2 = await r2("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  check(out2.status === 401 && out2.headers.get("x-magpie-sign-in") === "expired", "无效 Key → 401 expired")

  // 200 JSON 错误信封（model_not_found）→ 404
  const r3 = mkRelay(async () => json({ error: { type: "invalid_request_error", code: "model_not_found", message: "Model x does not exist" } }))
  const out3 = await r3("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  check(out3.status === 404, `200 错误信封 → 404（实际 ${out3.status}）`)

  // 429 带 Retry-After
  const r4 = mkRelay(async () => json({ error: { code: "rate_limit_exceeded", message: "slow down" } }, 429, { "retry-after": "17" }))
  const out4 = await r4("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  check(out4.status === 429 && out4.headers.get("retry-after") === "17", "429 透传 Retry-After")

  // SSE 首帧 event:error（HTTP 200）→ 归一错误，不当正文
  const sseErr = "event: error\ndata: {\"error\":{\"type\":\"rate_limit_error\",\"code\":\"USAGE_LIMIT_EXCEEDED\",\"message\":\"quota\"}}\n\n"
  const r5 = mkRelay(async () => new Response(sseErr, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const out5 = await r5("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  check(out5.status === 429 && out5.headers.get("retry-after") === "60", `SSE 首帧错误 → 429 + retry-after（实际 ${out5.status}）`)

  // 正常 SSE 透传
  const sseOk = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n"
  const r6 = mkRelay(async () => new Response(sseOk, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const out6 = await r6("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  check(out6.status === 200 && out6.headers.get("content-type")?.includes("event-stream"), "正常 SSE 透传 200")
  await out6.text()

  // 已取消请求 → 499 零上游
  let abortedCalls = 0
  const r7 = mkRelay(async () => { abortedCalls++; return json({}) })
  const ctrl = new AbortController(); ctrl.abort()
  const out7 = await r7(new Request("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}", signal: ctrl.signal }))
  check(out7.status === 499 && abortedCalls === 0, "已取消请求 499 零上游")

  // 压缩头重包
  const r8 = mkRelay(async () => new Response('{"id":"x","choices":[]}', {
    status: 200, headers: { "content-type": "application/json", "content-encoding": "gzip", "content-length": "99" },
  }))
  const out8 = await r8("https://sub.omniai.cc/v1/chat/completions", { method: "POST", body: "{}" })
  check(out8.headers.get("content-encoding") === null && out8.headers.get("content-length") === null, "重包删压缩头")
  await out8.text()

  // tokenOf：key 优先、空串回退 access
  const { tokenOf } = await import(new URL("auth.mjs", srcUrl))
  check(tokenOf({ key: "K", access: "A" }) === "K" && tokenOf({ key: "", access: "A" }) === "A", "tokenOf key 优先且空串回退")

  // catalog：只打 hash、不泄 Key；过滤危险 id
  const { createCatalogReader, parseModelsPayload } = await import(new URL("catalog.mjs", srcUrl))
  const { modelEntry } = await import(new URL("provider.mjs", srcUrl))
  const logs = []
  const reader = createCatalogReader({
    fetchImpl: async () => new Response("boom", { status: 503 }),
    endpoint: "https://sub.omniai.cc/v1/models",
    parse: (j) => j,
    log: (m) => logs.push(m),
  })
  const probe = "sk-check-secret-token-value-0001"
  await reader.read(probe)
  check(!logs.join("\n").includes(probe), "catalog 日志不泄原始 Key")
  const parsed = parseModelsPayload({
    object: "list",
    data: [
      { id: "gpt-5.6-sol", display_name: "GPT-5.6 Sol", owned_by: "openai" },
      { id: "__proto__" },
      { id: "toString" },
      { id: "claude-sonnet-4-5" },
    ],
  }, modelEntry)
  check(Object.keys(parsed).length === 2 && Object.hasOwn(parsed, "gpt-5.6-sol"), "目录过滤原型名 id")
  check(parsed["gpt-5.6-sol"]?.toolcall === true && parsed["gpt-5.6-sol"]?.api?.id === "gpt-5.6-sol", "动态条目形状（toolcall + api.id）")

  // usage：上游永挂 → error 返回
  const slowFactory = await factory({ client: {} }, { fetch: () => new Promise(() => {}) })
  const usage = await slowFactory.auth.usage(async () => ({ type: "api", key: "k", access: "j", refresh: "r" }), {}, {})
  check(!!usage?.error && Array.isArray(usage.windows), "usage 上游挂死 → error 返回且 windows 是数组")

  // usage 窗口映射（纯函数）
  const { subscriptionWindows } = await import(new URL("omniai-api.mjs", srcUrl))
  const wins = subscriptionWindows([{
    subscription: { id: 1 },
    progress: {
      group_name: "Claude Pro",
      daily: { limit_usd: 10, used_usd: 2.5, remaining_usd: 7.5, percentage: 25, resets_at: "2026-12-14T00:00:00Z" },
    },
  }])
  check(wins.length === 1 && wins[0].used === 25 && wins[0].limit === 10 && wins[0].resetsAt, "订阅窗口映射（used=百分比/limit/重置）")
} catch (error) {
  problems.push(`运行时行为自检失败：${error?.message ?? error}`)
}

// ---------- 5. 全源码扫描 ----------
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage"])
const sourceFiles = []
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (!SKIP_DIRS.has(name)) walk(p) }
    else if (name.endsWith(".mjs")) sourceFiles.push(p)
  }
}
walk(root)
const forbidden = [
  [/D:\\DSH/, "本机路径 D:\\DSH"],
  [/C:\\Users\\/, "本机路径 C:\\Users"],
  [/sk-[A-Za-z0-9]{20,}/, "疑似真 API key"],
  [/eyJ[A-Za-z0-9_-]{20,}/, "疑似 JWT"],
]
for (const file of sourceFiles) {
  const text = readFileSync(file, "utf8")
  for (const [re, label] of forbidden) check(!re.test(text), `${file.replace(root, ".")} 无 ${label}`)
}

// ---------- 6. 编码纪律 ----------
const TEXT_EXT = [".mjs", ".js", ".md", ".json", ".html", ".py"]
const textFiles = []
function walkText(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (!SKIP_DIRS.has(name)) walkText(p) }
    else if (TEXT_EXT.some((e) => name.endsWith(e))) textFiles.push(p)
  }
}
walkText(root)
for (const file of textFiles) {
  const rel = file.replace(root, ".").replace(/\\/g, "/")
  const text = readFileSync(file, "utf8")
  check(!text.includes("\uFFFD"), `${rel} 无 U+FFFD`)
  const ctrl = text.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/)
  check(!ctrl, `${rel} 无控制字符`)
}

// ---------- 报告 ----------
console.log("PASS:")
ok.forEach((x) => console.log("  ✓", x))
if (problems.length) {
  console.log("\nFAIL:")
  problems.forEach((x) => console.log("  ✗", x))
  process.exit(1)
}
console.log(`\n全部 ${ok.length} 项通过。`)
