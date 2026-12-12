// 动态模型目录 —— 跨实例共享的 last-known-good + 成功缓存 + 失败/超时 stale + inflight 去重
// 事实：GET /v1/models 由 Sub2API 按「Key 的分组 + 账号可用模型」过滤，返回
//   { object: "list", data: [{ id, created, owned_by, type, display_name }] }，不含上下文/定价/模态。
// 不同 Key 的目录不同 → 缓存键必须是 Key 的哈希，不能是 provider 级单例。
// 目录读失败时绝不把可用模型清空：先回同 Key 的 stale last-good，从未成功才回静态兜底。
import { createHash } from "node:crypto"
import { modelsForProvider, isSafeModelId } from "./provider.mjs"

const OK_TTL = 10 * 60_000
const FAIL_TTL = 30_000
const MAX_ENTRIES = 64
const TIMEOUT_MS = 15_000
export const STALE_SYMBOL = Symbol.for("magpie-omniai.catalog.stale")

// 跨实例共享：宿主网关与 GUI 可能各持一份插件实例；缓存必须同寿命，不能实例内重来。
const SHARED = globalThis[Symbol.for("magpie-omniai.catalog.v2")] ??= {
  cache: new Map(), failures: new Map(), inflight: new Map(),
}

const hashKey = (t) => createHash("sha256").update(String(t ?? "")).digest("hex").slice(0, 16)
const internalKey = (token) => `internal:${hashKey(token)}`   // _internal force 用的独立通道，不与 ctx.auth 撞键

function markStale(models, meta = {}) {
  if (!models || typeof models !== "object") return models
  Object.defineProperty(models, STALE_SYMBOL, {
    value: { at: meta.at ?? Date.now(), status: meta.status ?? 0, reason: meta.reason ?? "unknown" },
    enumerable: false, configurable: true, writable: false,
  })
  return models
}

export function isStaleCatalog(models) {
  return !!(models && typeof models === "object" && models[STALE_SYMBOL])
}

function prune(map, max = MAX_ENTRIES) {
  const now = Date.now()
  for (const [k, v] of map) if (now - (v?.at ?? v) > OK_TTL) map.delete(k)
  while (map.size > max) map.delete(map.keys().next().value)
}

function cancelBody(res) {
  try {
    const body = res?.body
    if (body && typeof body.cancel === "function") {
      const p = body.cancel()
      if (p && typeof p.catch === "function") p.catch(() => {})
    }
  } catch { /* 非 2xx body 不读；cancel 只为释放连接 */ }
}

export function createCatalogReader({ fetchImpl, endpoint, parse, log = () => {}, getHeaders = () => ({}) }) {
  const { cache, failures, inflight } = SHARED

  // force=true 只跳过「读缓存」这一跳，绝不删除已有 last-good：失败时仍要能回退。
  async function load(key, token, { force = false } = {}) {
    const now = Date.now()
    if (!force) {
      const hit = cache.get(key)
      if (hit && now - hit.at < OK_TTL) return hit.models
      const failed = failures.get(key)
      if (failed && now - failed.at < FAIL_TTL) return null      // 失败短 TTL 内不重打网关
      if (inflight.has(key)) return inflight.get(key)
    }

    const p = (async () => {
      const ctrl = new AbortController()
      let timer
      try {
        const res = await Promise.race([
          fetchImpl(endpoint, {
            headers: { ...getHeaders(), authorization: `Bearer ${token}`, accept: "application/json" },
            signal: ctrl.signal,
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              ctrl.abort(new Error("catalog timeout"))
              reject(new Error("catalog timeout"))
            }, TIMEOUT_MS)
          }),
        ])
        if (!res?.ok) {
          const status = res?.status ?? 0
          cancelBody(res)
          const err = new Error(`catalog ${status}`)
          err.status = status
          throw err
        }
        const models = parse(await res.json())
        if (!models || Object.keys(models).length === 0) throw new Error("catalog empty")
        cache.set(key, { at: Date.now(), models })
        failures.delete(key)
        prune(cache)
        prune(failures, MAX_ENTRIES)
        return models
      } catch (error) {
        log(`catalog failed for ${key}: ${error?.message ?? error}`)   // 只打 hash，不打 Key
        failures.set(key, { at: Date.now(), status: error?.status ?? 0 })
        prune(cache)
        prune(failures, MAX_ENTRIES)
        return null
      } finally {
        clearTimeout(timer)
        inflight.delete(key)
      }
    })()
    inflight.set(key, p)
    return p
  }

  function readKey(key) {
    const hit = cache.get(key)
    if (!hit) return null
    const status = failures.get(key)?.status ?? 0
    return markStale(hit.models, { at: hit.at, status, reason: "stale-last-good" })
  }

  return {
    // force=true 强制绕开成功缓存/失败短 TTL 重打；ctx 的刷新标志由 index.mjs 传入。
    // 重打失败也保留旧目录 → 返回带 stale 标记的 last-good，绝不清空可用模型。
    async read(token, { force = false } = {}) {
      const key = hashKey(token)
      const live = await load(key, token, { force })
      if (live && Object.keys(live).length > 0) return live
      const stale = readKey(key)
      if (stale) return stale
      return modelsForProvider()
    },
    // _internal 专用：即使 ctx 刷新标志不确定也能 force；独立键避免污染主目录缓存。
    // 该通道失败时仍回退主键 last-good，再退静态兜底。
    async forceRead(token) {
      const key = internalKey(token)
      const live = await load(key, token, { force: true })
      if (live && Object.keys(live).length > 0) return live
      const stale = readKey(key) ?? readKey(hashKey(token))
      return stale ?? modelsForProvider()
    },
    // 供测试与诊断：当前缓存里某 Key 的模型数
    peek(token) {
      const hit = cache.get(hashKey(token))
      return hit ? Object.keys(hit.models).length : 0
    },
    clear() { cache.clear(); failures.clear(); inflight.clear() },
  }
}

// 只接受聊天可用的模型类型；image*/embedding*/video*/tts/whisper 不能混入 chat 列表。
const CHAT_TYPES = new Set(["model", "chat", "text"])
export function isChatRow(row) {
  const t = String(row?.type ?? "").trim().toLowerCase()
  // 无 type 的目录行按历史行为保留（Sub2API 当前目录实际常省略 type）。
  return t === "" || CHAT_TYPES.has(t)
}

// /v1/models → magpie 目录；由 index.mjs 注入 modelEntry，避免循环依赖
export function parseModelsPayload(payload, modelEntry) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
  const out = {}
  const seen = new Set()
  for (const row of rows) {
    if (!row || typeof row !== "object" || !isChatRow(row)) continue
    const id = String(row?.id ?? "").trim()
    if (!id || seen.has(id) || !isSafeModelId(id)) continue
    seen.add(id)
    const def = {
      id,
      name: String(row?.display_name ?? row?.name ?? id),
      ownedBy: row?.owned_by ? String(row.owned_by) : undefined,
      sourceType: String(row?.type ?? ""),
      free: row?.free,
      metadata: row?.metadata && typeof row.metadata === "object" ? row.metadata : undefined,
    }
    const entry = modelEntry(def, { dynamic: true })
    // 诊断字段：保留原始 type，方便审计“为什么这个模型没进 chat 列表”。
    if (def.sourceType) entry.sourceType = def.sourceType
    if (entry.capabilities) entry.capabilities.output.text = true
    Object.defineProperty(out, id, { value: entry, enumerable: true, configurable: true, writable: true })
  }
  return out
}
