// magpie-omniai —— 把 sub.omniai.cc（Sub2API 网关）接成 magpie provider
//
// 登录两种方式：
//   1) API Key（sk-…）：静态 Key，直接转发 /v1
//   2) 站点账号（邮箱+密码）：登录用户面 API → 自动取用/创建 Key → 同时持有 JWT 读额度
//
// 关键边界：
//   - 聊天鉴权只用 Key；JWT 仅用于 /api/v1（额度卡片），失效不影响聊天
//   - Key 失效（网关 401）→ 401 sign_in_expired（Key 就是本插件的登录态）
//   - 额度/限流 429 必须带 Retry-After；403（分组/订阅）保留状态码并 kept
import { createRequire } from "node:module"
import { createHash } from "node:crypto"
import {
  PROVIDER, PROVIDER_NAME, BASE, SITE, ICON, SDK, modelsForConfig, modelsForProvider, modelEntry,
} from "./src/provider.mjs"
import { tokenOf, normalizeToken, successOf, failedOf, jwtUsable, withAccountLock } from "./src/auth.mjs"
import { createRelay } from "./src/relay.mjs"
import { createCatalogReader, parseModelsPayload } from "./src/catalog.mjs"
import { errorResponse, asApiError, redact, CODES } from "./src/errors.mjs"
import { createTools } from "./src/tools.mjs"
import { readAuthFile } from "./src/credstore.mjs"
import {
  login, refreshJwt, me, listKeys, availableGroups, subscriptionProgress, createKey,
  pickKey, subscriptionWindows, listOf, numOrNull, SiteError, isAuthCode,
} from "./src/omniai-api.mjs"
import { keyUsage } from "./src/usage-key.mjs"
import { checkinStatus, claimCheckin, ineligibleResult } from "./src/checkin.mjs"
import { refreshTokenOf, mergeRefreshedAuth } from "./src/session.mjs"

