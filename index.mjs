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
import { readAuthFile, resolveScope, readStore, storePath, recordsOf } from "./src/credstore.mjs"
import {
  login, refreshJwt, me, listKeys, availableGroups, subscriptionProgress, createKey,
  pickKey, subscriptionWindows, listOf, numOrNull, SiteError, isAuthCode,
} from "./src/omniai-api.mjs"
import { keyUsage } from "./src/usage-key.mjs"
import { checkinStatus, claimCheckin, ineligibleResult, jwtStillValid } from "./src/checkin.mjs"
import { importSiteSession } from "./src/browser-session.mjs"
import { startAutoCheckin, stopAutoCheckin, stopAutoCheckinForDirectory, createCheckinRunner } from "./src/scheduler.mjs"
import { refreshTokenOf, mergeRefreshedAuth } from "./src/session.mjs"
import { createSessionManager } from "./src/session-manager.mjs"
import { createSessionStore } from "./src/session-store.mjs"
import { startCheckinPanel } from "./src/panel.mjs"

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

// 真实凭据记录必须带 key/access/refresh 之一；宿主 stub 的 {data:undefined} 不算。
const isAuthRecord = (value) =>
  !!value && typeof value === "object" &&
  (String(value.key ?? "").trim() || String(value.access ?? "").trim() || String(value.refresh ?? "").trim())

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

// 宿主 auth.checkin 契约只认 claimed|done|ineligible|inactive|captcha|failed；
// 巡检核心的诊断形状（skipped:"locked"/"ambiguous"/"no_auth"…）没有 outcome，
// 直接返回会被宿主一律改写成 failed 且丢掉原因。这里归一成契约 outcome 并保住真因（L1/L4/L5）。
const CHECKIN_OUTCOMES = new Set(["claimed", "done", "ineligible", "inactive", "captcha", "failed"])
const SKIP_MESSAGE = {
  locked: "另一通道正在领取签到，结果尚未落账；请稍后查看签到状态，勿重复领取",
  ambiguous: "检测到多个站点账号，请在插件设置里指定签到账号槽位后重试",
  no_auth: "站点登录已过期，请重新登录或导入会话",
  no_site_session: "站点会话不可用（缺少可续期凭据），请重新登录或导入会话",
  no_session_manager: "会话管理未就绪，请稍后重试",
  aborted: "签到请求已发出但被中断，结果未知；请稍后查看签到状态，勿重复领取",
  error: "签到失败，请稍后重试",
}
function normalizeCheckinResult(out) {
  if (out && typeof out === "object" && CHECKIN_OUTCOMES.has(out.outcome)) return out
  const skipped = typeof out?.skipped === "string" ? out.skipped : ""
  const message = (typeof out?.message === "string" && out.message.trim()) || SKIP_MESSAGE[skipped] || "签到未执行，请稍后查看签到状态"
  const normalized = { ...(out && typeof out === "object" ? out : {}), outcome: "failed", message }
  // 结果未知（锁被占 / 已派发后中断）必须显式标注，工具与宿主都不得当成「今天没领到」。
  if (out?.inProgress === true || skipped === "locked" || (skipped === "aborted" && out?.dispatched === true)) normalized.ambiguous = true
  return normalized
}

