// provider 事实与模型工厂 —— 只放常量与条目形状，协议细节在 relay/auth
//
// 站点事实（2026-12-13 实测 + 源码核对 Wei-Shaw/sub2api）：
//   - 用户面 API：https://sub.omniai.cc/api/v1（JWT，信封 {code:0,message,data}）
//   - OpenAI 兼容网关：https://sub.omniai.cc/v1（Bearer sk-… 静态 Key）
//   - GET /v1/models 只回 {id,object,created,owned_by,type,display_name}，不含上下文/定价/模态
//     （backend/internal/handler/openai_models_handler.go:64-78）
//   - 注册需要邀请码（/api/v1/settings/public → registration_enabled=true, invitation_code_enabled=true）
import { createRequire } from "node:module"

export const PROVIDER = "omniai"
export const PROVIDER_NAME = "OmniAI"     // 只影响本插件显示名，不是 magpie 契约；改名与 package.json magpie.name 同步
export const SITE = "https://sub.omniai.cc"
export const BASE = `${SITE}/v1`
export const API = `${SITE}/api/v1`        // 用户面（JWT）
// 协议：站点 2026-12-13 起 **停用 /v1/chat/completions**，只留 Responses API。
//   实测（真 Key）：POST /v1/chat/completions → 400 {code:"chat_completions_disabled",
//   message:"本站已停用 /v1/chat/completions 接口，请改用 /v1/responses（Responses API）…"}
//                  POST /v1/responses → 200（非流式 JSON / stream:true 的 SSE 都通）
//                  POST /v1/messages  → 403 "This group does not allow /v1/messages dispatch"
//   所以 provider 必须声明 @ai-sdk/openai（SDK 打 {BASE}/responses），
//   用 @ai-sdk/openai-compatible 会打 {BASE}/chat/completions，全部 400。
export const SDK = "@ai-sdk/openai"
// 图标单一真源：package.json 的 magpie.icon（必须是合法 XML 的 SVG data URI）
export const ICON = createRequire(import.meta.url)("../package.json").magpie.icon

// capabilities.input/output 五类布尔；只写 {text:true} 会被 models.dev 投票误判
export const TEXT_ONLY = { text: true, image: false, audio: false, video: false, pdf: false }
const MULTIMODAL = { ...TEXT_ONLY, image: true }

// 静态兜底模型：站点的真实目录必须登录后才能读（/v1/models 401、/groups/available 401），
// 因此这里**不编造任何模型 id**——未登录时卡片显示 0 个模型，登录后由 /v1/models 动态填充。
// （D6：静态兜底只放确实存在的 id；编造的 id 被选中只会 404。）
export const MODEL_DEFS = []

// 上游 id 直接当对象键有原型污染风险（__proto__/constructor/toString 会改原型或覆盖方法）
const PROTO_KEYS = new Set(Object.getOwnPropertyNames(Object.prototype))
export function isSafeModelId(id) {
  const s = String(id ?? "").trim()
  if (!s || s.length > 160) return false
  if (PROTO_KEYS.has(s)) return false
  return /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(s)
}

// 能力家族表替掉脆弱正则。匹配按“更长、更具体的前缀优先”，避免 gpt-5 抢走 gpt-5-image。
// 每行只表达厂商/家族层面的已知事实；未知 id 一律保守：image=false、reasoning=false、toolcall=false。
// attachment 不与 image 同源：只有明确支持文件/PDF 输入的家族才打开，默认 false。
const BASE_FAMILIES = [
  // OpenAI GPT-6 / GPT-6.1：订阅侧多模态 + 推理 + 工具；这两条是 F7 的硬断言目标。
  { match: /^gpt-6\.1(?:\b|[-:_/])/i, image: true, reasoning: true, toolcall: true },
  { match: /^gpt-6(?:\b|[-:_/])/i, image: true, reasoning: true, toolcall: true },
  // GPT-5.x（含 gpt-5.1/5.2/5.4/5.6-sol 等）：多模态 + 推理 + 工具。
  { match: /^gpt-5(?:\b|[-._:/])/i, image: true, reasoning: true, toolcall: true },
  // GPT-4.1 / GPT-4o：多模态 + 工具，推理只在明确的 reasoning 变体上打开。
  { match: /^gpt-4\.1(?:\b|[-:_/])/i, image: true, toolcall: true },
  { match: /^gpt-4o(?:\b|[-:_/])/i, image: true, toolcall: true },
  // OpenAI o 系列推理模型：o1/o3/o4/o5（o3-mini 等同样计入）；图片只给 o3/o4/o5 的多模态变体，
  // 这里保守起见按家族只开 reasoning + toolcall，image 交给更具体的 vision 标签族。
  { match: /^o[1345](?:\b|[-:_/])/i, reasoning: true, toolcall: true },
  // Anthropic Claude：Opus/Sonnet/Haiku 4.x/3.x 均多模态；近期号段带推理与工具。
  { match: /^claude-/i, image: true, reasoning: true, toolcall: true },
  // Google Gemini：原生多模态 + 推理 + 工具（含 gemini-3-pro@001 这类带 @ 后缀的 id）。
  { match: /^gemini-/i, image: true, reasoning: true, toolcall: true },
  // xAI Grok：grok-4 / grok-3 及其 vision 变体按多模态 + 推理 + 工具覆盖。
  { match: /^grok-/i, image: true, reasoning: true, toolcall: true },
  // 明确带视觉/多模态标签的其它家族：只开 image，不臆测 reasoning。
  { match: /(?:^|[-:_/])(?:vl|vision|multimodal|omni)(?:$|[-:_/])/i, image: true },
  // 明确推理标签：覆盖 deepseek-r1、qwq、*-thinking、*-reasoning 等。
  { match: /(?:^|[-:_/])(?:thinking|reasoning|reason|r1|qwq)(?:$|[-:_/])/i, reasoning: true },
  // 明确工具模型标签：只给有标签的未知家族开 toolcall。
  { match: /(?:^|[-:_/])(?:tool|tools|function|fc)(?:$|[-:_/])/i, toolcall: true },
]

