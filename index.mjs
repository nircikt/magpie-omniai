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
import {
  login, refreshJwt, me, listKeys, availableGroups, subscriptionProgress, createKey,
  pickKey, subscriptionWindows, listOf, numOrNull, SiteError, isAuthCode,
} from "./src/omniai-api.mjs"

const VERSION = createRequire(import.meta.url)("./package.json").version
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 magpie-omniai/${VERSION}`
const USAGE_TIMEOUT_MS = 15_000
const USAGE_TTL_MS = 60_000
const USAGE_FAIL_TTL_MS = 5_000

// 跨实例共享（宿主网关与 GUI 可能各持一份插件实例）
const SHARED = globalThis[Symbol.for("magpie-omniai.usage.v1")] ??= { cache: new Map(), inflight: new Map() }

const log = () => {}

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
        if (!auth?.access && !auth?.refresh) return { windows: [] }   // 纯 Key 登录：站点没有免登录额度端点
        const signal = opts?.signal
        const cacheKey = createHash("sha256").update(`${key}|${auth?.access ?? ""}`).digest("hex").slice(0, 16)
        const now = Date.now()
        const hit = SHARED.cache.get(cacheKey)
        if (hit && !opts?.asked && now - hit.at < (hit.ok ? USAGE_TTL_MS : USAGE_FAIL_TTL_MS)) return hit.value

        const run = async () => {
          let jwt = String(auth.access ?? "")
          const ensureJwt = async () => {
            if (jwtUsable({ access: jwt, expires: auth.expires })) return jwt
            if (!auth.refresh) throw new SiteError(401, "session_expired", "额度会话已过期")
            const fresh = await refreshJwt(fetchImpl, String(auth.refresh), { signal })
            jwt = fresh.access
            if (client?.auth?.set) {
              // 合并写回（整体替换形状：必须展开旧记录）
              await Promise.resolve(client.auth.set({ ...auth, ...fresh })).catch(() => {})
            }
            return jwt
          }
          const readOnce = async () => {
            const token = await ensureJwt()
            const [progress, user] = await Promise.all([
              subscriptionProgress(fetchImpl, token, { signal }),
              me(fetchImpl, token, { signal }).catch(() => null),
            ])
            const windows = subscriptionWindows(progress)
            const balance = numOrNull(user?.balance)
            if (balance !== null) {
              windows.push({ name: "账户余额", balance, display: `$${balance.toFixed(2)}` })
            }
            const plan = String(auth?.metadata?.group ?? auth?.metadata?.email ?? user?.email ?? "").trim()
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
            return clampWindows(windows, plan || undefined)
          }
          try {
            return await readOnce()
          } catch (error) {
            if (error instanceof SiteError && (error.status === 401 || isAuthCode(error.code))) {
              // JWT 过期但 Key 仍有效：不清登录态，只报额度不可用
              if (auth.refresh) {
                try {
                  const fresh = await refreshJwt(fetchImpl, String(auth.refresh), { signal })
                  if (client?.auth?.set) await Promise.resolve(client.auth.set({ ...auth, ...fresh })).catch(() => {})
                  const token = fresh.access
                  const progress = await subscriptionProgress(fetchImpl, token, { signal })
                  return clampWindows(subscriptionWindows(progress))
                } catch { /* 落到下面的 kept */ }
              }
              return { error: "额度会话已过期（不影响聊天）", windows: [] }
            }
            return { error: redact(`额度读取失败：${error?.message ?? error}`), windows: [] }
          }
        }

        const ctrl = new AbortController()
        const merged = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
        let timer
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => { ctrl.abort(new Error("usage timeout")); reject(new Error("usage timeout")) }, USAGE_TIMEOUT_MS)
        })
        try {
          const value = await Promise.race([run(), timeout])
          SHARED.cache.set(cacheKey, { at: Date.now(), ok: !value?.error, value })
          return value
        } catch (error) {
          const value = { error: redact(`额度读取失败：${error?.message ?? error}`), windows: [] }
          SHARED.cache.set(cacheKey, { at: Date.now(), ok: false, value })
          return value
        } finally {
          clearTimeout(timer)
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(_provider, ctx = {}) {
        const auth = ctx?.auth
        if (auth && tokenOf(auth)) return catalog.read(tokenOf(auth))
        return modelsForProvider()
      },
    },

    _internal: {
      PROVIDER, BASE, SITE, VERSION,
      loginWithPassword, modelsForConfig, modelsForProvider, subscriptionWindows, pickKey,
      resetUsageCache: () => { SHARED.cache.clear(); SHARED.inflight.clear() },
    },
  }
  return plugin
}
