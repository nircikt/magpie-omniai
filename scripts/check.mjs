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
// 目标版本单一真源在 package.json；verify-release.mjs 由它推导 tag，不硬编码版本号。
const TARGET_VERSION = pkg.version

check(pkg.type === "module", "package.json type=module")
check(pkg.version === TARGET_VERSION, `package.json 版本 = ${TARGET_VERSION}（实际 ${pkg.version}）`)
check(!!pkg.main && pkg.main === pkg.exports, "main 与 exports 指向同一入口")
check(!!pkg.magpie?.name, "magpie.name 存在（显示名）")
check(!!pkg.magpie?.providers && Object.keys(pkg.magpie.providers).length === 1, "magpie.providers 恰好一个 provider")
check((pkg.engines?.node ?? "") !== "", "engines.node 已声明")
check(/^[a-z0-9@/._-]+$/.test(pkg.name), "package name 是 ASCII slug")

// 打包清单：只放运行所需（入口 + src + 清单 + 文档），测试与发布脚本不入包
const shipped = Array.isArray(pkg.files) ? pkg.files : []
check(shipped.includes("index.mjs"), "files 含运行入口 index.mjs")
check(shipped.includes("src"), "files 含 src（运行所需源码）")
check(shipped.includes("package.json"), "files 含 package.json（版本/显示名单一真源）")
check(shipped.includes("README.md") && shipped.includes("CHANGELOG.md"), "files 含 README.md + CHANGELOG.md")
check(!shipped.some((f) => f === "tests" || f.startsWith("tests/")), "files 不含 tests（测试不入包）")
check(!shipped.some((f) => f === "scripts" || f.startsWith("scripts/")), "files 不含 scripts（check 与发布工具不入包）")
check(!shipped.some((f) => /verify-release/.test(f)), "files 不含 verify-release（发布工具不入包）")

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
  check(declared?.npm === "@ai-sdk/openai", `config 声明 npm=@ai-sdk/openai（Responses 路由，实际 ${declared?.npm}）`)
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

  // 0.4.0：不返回 tool 钩子 —— magpie 不会为本插件开 MCP server，agent 看不到 omniai_* 工具。
  check(hooks.tool === undefined, "不暴露 tool 钩子（无 MCP 工具）")
  // 工具实现仍在包内，只给 provider 面板用；形状仍是 { description, args, execute }。
  const toolBag = hooks._internal?.tools ?? null
  const toolNames = Object.keys(toolBag ?? {})
  const runnable = toolNames.filter((k) => typeof toolBag[k]?.execute === "function" || typeof toolBag[k]?.run === "function")
  check(!!toolBag && typeof toolBag === "object" && toolNames.length >= 1, `面板内部工具表存在（实际 ${toolNames.join(",") || "无"}）`)
  check(toolNames.length > 0 && runnable.length === toolNames.length, `每个内部工具都有可执行入口（${runnable.length}/${toolNames.length}）`)

  // 原生签到钩子：站点账号登录后在宿主侧自动签到（纯 Key 登录按契约返回 ineligible）
  check(typeof hooks.auth?.checkin === "function", "auth.checkin 钩子存在（自动签到）")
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

  // HTTP 200 + 首帧 event:error：0.2.0 的无阻塞出口 —— 响应头立即返回，错误在流内
  // controller.error() 结束；绝不把错误帧当正文吐给宿主。
  const sseErr = "event: error\ndata: {\"error\":{\"type\":\"rate_limit_error\",\"code\":\"USAGE_LIMIT_EXCEEDED\",\"message\":\"quota\"}}\n\n"
  const r5 = mkRelay(async () => new Response(sseErr, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const out5 = await r5("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  check(out5.status === 200 && (out5.headers.get("content-type") ?? "").includes("event-stream"), `SSE 错误帧不阻塞首响（实际 ${out5.status}）`)
  let leaked = ""
  let streamErr = null
  try { leaked = await out5.text() } catch (error) { streamErr = String(error?.message ?? error) }
  check(!!streamErr && !leaked.includes("USAGE_LIMIT_EXCEEDED"), `SSE 错误帧走流内 error 且不泄正文（err=${streamErr ?? "无"} leaked=${JSON.stringify(leaked.slice(0, 40))}）`)

  // CRLF 分帧：慢流/CRLF 帧不能被当成空闲超时，正文照常透传
  const sseCrlf = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\r\n\r\ndata: [DONE]\r\n\r\n"
  const rCrlf = mkRelay(async () => new Response(sseCrlf, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const outCrlf = await rCrlf("https://sub.omniai.cc/v1/responses", { method: "POST", body: "{}" })
  const crlfText = await outCrlf.text().catch((error) => `ERR:${error?.message ?? error}`)
  check(outCrlf.status === 200 && crlfText.includes("hi"), `CRLF 分帧正常透传（实际 ${outCrlf.status}/${crlfText.slice(0, 40)}）`)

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

// ---------- 5. 交付物 / 文档 / CI 门禁（全部动态发现，不硬编码条目数）----------
const statOf = (rel) => { try { return statSync(join(root, rel)) } catch { return null } }
const hasFile = (rel) => !!statOf(rel)?.isFile()

// 打包清单里写的每一项都必须真的存在（防止 files 指向已删文件）
for (const f of shipped) check(!!statOf(f), `files 条目存在：${f}`)

// 0.2.0 新增运行模块
const srcNames = readdirSync(join(root, "src"))
check(srcNames.includes("usage-key.mjs"), "src/usage-key.mjs 存在（纯 Key /v1/usage 额度）")
const checkinFiles = srcNames.filter((n) => n.endsWith(".mjs") && /checkin/i.test(n))
check(checkinFiles.length >= 1, `src 下有 checkin 模块（实际 ${checkinFiles.join(",") || "无"}）`)
check(srcNames.includes("credstore.mjs"), "src/credstore.mjs 存在（tool 凭据 plugin-auth.json 只读兜底）")
check(srcNames.includes("tools.mjs"), "src/tools.mjs 存在（面板内部工具，不再暴露给 agent）")
check(srcNames.includes("session.mjs"), "src/session.mjs 存在（JWT 续期/合并写回）")
for (const name of ["browser-session.mjs", "leveldb.mjs", "scheduler.mjs"]) {
  check(srcNames.includes(name), `src/${name} 存在（会话导入与每日调度模块）`)
}
const oauthMethod = (hooks?.auth?.methods ?? []).find((m) => m.type === "oauth")
check(!!oauthMethod, "auth.methods 含浏览器会话导入（type=oauth）")
if (oauthMethod) {
  const initKey = Object.keys(oauthMethod).find((k) => typeof oauthMethod[k] === "function")
  check(!!initKey, "oauth 方式自带即时 init 函数")
  if (initKey) {
    let flow, flowError
    try { flow = await oauthMethod[initKey]() } catch (error) { flowError = error }
    check(!flowError, `oauth init 不联网不抛错（${flowError?.message ?? "无错"}）`)
    check(flow?.method === "auto" && typeof flow?.callback === "function", "oauth 走 auto 流程且提供 callback")
  }
}
check(pkg.magpie?.options?.autoCheckin === false, "magpie.options.autoCheckin 是 JSON 布尔默认值 false（不是 schema）")

// 测试：glob 动态发现，新增测试文件自动纳入，文档里不数条目
const testDir = join(root, "tests")
const testFiles = readdirSync(testDir).filter((n) => n.endsWith(".test.mjs"))
check(testFiles.length >= 1, `tests 动态发现 ${testFiles.length} 个 *.test.mjs`)
check(pkg.scripts?.test === "node --test tests/*.test.mjs", `scripts.test 用 glob（实际 ${pkg.scripts?.test}）`)
check(!/tests\/[A-Za-z0-9._-]+\.test\.mjs/.test(pkg.scripts?.test ?? ""), "scripts.test 不硬编码测试文件名")
const strays = readdirSync(testDir).filter((n) => n.endsWith(".mjs") && !n.endsWith(".test.mjs"))
check(strays.length === 0, `tests 下无 glob 漏跑的 .mjs（可疑：${strays.join(",") || "无"}）`)

// CRLF / LF 双分帧：文本扫描即可（SSE 行状态机必须两条都认）
const crlfTests = testFiles.filter((n) => /\\r\\n/.test(readFileSync(join(testDir, n), "utf8")))
check(crlfTests.length >= 1, `CRLF SSE 测试存在（命中 ${crlfTests.join(",") || "无"}）`)

// README：能力/限制必须与源码一致，过时说法与硬编码条目数一律挡在门外
const readme = readFileSync(join(root, "README.md"), "utf8")
const docs = [
  [/只走 Responses|Responses-only/i, "README 写明 Responses-only（chat/completions 已停用）"],
  [/\/v1\/usage/, "README 写明纯 Key 额度端点 /v1/usage"],
  [/auth\.checkin/, "README 写明 auth.checkin 自动签到"],
  [/ineligible/, "README 写明纯 Key 登录签到 ineligible"],
  [/CRLF/, "README 写明 SSE 兼容 CRLF 与 LF"],
  [/MCP/, "README 写明 MCP 工具已移除"],
  [/仅面板可用/, "README 写明包内工具仅供面板使用"],
  [/magpie plugin add[\s\S]{0,400}?plugin login[\s\S]{0,400}?provider on/, "README 写明 安装 → 登录 → provider on 顺序"],
  [/npm test/, "README 写 npm test"],
  [/npm run check/, "README 写 npm run check"],
  [/verify-release\.mjs/, "README 写发布验证脚本"],
  [new RegExp(`\\b${TARGET_VERSION.replace(/\./g, "\\.")}\\b`), `README 标注当前版本 ${TARGET_VERSION}`],
  [/autoCheckin/, "README 写明自动调度开关"],
  [/omniai_redeem_history/, "README 写明兑换历史工具"],
]
for (const [re, label] of docs) check(re.test(readme), label)
check(!/没有免登录额度端点|无额度端点|纯 ?Key[^\n。]{0,24}读不到额度/.test(readme), "README 不含过时「纯 Key 无额度端点」说法")
check(!/同包 tools/.test(readme), "README 不再宣称同包 tools 对 agent 可用")
check(!/\b\d{2,4}\s*项/.test(readme), "README 不硬编码条目数（改为动态统计）")
check(!/全部功能(?:已)?完成|功能(?:已)?全部完成/.test(readme), "README 不宣称「全部功能完成」（未验证不写）")

// CI 门禁：Windows runner + Node 22/24 矩阵 + 两条命令 + UTF-8 控制台
const ciPath = join(root, ".github", "workflows", "ci.yml")
let ci = ""
try { ci = readFileSync(ciPath, "utf8") } catch { /* 下面 check 会报 */ }
check(!!ci, ".github/workflows/ci.yml 存在")
if (ci) {
  check(/windows-latest/.test(ci), "CI 用 Windows runner")
  check(/node:\s*\[[^\]]*\b22\b[^\]]*\b24\b[^\]]*\]/.test(ci), "CI 矩阵含 Node 22 与 24")
  check(/npm test/.test(ci) && /npm run check/.test(ci), "CI 跑 npm test + npm run check")
  check(/chcp 65001|PYTHONUTF8|utf-?8/i.test(ci), "CI 统一 UTF-8 环境")
}

// ---------- 6. 全源码扫描 ----------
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
  { re: /D:\\DSH/, label: "本机路径 D:\\DSH" },
  { re: /C:\\Users\\/, label: "本机路径 C:\\Users" },
  { re: /sk-[A-Za-z0-9]{20,}/, label: "疑似真 API key" },
  // 测试夹具需要 JWT 形状的假 token，且 tests 已不入包（files 不含 tests）：
  // JWT 字面量只对随包发布的源码禁，测试目录跳过这一条（真实 Key 仍然全禁）。
  { re: /eyJ[A-Za-z0-9_-]{20,}/, label: "疑似 JWT", shippedOnly: true },
]
for (const file of sourceFiles) {
  const text = readFileSync(file, "utf8")
  const inTests = /[\\/]tests[\\/]/.test(file)
  for (const rule of forbidden) {
    if (inTests && rule.shippedOnly) continue
    check(!rule.re.test(text), `${file.replace(root, ".")} 无 ${rule.label}`)
  }
}

// ---------- 7. 编码纪律 ----------
const TEXT_EXT = [".mjs", ".js", ".md", ".json", ".html", ".py", ".yml", ".yaml"]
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
  console.log(`\nFAIL（${problems.length} 项）：`)
  problems.forEach((x) => console.log("  ✗", x))
  process.exit(1)
}
// 条目数由本次运行的断言集合动态决定，文档与 README 不写死数字
console.log(`\n全部 ${ok.length} 项通过（${testFiles.length} 个测试文件，动态统计）。`)