export const OmniAIPlugin = async (input, options) => {
  const baseFetch = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
  // 直连路由（0.4.1）：宿主把 provider 的 proxy=direct 只用在 via.run 包裹的路径（目录/中继/额度），
  // 面板回环服务与同包工具在进程内直接调 fetchImpl，落在 via 作用域外 → 仍走全局代理。
  // 站点按出口地区封锁（403 region_unavailable）时全局代理出口被拒：目录 0 模型、面板签到误判
  // ineligible、额度 degraded。options.proxy="direct" 时给本插件所有 fetch 显式 proxy:""（Bun 直连），
  // 与 providers.json 的 provider proxy 对齐；非 direct 的代理 URL 原样透传；未设置则保持原行为。
  const proxyRoute = options?.proxy
  const fetchImpl = (proxyRoute === "direct" || (typeof proxyRoute === "string" && proxyRoute.trim()))
    ? (input, init = {}) => baseFetch(input, { ...init, proxy: proxyRoute === "direct" ? "" : proxyRoute })
    : baseFetch
  const client = input?.client

  // 账号存储键：每次 hook 执行动态取（宿主 keyFor 语义：有当前账号 scope 且 provider 匹配
  // 返回 'omniai#slot'，否则 'omniai'）。绝不工厂期缓存。
  const accountScope = () => {
    try {
      const scope = input?.magpie?.account?.(PROVIDER)
      if (typeof scope === "string" && scope) return scope
    } catch { /* 宿主未提供时退回配置目录兜底 */ }
    return input?.account ?? ""
  }

  // 把续期结果写回宿主账号记录。实测宿主只认 {path:{id},body}（id 会被 keyFor 映射到当前槽位）；
  // 裸对象被静默丢弃。结果必须校验：宿主未知方法 stub 返回 {data:undefined}，不能当写成功。
  const persistRefresh = async (oldAuth, fresh, scope = accountScope() || PROVIDER) => {
    // 无宿主 client 是「没有宿主可写」，不是写失败：凭据链已由自持 sidecar/账本落盘，
    // 再标 degraded 会把成功的续期误报成降级（第四轮 audit5-expiry test2 探针实证）。
    if (!client?.auth?.set) return true
    let latest = oldAuth
    if (input?.directory) {
      latest = readStore(storePath(input.directory))[scope]
      if (!latest || tokenOf(latest) !== tokenOf(oldAuth) ||
          latest.access !== oldAuth?.access || latest.refresh !== oldAuth?.refresh) return false
    }
    const mergedAuth = mergeRefreshedAuth(latest, fresh)
    try {
      const res = await Promise.resolve(client.auth.set({ path: { id: scope }, body: mergedAuth }))
      return !!(res && res.data !== undefined && res.data !== false)
    } catch {
      return false
    }
  }

  // 凭据来源：注入 getAuth（测试/兼容）→ 磁盘只读兜底。
  // client.auth.get 是 {data:undefined} stub，不可用；多账号缺省报歧义，绝不默认最新。
  const getStoredAuth = async (requestedAccount = "", useHostScope = true) => {
    const requested = typeof requestedAccount === "string" ? requestedAccount.trim() : ""
    if (requested && input?.directory) {
      const exact = readAuthFile({ dir: input.directory, account: requested })
      if (isAuthRecord(exact)) return exact
      return null
    }
    if (typeof input?.getAuth === "function") {
      const auth = await Promise.resolve(input.getAuth(requested)).catch((error) => {
        if (error?.code === "account_ambiguous" || error?.ambiguous) throw error
        return null
      })
      if (isAuthRecord(auth)) return auth
    }
    const disk = readAuthFile({ dir: input?.directory, account: requested || (useHostScope ? accountScope() : "") })
    return isAuthRecord(disk) ? disk : null
  }
  const sessionStore = createSessionStore({ directory: options?.sessionDirectory || options?.checkinDirectory || input?.directory })
  // 槽位解析必须与 ensureSession 完全同口径：sidecar 按「解析后的宿主槽位」落盘，
  // 谁读它就得用同一个键。用根 scope（omniai）去读槽位（omniai#slot）写下的轮换票必然 miss，
  // 于是额度永远拿旧票、常驻 degraded（第四轮 L6）。
  const slotOf = (auth, scope = accountScope() || PROVIDER) => {
    if (!input?.directory) return scope
    const matches = recordsOf(readStore(storePath(input.directory))).filter(r => tokenOf(r.auth) === tokenOf(auth) && r.auth?.access === auth?.access && r.auth?.refresh === auth?.refresh)
    if (matches.length === 1) return matches[0].key
    return resolveScope({ dir: input.directory, account: scope }) || scope
  }
  // Every consumer shares refresh coordination; rotated tickets are saved even when host writes are disabled.
  const ensureSession = async (auth, { signal, scope = accountScope() || PROVIDER, persist = true } = {}) => {
    // Resolve aliases to the exact host slot before any write. Tests without a host directory stay isolated.
    scope = slotOf(auth, scope)
    const current = sessionStore.read(scope, auth)
    const manager = createSessionManager({
      fetchImpl, directory: options?.sessionDirectory || options?.checkinDirectory || input?.directory,
      readAuth: async () => {
        const disk = input?.directory ? readStore(storePath(input.directory))[scope] :
          (typeof input?.getAuth === "function" ? await getStoredAuth(scope) : null)
        if (disk && tokenOf(disk) !== tokenOf(auth)) throw Object.assign(new Error("account changed during session refresh"), { code: "account_changed" })
        const sameIdentity = disk && tokenOf(disk) === tokenOf(auth)
        const changed = sameIdentity && (disk.access !== auth?.access || disk.refresh !== auth?.refresh)
        return sessionStore.read(scope, changed ? disk : current)
      },
      persist: async (_scope, rotated) => {
        let ledgerSaved = sessionStore.write(scope, rotated, current)
        for (let attempt = 0; !ledgerSaved && attempt < 10; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 25))
          ledgerSaved = sessionStore.write(scope, rotated, current)
        }
        const hostSaved = persist ? await persistRefresh(auth, rotated, scope) : true
        return ledgerSaved && hostSaved
      },
    })
    return manager.ensure(current, { signal, scope })
  }
  const invalidateUsage = () => { SHARED.cache.clear() }

  // 仅由显式登录操作读取指定站点的浏览器会话；既有 Key 必须与站点账号匹配。
  async function loginFromBrowser() {
    const old = await getStoredAuth()
    const found = await importSiteSession({
      fetchImpl, expectedKey: old?.key, expectedUid: old?.metadata?.uid,
      expectedEmail: old?.metadata?.email,
      signal: AbortSignal.timeout(45_000),
    })
    if (!found?.ok) throw new SiteError(400, found?.reason ?? "no_browser_session", "未找到与当前账号匹配的有效站点会话，请重新登录站点后导入")
    const key = old?.key || pickKey(await listKeys(fetchImpl, found.access))?.key
    if (!key) throw new SiteError(400, "key_missing", "站点账号暂无可用 API Key，请先创建 Key")
    invalidateUsage()
    // 宿主落盘字段白名单（AM1）：type/key/access/refresh/expires/accountId/uid/metadata；
    // 会话来源等信息一律进 metadata，顶层自定义字段会被静默丢弃。
    return successOf({
      ...old,
      key,
      access: found.access,
      refresh: found.refresh || "",
      expires: found.expires ?? 0,
      accountId: found.email ?? old?.accountId,
      ...(found.uid !== undefined ? { uid: found.uid } : {}),
      metadata: {
        ...old?.metadata,
        ...(found.email ? { email: found.email } : {}),
        ...(found.uid !== undefined ? { uid: found.uid } : {}),
        sessionSource: "browser",
        sessionImportedAt: new Date().toISOString(),
      },
    })
  }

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

  // 包内工具表：只给面板服务用（0.4.0 起不返回 tool 钩子，agent 不可达），同一套凭据/防重/脱敏。
  const tools = createTools({
    fetchImpl,
    // claim 根固定为插件稳定目录，与工具调用的项目工作目录（ctx.directory）解耦，防跨目录双花。
    claimDirectory: options?.sessionDirectory || options?.checkinDirectory || input?.directory,
    getAuth: async (account, ctx) => {
      const auth = await getStoredAuth(account)
      if (!auth) return null
      try { return await ensureSession(auth, { signal: ctx?.abort, scope: account || accountScope() || PROVIDER }) }
      catch (error) {
        if (error?.code === "account_ambiguous" || isAbort(error, ctx?.abort)) throw error
        return auth // Site-session failure never disables the independent chat/API key.
      }
    },
    onMutation: invalidateUsage,
    // 真实插件工具与 host hook / 内部 scheduler 共用同一巡检核心（共享 state/锁/凭据镜像）；
    // 这里只传延迟回调，不在工厂初始化时调用 plugin，避免 TDZ/初始化次序问题。
    onCheckin: (auth, signal) => plugin.auth.checkin(() => auth, {}, { signal }),
    catalog,
  })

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
        {
          type: "oauth",
          label: "导入浏览器站点登录（签到 / 兑换，保留现有 Key）",
          async authorize() {
            return {
              url: `${SITE}/login`, method: "auto",
              instructions: "读取本机 Chrome/Edge 中 OmniAI 的现有登录，会校验与当前 API Key 的归属。",
              callback: async () => {
                try { return await loginFromBrowser() }
                catch (error) { return failedOf(error) }
              },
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
          const fresh = await ensureSession(auth, { persist: false })
          if (!fresh?.access || fresh === auth) return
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
        const auth = await Promise.resolve().then(() => typeof getAuth === "function" ? getAuth() : null).catch(() => null)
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

        // 发起方负责记账；搭车方用自己的 signal 竞速即时取消，绝不触碰 entry 级状态、
        // 绝不抑制发起方的成功缓存（AC8：搭车取消不得毒化全员）。
        const pending = SHARED.inflight.get(cacheKey)
        if (pending) {
          const wait = pending.promise.then(
            (value) => value,
            (error) => ({ error: redact(`额度读取失败：${error?.message ?? error}`), windows: [] }),
          )
          if (!signal) return wait
          if (signal.aborted) return { error: "额度读取已取消", windows: [], cancelled: true }
          return new Promise((resolve) => {
            const onAbort = () => resolve({ error: "额度读取已取消", windows: [], cancelled: true })
            signal.addEventListener("abort", onAbort, { once: true })
            wait.then((value) => { signal.removeEventListener("abort", onAbort); resolve(value) })
          })
        }

        // 共享读取只带内部截止 signal（ctrl），不带任何调用方 signal：发起方/搭车方取消
        // 都只脱离自己的等待，绝不 abort 共享 work、绝不毒化他人（AC8，与 catalog joinFlight 同口径）。
        // 记账与清理收在共享 promise 内、与调用方取消解耦；内部 15s 超时兜底防孤儿。
        const ctrl = new AbortController()
        let timer
        let timedOut = false
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            ctrl.abort(new Error("usage timeout"))
            reject(new Error("usage timeout"))
          }, USAGE_TIMEOUT_MS)
        })
        const work = (async () => {
          let currentAuth = sessionStore.read(slotOf(auth), auth)
          let refreshPromise = null
          const ensureJwt = () => {
            if (jwtUsable(currentAuth)) return Promise.resolve(String(currentAuth.access ?? ""))
            if (!currentAuth?.refresh) throw new SiteError(401, "session_expired", "额度会话已过期")
            refreshPromise ??= (async () => {
              currentAuth = await ensureSession(currentAuth, { signal: ctrl.signal })
              return String(currentAuth.access ?? "")
            })()
            return refreshPromise
          }
          const readOnce = async () => {
            // Key 级额度是权威；JWT 级 progress / me 只是补充。纯 Key 也能读到 Key 级窗口。
            const keyTask = keyUsage(fetchImpl, key, { signal: ctrl.signal }).catch((e) => {
              if (isAbort(e, ctrl.signal)) throw e
              return []
            })
            const jwtTask = (async () => {
              if (!refreshTokenOf(currentAuth) && !jwtUsable(currentAuth)) return null
              const token = await ensureJwt()
              if (!token) return null
              const [progress, user] = await Promise.all([
                subscriptionProgress(fetchImpl, token, { signal: ctrl.signal }),
                me(fetchImpl, token, { signal: ctrl.signal }).catch(() => null),
              ])
              return { progress, user }
            })().catch(error => {
              if (isAbort(error, ctrl.signal)) throw error
              return { degraded: true }
            })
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
            const result = clampWindows(windows, plan || undefined)
            if (jwtData?.degraded || currentAuth?.degraded) Object.assign(result, { degraded: true, errors: [{ code: "site_session_degraded", message: "站点会话补充或写回暂未完成，Key 额度仍保留" }] })
            return result
          }
          try {
            return await readOnce()
          } catch (error) {
            if (!timedOut && isAbort(error, ctrl.signal)) throw error
            if (error instanceof SiteError && (error.status === 401 || isAuthCode(error.code))) {
              // JWT 过期但 Key 仍有效：绝不清登录态，只报额度不可用
              return { error: "额度会话已过期（不影响聊天）", windows: [] }
            }
            return { error: redact(`额度读取失败：${error?.message ?? error}`), windows: [] }
          }
        })()
        // 共享 promise 自己记账 + 清理：调用方取消不影响成功缓存，也不留孤儿 inflight/timer。
        const entry = { promise: null }
        entry.promise = Promise.race([work, timeout]).then(
          (value) => {
            SHARED.cache.set(cacheKey, { at: Date.now(), ok: !value?.error, value })
            pruneUsageCache()
            return value
          },
          (error) => {
            if (!timedOut && isAbort(error, ctrl.signal)) throw error
            const value = { error: redact(`额度读取失败：${error?.message ?? error}`), windows: [] }
            SHARED.cache.set(cacheKey, { at: Date.now(), ok: false, value })
            pruneUsageCache()
            return value
          },
        )
        entry.promise.catch(() => {})
        entry.promise.finally(() => { clearTimeout(timer); SHARED.inflight.delete(cacheKey) }).catch(() => {})
        SHARED.inflight.set(cacheKey, entry)

        // 发起方与搭车方同口径：只用自己的 signal 竞速脱离，不触碰共享状态。
        if (!signal) return entry.promise
        if (signal.aborted) return { error: "额度读取已取消", windows: [], cancelled: true }
        return new Promise((resolve, reject) => {
          const onAbort = () => resolve({ error: "额度读取已取消", windows: [], cancelled: true })
          signal.addEventListener("abort", onAbort, { once: true })
          entry.promise.then(
            (value) => { signal.removeEventListener("abort", onAbort); resolve(value) },
            (error) => { signal.removeEventListener("abort", onAbort); reject(error) },
          )
        })
      },

      // 每日签到：magpie auth.checkin hook。驱动与内部 scheduler 共享文件账号锁/凭据锁/
      // 共享 state 退避/账本的同一巡检核心（R1/R2）：host 通道不再绕过互斥与退避。
      // 调用方取消只脱离自己并上抛 AbortError（G6）；共享核心屏蔽取消跑到底落盘。
      async checkin(getAuth, _provider, opts = {}) {
        const signal = opts?.signal
        const cancelError = () => Object.assign(new Error("请求已取消"), { name: "AbortError", code: "cancelled" })
        if (signal?.aborted) throw cancelError()
        // 宿主的 getAuth 可能是同步/异步、也可能缺省；两种形状都归一成 auth | null。
        // 必须 Promise.resolve().then(...)：Promise.resolve(getAuth()) 里 getAuth() 先求值，
        // 同步抛在构造前就逃出 .catch，整个 hook 裸 reject（第四轮 L3/W3）。
        let getterError = null
        const passed = await Promise.resolve().then(() => (typeof getAuth === "function" ? getAuth() : null)).catch((error) => { getterError = error; return null })
        // 宿主明确报多账号歧义时不得回退磁盘「随便挑一个」再领：与 scheduler 同口径结构化返回。
        if (getterError?.code === "account_ambiguous" || getterError?.ambiguous) {
          return { outcome: "failed", message: SKIP_MESSAGE.ambiguous }
        }
        // 宿主传入的账号记录若缺字段（或只是 stub 的 {data:undefined}），回退到本插件的凭据链。
        // 凭据链的多账号歧义要与 scheduler 同口径：结构化 failed + 可操作文案，不裸抛给宿主。
        let auth = null
        if (isAuthRecord(passed)) auth = passed
        else {
          try {
            auth = await Promise.resolve().then(() => getStoredAuth())
          } catch (error) {
            if (isAbort(error, signal)) throw error
            if (error?.code === "account_ambiguous" || error?.ambiguous) {
              return { outcome: "failed", message: SKIP_MESSAGE.ambiguous }
            }
            auth = null
          }
        }
        if (signal?.aborted) throw cancelError()
        const eligible = ineligibleResult(auth)
        if (eligible) return eligible
        if (typeof auth !== "object") return { outcome: "failed", message: "站点登录已过期，请重新导入会话" }
        const directory = options?.checkinDirectory || input?.directory
        const scope = accountScope() || PROVIDER
        const runner = createCheckinRunner({
          directory, scope, fetchImpl, getAuth: () => auth,
          session: { ensure: ensureSession }, status: checkinStatus, claim: claimCheckin,
          jwtStillValid,
        })
        const tickP = runner.tick()
        // 共享核心独立于调用方跑到底：取消只让调用方脱离等待，绝不 abort 核心（否则 claim 已派发
        // 却因取消丢账本）。核对结论落在共享 promise 上，调用方是否已脱离都照常失效缓存。
        void tickP.then((out) => {
          if (out?.outcome === "claimed" || out?.outcome === "done") invalidateUsage()
        }, () => {})
        try {
          const out = await (signal ? new Promise((resolve, reject) => {
            const onSig = () => reject(Object.assign(new Error("请求已取消"), { name: "AbortError", code: "cancelled" }))
            if (signal.aborted) return onSig()
            signal.addEventListener("abort", onSig, { once: true })
            tickP.then(
              (v) => { signal.removeEventListener("abort", onSig); resolve(v) },
              (e) => { signal.removeEventListener("abort", onSig); reject(e) },
            )
          }) : tickP)
          return normalizeCheckinResult(out)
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

    // 0.4.0 起不返回 tool 钩子：magpie 不再为本插件开 MCP server，agent 看不到任何 omniai_* 工具。
    // 工具实现仍留在包内，只给 provider 卡片面板（签到/兑换）和测试用，凭据来源与取消语义不变。

    _internal: {
      PROVIDER, BASE, SITE, VERSION,
      loginWithPassword, loginFromBrowser, modelsForConfig, modelsForProvider, subscriptionWindows, pickKey, keyUsage, checkinStatus, claimCheckin,
      resetUsageCache: () => { SHARED.cache.clear(); SHARED.inflight.clear() },
      resetCatalogCache: () => catalog.clear(),
      createTools,
      tools,
    },
  }
  // 自动签到显式开启；宿主常驻期间运行，关闭 magpie 时不运行。
  // 单测/离线导入默认不启动；通过 plugin options 持久化开关。
  // 作用域 = 账号存储槽（宿主 keyFor），工厂期解析一次即可（调度循环归属当前槽位账号）。
  const checkinScope = options?.checkinAccount || accountScope() || PROVIDER
  if (options?.autoCheckin === true) {
    const loop = startAutoCheckin({
      // 插件实例重载时停旧循环，防止多实例共用账号重复签到。
      // 按目录停：用户改了 checkinAccount 后旧槽位的循环也必须停，否则两个循环并存（L2）。
      onBeforeStart: () => { stopAutoCheckin(checkinScope); stopAutoCheckinForDirectory(options?.checkinDirectory || input?.directory) },
      fetchImpl, getAuth: () => getStoredAuth(options?.checkinAccount ?? "", false),
      session: { ensure: ensureSession },
      status: checkinStatus,
      claim: async (...args) => {
        const result = await claimCheckin(...args)
        if (result?.outcome === "claimed" || result?.outcome === "done") invalidateUsage()
        return result
      },
      jwtStillValid, directory: options?.checkinDirectory || input?.directory,
      scope: checkinScope,
    })
    plugin._internal.autoCheckin = loop
  } else if (options?.autoCheckin === false) {
    // 关闭自动签到必须停掉本目录下所有循环：只停当前 scope 时，
    // 用户改过 checkinAccount 后旧槽位的循环仍在跑（第四轮 L2，实测 alive_after_disable=["omniai#slotA"]）。
    stopAutoCheckin(checkinScope)
    stopAutoCheckinForDirectory(options?.checkinDirectory || input?.directory)
  }
  // provider 卡片面板（magpie.panels）：签到日历/领取 + 兑换码兑换。
  // 回环服务只做传输壳，业务全部走同包工具（凭据、防重 claim、脱敏、取消语义都在工具层）。
  let panel = null
  let panelError = ""
  if (options?.ui !== false && input?.directory) {
    try {
      panel = await startCheckinPanel({
        port: options?.uiPort ?? 3500,
        tools,
        storeDir: input?.directory,
        listAccounts: async () => recordsOf(readStore(storePath(input?.directory))).map((r) => ({
          id: r.key,
          label: r.key.includes("#") ? "账号 " + r.key.slice(r.key.indexOf("#") + 1) : "OmniAI 账号",
        })),
        version: VERSION,
        gatewayPort: options?.gatewayPort ?? 3425,
      })
      plugin._internal.panel = panel
    } catch {
      panelError = "签到与兑换面板暂不可用，可继续使用同包工具"
      plugin._internal.panelError = panelError
    }
  }
  return plugin
}
