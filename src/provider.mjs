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

// 从 id 推导能力位。网关不返回能力信息，这里只做保守的家族判断：
//   - 多模态：主流订阅模型（claude/gpt-4o/gpt-5/gemini/grok-*-vision）支持图片；其余按纯文本
//   - reasoning：带 thinking/reason/o3/o4/r1/qwq 字样的模型
// 判错只影响 UI 徽章与是否允许传图，不会改上游接受的 id。
const VISION = /(vision|-vl|gemini|claude|gpt-4o|gpt-4\.1|gpt-5|grok-4|o3|o4)/i
const REASONING = /(thinking|reason|o[34]-|deepseek-r1|qwq|gpt-5\.[1-9])/i

export function capabilitiesOf(id) {
  const image = VISION.test(id)
  return {
    input: { ...TEXT_ONLY, image },
    output: { ...TEXT_ONLY },
    reasoning: REASONING.test(id),
    attachment: image,     // 附件能力与图片同源；文件/PDF 一律不宣称
    toolcall: true,        // 网关对 chat/completions 统一支持 tools（平台不支持的端点直接 404，不会静默丢弃）
  }
}

// 统一产模型条目：静态(config)与动态(provider.models)共用，避免两处字段漂移
export function modelEntry(def, { dynamic = false } = {}) {
  const topToolKey = dynamic ? "toolcall" : "tool_call"
  const caps = capabilitiesOf(def.id)
  const entry = {
    id: def.id,
    name: def.name || def.id,
    api: { id: def.id, url: BASE, npm: SDK },
    status: "active",
    [topToolKey]: caps.toolcall,
    attachment: caps.attachment,
    free: false,                                   // 订阅/额度制，不是免费模型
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