const FAMILY_TABLE = BASE_FAMILIES

export function capabilitiesOf(id) {
  const s = String(id ?? "").trim()
  let caps = { image: false, reasoning: false, toolcall: false, attachment: false }
  for (const family of FAMILY_TABLE) {
    if (!family.match.test(s)) continue
    caps = {
      image: caps.image || family.image === true,
      reasoning: caps.reasoning || family.reasoning === true,
      toolcall: caps.toolcall || family.toolcall === true,
      attachment: caps.attachment || family.attachment === true,
    }
  }
  return {
    input: { ...(caps.image ? MULTIMODAL : TEXT_ONLY) },
    output: { ...TEXT_ONLY },
    reasoning: caps.reasoning,
    attachment: caps.attachment,  // 附件/PDF 默认 false，不与 image 同源
    toolcall: caps.toolcall,      // 未知家族保守 false
  }
}

function freeOf(def) {
  // free 的语义是“是否消耗这份订阅额度”，不是 rate===0。本网关的目录按 Key 分组路由，
  // /v1/models 不返回 free 字段，所以只能从显式声明推导；未知一律 false（不宣称免费），
  // 不硬编码所有模型 false：上游将来给 free/metadata.free/price===0 时能自然跟随。
  if (typeof def?.free === "boolean") return def.free
  if (typeof def?.metadata?.free === "boolean") return def.metadata.free
  if (def?.pricing?.free === true || def?.metadata?.pricing?.free === true) return true
  return false
}

// 统一产模型条目：静态(config)与动态(provider.models)共用，避免两处字段漂移。
// 两个位置两种形态（宿主 0.1.5560 契约）：
//   config 静态 → modalities 数组 + 顶层 tool_call；
//   provider.models 动态 → capabilities 五类布尔 + 顶层 toolcall。
// 当前两条路径用同一个 modelEntry 同时产出两种形态，测试锁会逐字段钉住，防宿主漂移时静默失效。
export function modelEntry(def, { dynamic = false } = {}) {
  const caps = capabilitiesOf(def.id)
  const entry = {
    id: def.id,
    name: def.name || def.id,
    api: { id: def.id, url: BASE, npm: SDK },
    status: "active",
    [dynamic ? "toolcall" : "tool_call"]: caps.toolcall,
    attachment: caps.attachment,
    free: freeOf(def),
    // 上下文长度：网关不返回，绝不编造（缺失 = 宿主按未知处理，不会提前截断）
    capabilities: {
      reasoning: caps.reasoning,
      attachment: caps.attachment,
      toolcall: caps.toolcall,
      input: { ...caps.input },
      output: { ...caps.output },
    },
    modalities: {
      input: caps.input.image ? ["text", "image"] : ["text"],
      output: ["text"],
    },
  }
  if (def.ownedBy) entry.owned_by = def.ownedBy
  return entry
}

export const modelsForConfig = () =>
  Object.fromEntries(MODEL_DEFS.filter((d) => isSafeModelId(d.id)).map((d) => [d.id, modelEntry(d)]))
export const modelsForProvider = () =>
  Object.fromEntries(MODEL_DEFS.filter((d) => isSafeModelId(d.id)).map((d) => [d.id, modelEntry(d, { dynamic: true })]))