const VERSION = createRequire(import.meta.url)("./package.json").version
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 magpie-omniai/${VERSION}`
const USAGE_TIMEOUT_MS = 15_000
const USAGE_TTL_MS = 60_000
const USAGE_FAIL_TTL_MS = 5_000
const USAGE_ASKED_TTL_MS = 2_000
const USAGE_MAX_ENTRIES = 256

// 跨实例共享（宿主网关与 GUI 可能各持一份插件实例）
// inflight 按 key hash 去重；发起方持有 signal 并负责记账，搭车方可取消但不毒化缓存
const SHARED = globalThis[Symbol.for("magpie-omniai.usage.v2")] ??= { cache: new Map(), inflight: new Map() }

const log = () => {}

const isAbort = (error, signal) => signal?.aborted || error?.name === "AbortError" || error?.code === "ABORT_ERR"

function pruneUsageCache(now = Date.now()) {
  if (SHARED.cache.size <= USAGE_MAX_ENTRIES) return
  const entries = [...SHARED.cache.entries()].sort((a, b) => (a[1]?.at ?? 0) - (b[1]?.at ?? 0))
  for (const [k] of entries.slice(0, SHARED.cache.size - USAGE_MAX_ENTRIES)) SHARED.cache.delete(k)
}

function clampWindows(list, plan) {
  return {
    ...(plan ? { plan } : {}),
    windows: Array.isArray(list) ? list : [],
  }
}

export const OmniAIPlugin = async (input, options) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
  const client = input?.client

  const catalog = createCatalogReader({
    fetchImpl,
    endpoint: `${BASE}/models`,
    parse: (payload) => parseModelsPayload(payload, modelEntry),
    log,
    getHeaders: () => ({ "user-agent": UA }),
  })

  const makeRelay = (getAuth) => createRelay({ fetchImpl, getAuth, tokenOf, baseURL: BASE, getHeaders: () => ({ "user-agent": UA }) })

  // 登录：邮箱+密码 → JWT → 取/建 Key
  // 铁律：读 Key 列表失败绝不创建新 Key（POST /keys 不幂等，抖动会造重复 Key）；
  //       同一邮箱的登录用账号锁串行化，防并发各建一把。
  async function loginWithPassword(inputs = {}) {
    const email = String(inputs?.email ?? "").trim()
    const password = String(inputs?.password ?? "")
    if (!email || !password) throw new SiteError(400, "credentials_required", "请填写邮箱与密码")
    const run = async () => {
      const tokens = await login(fetchImpl, { email, password })
      const jwt = tokens.access
      const user = tokens.user ?? await me(fetchImpl, jwt).catch(() => null)
      let keys
      try {
        keys = await listKeys(fetchImpl, jwt)
      } catch (error) {
        throw new SiteError(502, "keys_unreadable", `读取 API Key 列表失败：${error?.message ?? error}（未创建新 Key，请稍后重试）`)
      }
      let keyRecord = pickKey(keys)
      let created = false
      if (!keyRecord) {
        let groups
        try {
          groups = listOf(await availableGroups(fetchImpl, jwt))
        } catch (error) {
          throw new SiteError(502, "groups_unreadable", `读取分组失败：${error?.message ?? error}（未创建新 Key，请稍后重试）`)
        }
        const groupId = groups.find((g) => g && g.id !== undefined)?.id
        if (groupId === undefined) throw new SiteError(400, "no_group", "该账号没有可用分组，无法自动创建 Key，请到站点手动创建后再用「API Key」登录")
        const made = await createKey(fetchImpl, jwt, { name: `magpie-${new Date().toISOString().slice(0, 10)}`, groupId })
        keyRecord = { key: made.key, ...(made.record ?? {}) }
        created = true
      }
      const key = String(keyRecord.key ?? "").trim()
      if (!key) throw new SiteError(502, "key_missing", "站点没有返回可用的 API Key")
      let groupName = String(keyRecord.group_name ?? keyRecord.group?.name ?? "")
      if (!groupName && keyRecord.group_id !== undefined) {
        try {
          const gs = listOf(await availableGroups(fetchImpl, jwt))
          groupName = String(gs.find((g) => g?.id === keyRecord.group_id)?.name ?? "")
        } catch { /* 分组名只用于展示 */ }
      }
      const quota = numOrNull(keyRecord.quota)
      const quotaUsed = numOrNull(keyRecord.quota_used)
      return successOf({
        key,
        access: jwt,
        ...(tokens.refresh ? { refresh: tokens.refresh } : {}),
        ...(tokens.expires ? { expires: tokens.expires } : {}),
        accountId: String(user?.email ?? email),
        metadata: {
          email: String(user?.email ?? email),
          uid: user?.id,
          group: groupName || undefined,
          keyName: keyRecord.name ?? undefined,
          keyCreated: created,
          ...(quota !== null && quota > 0 ? { keyQuota: quota, keyQuotaUsed: quotaUsed ?? 0 } : {}),
        },
      })
    }
    // 账号锁：宿主没给 client.auth.lock 时退化为直接执行
    try {
      return await withAccountLock(client, `${PROVIDER}#${email}`, run)
    } catch (error) {
      if (error instanceof SiteError) throw error
      throw new SiteError(502, "login_failed", redact(`登录失败：${error?.message ?? error}`))
    }
  }

  const plugin = {
    config: async (cfg) => {
      if (cfg == null || typeof cfg !== "object") return
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: modelsForConfig(),      // 站点目录必须登录后读，未登录为 0 个（不编造 id）
        searches: false,
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,

      methods: [
        {
          type: "api",
          label: "API Key（sk-…）",
          placeholder: "sk-…",
          validate: (v) => (normalizeToken(v).length >= 8 ? undefined : "Key 太短"),
        },
        {
          type: "api",
          label: "站点账号登录（邮箱 + 密码，自动取用 Key 并读额度）",
          prompts: [
            { type: "text", key: "email", message: "注册邮箱", placeholder: "you@example.com" },
            { type: "password", key: "password", message: "密码" },
          ],
          async authorize(inputs) {
            try {
              return await loginWithPassword(inputs ?? {})
            } catch (error) {
              return failedOf(error)
            }
          },
        },
      ],

      async loader(getAuth) {
        if (typeof getAuth !== "function") {
          return {
            baseURL: BASE,
            headers: { "user-agent": UA },
            fetch: () => errorResponse(401, CODES.signInRequired, "请先登录 OmniAI", { "x-magpie-sign-in": "expired" }),
          }
        }
        const auth = await getAuth()
        const base = { baseURL: BASE, headers: { "user-agent": UA } }
        if (!tokenOf(auth)) {
          return { ...base, fetch: () => errorResponse(401, CODES.signInRequired, "请先登录 OmniAI（API Key 或站点账号）", { "x-magpie-sign-in": "expired" }) }
        }
        return { ...base, fetch: makeRelay(getAuth) }
      },

      // 只续期 JWT（额度读取用）；聊天凭据是静态 Key，永不被它替换
      async refresh(auth) {
        if (!auth?.refresh) return
        try {
          const fresh = await refreshJwt(fetchImpl, String(auth.refresh))
          return {
            access: fresh.access,
            ...(fresh.refresh ? { refresh: fresh.refresh } : {}),
            ...(Number.isFinite(fresh.expires) && fresh.expires > 0 ? { expires: fresh.expires } : {}),
          }
        } catch (error) {
          if (error instanceof SiteError && error.status === 401) return   // JWT 过期：保留旧值，聊天不受影响
          return
        }
      },

      async usage(getAuth, _provider, opts = {}) {
        const auth = await getAuth().catch(() => null)
        const key = tokenOf(auth)
        if (!key) return { windows: [] }
        const signal = opts?.signal
        // cacheKey 只按 key，不按 access：JWT 刷新不应产生第二个缓存条目
        const cacheKey = createHash("sha256").update(key).digest("hex").slice(0, 16)
        const now = Date.now()
        const asked = opts?.asked === true
        const hit = SHARED.cache.get(cacheKey)
        const ttl = hit?.ok ? (asked ? Math.min(USAGE_TTL_MS, USAGE_ASKED_TTL_MS) : USAGE_TTL_MS) : USAGE_FAIL_TTL_MS
        if (hit && now - hit.at < ttl) return hit.value

        // 发起方负责记账；搭车方带自己的 signal 可即时取消，但绝不写 failedAt / cache
        const pending = SHARED.inflight.get(cacheKey)
        if (pending) {
          const wait = (async () => {
            try { return await pending.promise }
            catch (error) {
              // 发起方超时/取消只影响本次读取：报错但绝不写缓存，也不把账号判成失败
              return { error: redact(`额度读取失败：${error?.message ?? error}`), windows: [] }
            }
          })()
          if (!signal) return wait
          const abort = () => pending.riderAbort.abort(signal.reason)
          if (signal.aborted) abort()
          else signal.addEventListener("abort", abort, { once: true })
          try { return await wait }
          finally { signal.removeEventListener("abort", abort) }
        }

        const ownerSignal = signal ?? undefined
        const ctrl = new AbortController()
        const merged = ownerSignal ? AbortSignal.any([ownerSignal, ctrl.signal]) : ctrl.signal
        let timer
        let timedOut = false
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            ctrl.abort(new Error("usage timeout"))
            reject(new Error("usage timeout"))
          }, USAGE_TIMEOUT_MS)
        })
        const entry = { promise: null, riderAbort: new AbortController() }
        // 先登记再 await：并发用户不会各打一次 /usage
        const ownerRaw = (async () => {
          let jwt = String(auth?.access ?? "")
          const ensureJwt = async () => {
            if (jwtUsable({ access: jwt, expires: auth?.expires })) return jwt
            if (!auth?.refresh) throw new SiteError(401, "session_expired", "额度会话已过期")
            const fresh = await refreshJwt(fetchImpl, String(auth.refresh), { signal: merged })
            jwt = String(fresh.access ?? "")
            if (!signal?.aborted && jwt && client?.auth?.set) {
              // 合并写回（整体替换形状：必须展开旧记录）；signal 作废时绝不落旧数据
              await Promise.resolve(client.auth.set(mergeRefreshedAuth(auth, fresh))).catch(() => {})
            }
            return jwt
          }
          const readOnce = async () => {
            // Key 级额度是权威；JWT 级 progress / me 只是补充。纯 Key 也能读到 Key 级窗口。
            const keyTask = keyUsage(fetchImpl, key, { signal: merged }).catch((e) => {
              if (isAbort(e, merged)) throw e
              return []
            })
            const jwtTask = (async () => {
              if (!refreshTokenOf(auth) && !jwtUsable({ access: jwt, expires: auth?.expires })) return null
              const token = await ensureJwt()
              if (!token) return null
              const [progress, user] = await Promise.all([
                subscriptionProgress(fetchImpl, token, { signal: merged }),
                me(fetchImpl, token, { signal: merged }).catch(() => null),
              ])
              return { progress, user }
            })()
            const [keyWindows, jwtData] = await Promise.all([keyTask, jwtTask])
            const windows = Array.isArray(keyWindows) ? [...keyWindows] : []

            // JWT 订阅窗口优先；Key 级只补 Key 专属/到期/限流窗口，避免重复
            const jwtWindows = jwtData ? subscriptionWindows(jwtData.progress) : []
            const keyNames = new Set(["Key 总额度", "Key 额度", "Key 剩余额度", "Key 到期", "账户余额", "剩余额度"])
            for (const w of jwtWindows) {
              if (!keyNames.has(w.name)) windows.push(w)
            }

            // 账户余额：JWT me 优先，Key /usage 的 balance 兜底（纯 Key 也有）
            const balance = numOrNull(jwtData?.user?.balance)
            if (balance !== null && !windows.some((w) => w.name === "账户余额")) {
              windows.push({ name: "账户余额", balance, display: `$${balance.toFixed(2)}` })
            }

            // 旧登录记录里的 Key quota/quota_used 作为兼容补充；/v1/usage 已给 Key 总额度时不重复造窗口
            if (!windows.some((w) => w.name === "Key 总额度" || w.name === "Key 额度")) {
              const quota = numOrNull(auth?.metadata?.keyQuota)
              const used = numOrNull(auth?.metadata?.keyQuotaUsed)
              if (quota !== null && quota > 0 && used !== null) {
                windows.push({
                  name: "Key 额度",
                  used: Math.round(Math.min(100, (used / quota) * 100) * 100) / 100,
                  amount: used,
                  limit: quota,
                  display: `$${used.toFixed(2)} / $${quota.toFixed(2)}`,
                })
              }
            }

            const plan = String(auth?.metadata?.group ?? auth?.metadata?.email ?? jwtData?.user?.email ?? "").trim()
            return clampWindows(windows, plan || undefined)
          }
          try {
            return await readOnce()
          } catch (error) {
            if (!timedOut && isAbort(error, merged)) throw error
            if (error instanceof SiteError && (error.status === 401 || isAuthCode(error.code))) {
              // JWT 过期但 Key 仍有效：绝不清登录态，只报额度不可用
              return { error: "额度会话已过期（不影响聊天）", windows: [] }
            }
            return { error: redact(`额度读取失败：${error?.message ?? error}`), windows: [] }
          }
        })()
        const owner = ownerRaw.catch((error) => {
          if (!timedOut && isAbort(error, merged)) throw error
          return { error: redact(`额度读取失败：${error?.message ?? error}`), windows: [] }
        })
        entry.promise = Promise.race([owner, timeout])
        // 同一个 race 只 await 一次；先挂 noop catch，避免超时 reject 变成未处理拒绝把进程带崩
        entry.promise.catch(() => {})
        SHARED.inflight.set(cacheKey, entry)

        try {
          const value = await entry.promise
          if (!signal?.aborted && !entry.riderAbort.signal.aborted) {
            SHARED.cache.set(cacheKey, { at: Date.now(), ok: !value?.error, value })
            pruneUsageCache()
          }
          return value
        } catch (error) {
          if (!timedOut && isAbort(error, merged)) throw error
          const value = { error: redact(`额度读取失败：${error?.message ?? error}`), windows: [] }
          if (!signal?.aborted && !entry.riderAbort.signal.aborted) {
            SHARED.cache.set(cacheKey, { at: Date.now(), ok: false, value })
            pruneUsageCache()
          }
          return value
        } finally {
          clearTimeout(timer)
          SHARED.inflight.delete(cacheKey)
        }
      },

      // 每日签到：magpie auth.checkin hook。ensureJwt 一次，401 不标 sign_in_expired。
      async checkin(getAuth, _provider, opts = {}) {
        // 宿主的 getAuth 可能是同步/异步、也可能缺省；两种形状都归一成 auth | null
        const auth = await Promise.resolve(typeof getAuth === "function" ? getAuth() : null).catch(() => null)
        const eligible = ineligibleResult(auth)
        if (eligible) return eligible
        const signal = opts?.signal
        let jwt = String(auth?.access ?? "")
        const ensureJwt = async () => {
          if (jwtUsable({ access: jwt, expires: auth?.expires })) return jwt
          if (!auth?.refresh) return ""
          const fresh = await refreshJwt(fetchImpl, String(auth.refresh), { signal })
          jwt = String(fresh.access ?? "")
          if (!signal?.aborted && jwt && client?.auth?.set) {
            await Promise.resolve(client.auth.set(mergeRefreshedAuth(auth, fresh))).catch(() => {})
          }
          return jwt
        }
        const call = async (fn) => {
          const token = await ensureJwt()
          if (!token) return ineligibleResult(auth)
          return fn(fetchImpl, token, { signal })
        }
        try {
          let status
          try {
            status = await call(checkinStatus)
          } catch (error) {
            if (isAbort(error, signal)) throw error
            status = null
          }
          // 状态接口只能「否决」：无权限/未开启/已签才短路；pending 与状态失败都必须去领取
          if (status?.outcome === "inactive" || status?.outcome === "ineligible") return status
          if (status?.outcome === "done") return status
          // 状态提示今天可签（或状态接口不可用）才领取；一次重试只覆盖站点瞬时抖动
          const first = await call(claimCheckin)
          if (first.outcome === "claimed" || first.outcome === "done" || first.outcome === "inactive" || first.outcome === "ineligible") return first
          if (signal?.aborted) throw Object.assign(new Error("签到已取消"), { name: "AbortError" })
          const second = await call(claimCheckin)
          return second
        } catch (error) {
          if (isAbort(error, signal)) throw error
          return { outcome: "failed", message: redact(`签到失败：${error?.message ?? error}`) }
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(_provider, ctx = {}) {
        const auth = ctx?.auth
        const force = !!(ctx?.force || ctx?.refresh || ctx?.forceRefresh || ctx?.opts?.force)
        if (auth && tokenOf(auth)) return catalog.read(tokenOf(auth), { force })
        return modelsForProvider()
      },
    },

    // 同包工具钩子：不建独立包；execute 复用登录态，ctx.abort 透传
    // 凭据三级来源：宿主注入的 input.getAuth → 宿主 client.auth.get → plugin-auth.json 只读兜底
    // （宿主契约只保证 tool 的 ctx 有 abort/directory，不保证注入 getAuth）
    tool: createTools({
      fetchImpl,
      getAuth: async () => {
        if (typeof input?.getAuth === "function") {
          const a = await Promise.resolve(input.getAuth()).catch(() => null)
          if (a) return a
        }
        const fromClient = await Promise.resolve(client?.auth?.get?.()).catch(() => null)
        if (fromClient) return fromClient
        return readAuthFile({ dir: input?.directory, account: input?.account ?? "" })
      },
      catalog,
    }),

    _internal: {
      PROVIDER, BASE, SITE, VERSION,
      loginWithPassword, modelsForConfig, modelsForProvider, subscriptionWindows, pickKey, keyUsage, checkinStatus, claimCheckin,
      resetUsageCache: () => { SHARED.cache.clear(); SHARED.inflight.clear() },
      resetCatalogCache: () => catalog.clear(),
      createTools,
    },
  }
  return plugin
}
