// 动态模型目录 —— 按 Key 隔离的 TTL 缓存 + 失败短 TTL + inflight 去重 + 静态兜底
// 事实：GET /v1/models 由 Sub2API 按「Key 的分组 + 账号可用模型」过滤，返回
//   {object:"list",data:[{id,object,created,owned_by,type,display_name}]}，不含上下文/定价/模态。
// 不同 Key 的目录不同 → 缓存键必须是 Key 的哈希，不能是 provider 级单例。
import { createHash } from "node:crypto"
import { modelsForProvider, isSafeModelId } from "./provider.mjs"

const OK_TTL = 10 * 60_000
const FAIL_TTL = 30_000
const MAX_ENTRIES = 64
const TIMEOUT_MS = 15_000

const hashKey = (t) => createHash("sha256").update(String(t ?? "")).digest("hex").slice(0, 16)

export function createCatalogReader({ fetchImpl, endpoint, parse, log = () => {}, getHeaders = () => ({}) }) {
  const cache = new Map()
  const failures = new Map()
  const inflight = new Map()

  function prune() {
    const now = Date.now()
    for (const [k, v] of cache) if (now - v.at > OK_TTL) cache.delete(k)
    while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value)
    for (const [k, at] of failures) if (now - at > FAIL_TTL) failures.delete(k)
    while (failures.size > MAX_ENTRIES) failures.delete(failures.keys().next().value)
  }

  async function load(key, token) {
    const now = Date.now()
    const hit = cache.get(key)
    if (hit && now - hit.at < OK_TTL) return hit.models
    const failAt = failures.get(key)
    if (failAt && now - failAt < FAIL_TTL) return null
    if (inflight.has(key)) return inflight.get(key)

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
            timer = setTimeout(() => { ctrl.abort(new Error("catalog timeout")); reject(new Error("catalog timeout")) }, TIMEOUT_MS)
          }),
        ])
        if (!res.ok) throw new Error(`catalog ${res.status}`)
        const models = parse(await res.json())
        if (!models || Object.keys(models).length === 0) throw new Error("catalog empty")
        cache.set(key, { at: Date.now(), models })
        failures.delete(key)
        prune()
        return models
      } catch (error) {
        log(`catalog failed for ${key}: ${error?.message ?? error}`)   // 只打 hash，不打 Key
        failures.set(key, Date.now())
        prune()
        return null
      } finally {
        clearTimeout(timer)
        inflight.delete(key)
      }
    })()
    inflight.set(key, p)
    return p
  }

  return {
    async read(token, { force = false } = {}) {
      const key = hashKey(token)
      if (force) { cache.delete(key); failures.delete(key) }
      const live = await load(key, token)
      return live && Object.keys(live).length > 0 ? live : modelsForProvider()
    },
    // 供测试与诊断：当前缓存里某 Key 的模型数
    peek(token) {
      const hit = cache.get(hashKey(token))
      return hit ? Object.keys(hit.models).length : 0
    },
  }
}

// /v1/models → magpie 目录；由 index.mjs 注入 modelEntry，避免循环依赖
export function parseModelsPayload(payload, modelEntry) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
  const out = {}
  const seen = new Set()
  for (const row of rows) {
    const id = String(row?.id ?? "").trim()
    if (!id || seen.has(id) || !isSafeModelId(id)) continue
    seen.add(id)
    const def = {
      id,
      name: String(row?.display_name ?? row?.name ?? id),
      ownedBy: row?.owned_by ? String(row.owned_by) : undefined,
    }
    Object.defineProperty(out, id, { value: modelEntry(def, { dynamic: true }), enumerable: true, configurable: true, writable: true })
  }
  return out
}
