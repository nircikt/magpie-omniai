// 从本机浏览器导入站点登录态（只读，仅在用户主动选择「从浏览器导入」时执行）
//
// 目的：用户已经在 Chrome/Edge 里登录了 sub.omniai.cc，签到/兑换需要站点 JWT。
// 让用户「不用每天打开网站」的前提是插件自己能拿到这份会话，而不是要用户去 F12 抄 token。
//
// 做法：离线读 Chromium 的 Local Storage（LevelDB），只取固定 origin（sub.omniai.cc）下的
// `auth_token`（JWT）、`auth_user`（账号 JSON）、`refresh_token`、`token_expires_at`
// （key 名与站点前端 bundle .probe/index.js 中常量一致：Je="auth_token", cn="auth_user",
//  Ie="refresh_token", Ye="token_expires_at"）。
// 逐个候选调 GET /api/v1/auth/me 验证归属；有 expectedKey 时再调 GET /api/v1/keys
// 确认该现有 API Key 确属该账号。**绝不创建 Key，绝不主动刷新/消耗 refresh_token。**
//
// 铁律：
// - 只读浏览器文件（leveldb 层先复制到临时目录再解析）；绝不写浏览器目录，不扫其它网站凭据。
// - origin 只允许 SITE（https://sub.omniai.cc）；其它 origin 直接拒绝。
// - token / 邮箱全文绝不进日志与错误消息；对外摘要只给掩码。
// - ok 的判定必须同时满足：HTTP 2xx + 严格成功信封 + 可信用户 id。
//   200 信封里的字符串业务码（如 AUTH_UNAUTHORIZED）不能被 numOrNull→null 吞成成功。
// - HTTP 401 才算这枚候选失效（dead）；403 / 5xx / 网络抖动是 inconclusive。
// - abort 贯穿请求与 body 读取；单请求 45s 超时（超时按 inconclusive 处理，外部 abort 抛 AbortError）。
// - 多个不同账号都通过验证且没有 expectedUid/expectedEmail/expectedKey 指明 → ambiguous_accounts，
//   绝不按「最近 profile」任选。
// - 没有候选 / 全部失效 → 返回 { ok:false }，由调用方决定是否提示用户登录，绝不抛未捕获错误。
// - B1：过期/临期 access 但带可用 refresh_token 的候选是「可续期会话」，绝不整枚跳过：
//   仍走 GET 验证；服务端判死（过期票的预期结果）时用同 profile 的 auth_user 做本地归属
//   证据收留，导入 access+refresh+expires 交宿主续期（renewable:true）。无 refresh 的过期
//   候选仍直接拒绝；403/5xx 仍 inconclusive，绝不凭本地证据收留。本模块绝不消耗 refresh。
//   B1: an expired access WITH a usable refresh ticket is a renewable session, never
//   skipped wholesale. Server-dead (the expected verdict for an expired ticket) falls
//   back to local auth_user ownership evidence; the host renews via the imported ticket.
import { existsSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { SITE, API } from "./provider.mjs"
import { readLocalStorageDir } from "./leveldb.mjs"
import { numOrNull, listOf } from "./omniai-api.mjs"

const ORIGIN = SITE
const TOKEN_KEY = "auth_token"
const USER_KEY = "auth_user"
const REFRESH_KEY = "refresh_token"
const EXPIRES_KEY = "token_expires_at"
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
const VERIFY_TIMEOUT_MS = 45_000

// 200 信封里的认证失败业务码（大小写不敏感）；数字 401 / "401" 同样算认证失败
const AUTH_BUSINESS_CODES = new Set([
  "AUTH_UNAUTHORIZED", "UNAUTHORIZED", "INVALID_TOKEN", "TOKEN_EXPIRED",
  "SESSION_EXPIRED", "TOKEN_INVALID", "AUTH_INVALID_TOKEN",
])
function isAuthBusinessCode(code) {
  if (numOrNull(code) === 401) return true
  return AUTH_BUSINESS_CODES.has(String(code ?? "").trim().toUpperCase())
}

// 严格成功信封：站点成功形状是 {code:0,message:"success",data}；只认 code===0|"0"，
// 或无 code 时显式 success:true。code 非 0（含 200、字符串业务码）一律不算成功。
function envelopeSuccess(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.success === false) return false
  const code = payload.code
  if (code === undefined) return payload.success === true
  return code === 0 || code === "0"
}

function abortError() {
  return Object.assign(new Error("aborted"), { name: "AbortError" })
}
function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError()
}

// 邮箱掩码：只留首字符与域名，避免把完整邮箱写进日志
export function maskEmail(value) {
  const s = String(value ?? "").trim()
  const at = s.indexOf("@")
  if (at <= 0) return s ? "***" : ""
  return `${s[0]}***${s.slice(at)}`
}

// JWT 的 exp（秒）→ 毫秒；拿不到就返回 null（绝不编造过期时间）
export function jwtExpiresMs(jwt) {
  const parts = String(jwt ?? "").split(".")
  if (parts.length !== 3) return null
  try {
    const json = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")
    const exp = numOrNull(JSON.parse(json)?.exp)
    if (exp === null || exp <= 0) return null
    return exp * 1000
  } catch { return null }
}

function userDataDirs(env, home) {
  const local = env.LOCALAPPDATA || join(home, "AppData", "Local")
  const roaming = env.APPDATA || join(home, "AppData", "Roaming")
  if (process.platform === "win32") {
    return [
      join(local, "Google", "Chrome", "User Data"),
      join(local, "Microsoft", "Edge", "User Data"),
      join(local, "BraveSoftware", "Brave-Browser", "User Data"),
      join(local, "Chromium", "User Data"),
      join(local, "Vivaldi", "User Data"),
      join(roaming, "Opera Software", "Opera Stable"),
    ]
  }
  if (process.platform === "darwin") {
    const base = join(home, "Library", "Application Support")
    return [
      join(base, "Google", "Chrome"),
      join(base, "Microsoft Edge"),
      join(base, "BraveSoftware", "Brave-Browser"),
      join(base, "Chromium"),
    ]
  }
  const cfg = env.XDG_CONFIG_HOME || join(home, ".config")
  return [
    join(cfg, "google-chrome"),
    join(cfg, "microsoft-edge"),
    join(cfg, "chromium"),
    join(cfg, "BraveSoftware", "Brave-Browser"),
  ]
}

// 候选 profile 的 leveldb 目录；按最近修改时间从新到旧（最近用过的浏览器优先）
export function browserProfileDirs({ env = process.env, home = homedir(), limit = 12 } = {}) {
  const out = []
  for (const root of userDataDirs(env, home)) {
    if (!existsSync(root)) continue
    let entries = []
    try { entries = readdirSync(root, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      // Opera 的 Local Storage 直接在 root 下；其余在 profile 子目录下
      const candidates = entry.name === "Default" || /^Profile \d+$/i.test(entry.name) || entry.name === "Guest Profile"
        ? [join(root, entry.name, "Local Storage", "leveldb")]
        : []
      for (const dir of candidates) {
        if (!existsSync(dir)) continue
        let mtime = 0
        try { mtime = statSync(dir).mtimeMs } catch { /* 读不到时间就排最后 */ }
        out.push({ dir, mtime })
      }
    }
    const direct = join(root, "Local Storage", "leveldb")
    if (existsSync(direct)) {
      let mtime = 0
      try { mtime = statSync(direct).mtimeMs } catch { /* 同上 */ }
      out.push({ dir: direct, mtime })
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, limit).map((x) => x.dir)
}

function looksLikeJwt(value) {
  const s = String(value ?? "").trim()
  return /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(s)
}

// 只读收集候选：{ token, user, refresh, expiresAt, dir }[]，按 profile 新鲜度排序、按 token 去重。
// 只读指定 origin（且必须是本站）的 key，不读其它网站凭据。
export function collectSessionCandidates({ dirs = [], origin = ORIGIN } = {}) {
  if (origin !== ORIGIN) return []
  const seen = new Set()
  const out = []
  for (const dir of dirs) {
    let read
    try { read = readLocalStorageDir(dir, origin, [TOKEN_KEY, USER_KEY, REFRESH_KEY, EXPIRES_KEY]) } catch { continue }
    const token = String(read?.values?.[TOKEN_KEY] ?? "").trim()
    if (!looksLikeJwt(token) || seen.has(token)) continue
    seen.add(token)
    let user = null
    try { user = JSON.parse(String(read?.values?.[USER_KEY] ?? "null")) } catch { user = null }
    out.push({
      token,
      user: user && typeof user === "object" ? user : null,
      refresh: String(read?.values?.[REFRESH_KEY] ?? "").trim(),
      expiresAt: String(read?.values?.[EXPIRES_KEY] ?? "").trim(),
      dir,
    })
  }
  return out
}

// body 读取也受 abort 管辖：即使 fetch mock/实现不理会 signal，abort 一到立刻抛 AbortError
async function readBodyWithAbort(res, signal) {
  throwIfAborted(signal)
  const bodyPromise = Promise.resolve().then(() =>
    typeof res?.text === "function" ? res.text() : res?.json())
  bodyPromise.catch(() => {})   // race 输掉后避免 unhandled rejection
  if (!signal) return await bodyPromise
  let onAbort
  const abortPromise = new Promise((_, reject) => {
    onAbort = () => reject(abortError())
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    return await Promise.race([bodyPromise, abortPromise])
  } finally {
    signal.removeEventListener?.("abort", onAbort)
  }
}

// fetch 本身也要能被 abort/超时打断（真实 fetch 会理会 signal；这里兜底不理会 signal 的实现）
const ABORT_SENTINEL = Symbol("aborted")
function abortRace(signal) {
  let onAbort
  const promise = new Promise((resolve) => {
    onAbort = () => resolve(ABORT_SENTINEL)
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  return { promise, cleanup: () => signal.removeEventListener?.("abort", onAbort) }
}

// 带鉴权的 GET + 严格信封判定（auth/me 与 keys 共用）。
// 返回 { state:"ok", data, status } | { state:"dead"|"inconclusive", status?, reason? }
// 外部 signal abort → 抛 AbortError；内部 45s（可配）超时 → inconclusive/timeout。
async function authorizedGet(fetchImpl, url, token, { signal, timeoutMs = VERIFY_TIMEOUT_MS } = {}) {
  throwIfAborted(signal)
  const ctrl = new AbortController()
  const merged = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  let timedOut = false
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; ctrl.abort() }, timeoutMs) : null
  try {
    let res
    const fetchPromise = Promise.resolve().then(() => fetchImpl(url, {
      method: "GET",
      redirect: "error",
      headers: {
        accept: "application/json", "user-agent": UA,
        origin: ORIGIN, referer: `${ORIGIN}/`,
        authorization: `Bearer ${token}`,
      },
      signal: merged,
    }))
    fetchPromise.catch(() => {})   // race 输掉后避免 unhandled rejection
    const race = abortRace(merged)
    try {
      const out = await Promise.race([fetchPromise, race.promise])
      if (out === ABORT_SENTINEL) {
        if (signal?.aborted) throw abortError()
        return { state: "inconclusive", reason: timedOut ? "timeout" : "aborted" }
      }
      res = out
    } catch (error) {
      if (signal?.aborted) throw abortError()
      if (timedOut) return { state: "inconclusive", reason: "timeout" }
      if (error?.name === "AbortError") throw error
      return { state: "inconclusive", reason: "network" }
    } finally {
      race.cleanup()
    }
    const status = Number(res?.status ?? 0)
    throwIfAborted(signal)
    if (!(status >= 200 && status < 300)) {
      try { res?.body?.cancel?.()?.catch?.(() => {}) } catch { /* no body retained */ }
      return { state: status === 401 ? "dead" : "inconclusive", status }
    }
    let raw = ""
    try {
      raw = await readBodyWithAbort(res, merged)
    } catch (error) {
      if (signal?.aborted) throw abortError()
      if (timedOut) return { state: "inconclusive", reason: "timeout" }
      if (merged.aborted || error?.name === "AbortError") throw abortError()
      raw = ""   // body 读失败仍可按 status 分类（401 dead 等）
    }
    throwIfAborted(signal)
    let payload = null
    try { payload = typeof raw === "string" ? JSON.parse(raw) : (raw ?? null) } catch { payload = null }
    if (!payload || typeof payload !== "object") return { state: "inconclusive", status, reason: "shape" }
    if (!envelopeSuccess(payload)) {
      // 字符串业务码（AUTH_UNAUTHORIZED 等）先于任何数值归一判定，绝不被 numOrNull→null 吞掉
      const code = payload.code
      if (code !== undefined && code !== null && isAuthBusinessCode(code)) return { state: "dead", status }
      return { state: "inconclusive", status, reason: "envelope" }
    }
    return { state: "ok", data: payload.data, status }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// 验证一枚候选：GET /api/v1/auth/me。
// ok 必须同时满足：HTTP 2xx + 严格成功信封 + 可信用户 id（正整数）。
// 返回 { state:"ok"|"dead"|"inconclusive", data?, status?, reason? }
export async function verifyCandidate(fetchImpl, token, { signal, timeoutMs = VERIFY_TIMEOUT_MS } = {}) {
  const verdict = await authorizedGet(fetchImpl, `${API}/auth/me`, token, { signal, timeoutMs })
  if (verdict.state !== "ok") return verdict
  const data = verdict.data
  if (!data || typeof data !== "object") return { state: "inconclusive", status: verdict.status, reason: "shape" }
  const uid = numOrNull(data.id)
  if (uid === null || !Number.isSafeInteger(uid) || uid <= 0) {
    return { state: "inconclusive", status: verdict.status, reason: "identity" }
  }
  return { state: "ok", data, status: verdict.status }
}

// 验证 expectedKey 确属该 JWT 对应账号：只调 GET /api/v1/keys，绝不 POST 创建。
// 返回 { state:"ok", record, status } | { state:"mismatch", status } | dead/inconclusive 透传
async function verifyKeyOwnership(fetchImpl, token, expectedKey, { signal, timeoutMs } = {}) {
  const verdict = await authorizedGet(fetchImpl, `${API}/keys`, token, { signal, timeoutMs })
  if (verdict.state !== "ok") return verdict
  const record = listOf(verdict.data).find((k) => k && typeof k === "object" && String(k.key ?? "") === expectedKey)
  if (!record) return { state: "mismatch", status: verdict.status }
  return { state: "ok", record, status: verdict.status }
}

// refresh 候选形状门槛：非空、无空白、至少 16 字符的不透明 token。
// 注意：refresh 字段只有在同 profile 的 access token 已通过「严格成功信封 + 可信 id」的
// /auth/me 验证后才输出；这仅确认 access 的用户归属，不宣称 refresh 已经服务端验证。
// 本模块绝不主动调 /auth/refresh 消耗它。
function usableRefresh(value) {
  const s = String(value ?? "").trim()
  if (s.length < 16 || s.length > 8192 || !/^[A-Za-z0-9._~+\/-]+=*$/.test(s)) return ""
  return s
}

// 候选过期时间：优先 JWT exp；缺失时退回站点写的 token_expires_at（epoch 毫秒）
function candidateExpiresMs(candidate) {
  const fromJwt = jwtExpiresMs(candidate.token)
  if (fromJwt !== null) return fromJwt
  const stored = numOrNull(candidate.expiresAt)
  return stored !== null && stored > 0 ? stored : null
}

// B1 本地归属证据：同 profile、同 origin 的 auth_user。id 的可信门槛与服务器数据完全一致
// （正安全整数）；拿不到可信身份绝不收留（宁可不导入，也不拿身份不明的会话）。
// Local ownership evidence for a renewable (server-dead) candidate: the auth_user
// stored beside the token. The id must pass the same trust gate as server data.
function localIdentity(candidate) {
  const user = candidate.user
  if (!user || typeof user !== "object" || Array.isArray(user)) return null
  const id = numOrNull(user.id)
  if (id === null || !Number.isSafeInteger(id) || id <= 0) return null
  return { id, email: typeof user.email === "string" ? user.email : "" }
}

function accountSummaries(entries) {
  return entries.map((v) => ({
    uid: v.data.id,
    email: maskEmail(v.data.email ?? ""),
  }))
}

// 主入口：仅在用户主动选择导入时调用。找到通过验证且归属明确的站点会话。
// 可选 expectedUid / expectedEmail / expectedKey：
//   - expectedUid/expectedEmail 不匹配的候选绝不采纳（宁可不导入，也不拿别的账号）。
//   - expectedKey 会经 GET /api/v1/keys 验证确属该账号后才合并进结果；匹配失败绝不采纳。
//   - 多个不同账号通过验证且没有明确选择 → { ok:false, reason:"ambiguous_accounts", accounts:[掩码摘要] }。
// 返回 { ok:true, access, expires?, email?, uid, balance?, refresh?, key?, keyRecord?, renewable?, source:"browser" }
//   或 { ok:false, reason, tried, accounts? }
//   renewable:true 表示 access 已被服务端判死、凭本地 auth_user 归属证据收留的可续期会话：
//   必带 refresh 与（已知的）expires，不带 key/keyRecord/balance，交宿主续期后使用。
export async function importSiteSession({
  fetchImpl, dirs, signal, origin = ORIGIN,
  expectedUid, expectedEmail, expectedKey, timeoutMs = VERIFY_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== "function") return { ok: false, reason: "no_fetch", tried: 0 }
  if (origin !== ORIGIN) return { ok: false, reason: "origin_not_allowed", tried: 0 }
  throwIfAborted(signal)
  const profiles = Array.isArray(dirs) ? dirs : browserProfileDirs()
  const candidates = collectSessionCandidates({ dirs: profiles, origin })
  if (!candidates.length) return { ok: false, reason: "no_browser_session", tried: 0 }

  const wantUid = expectedUid !== undefined && expectedUid !== null && String(expectedUid).trim() !== ""
    ? String(expectedUid).trim() : null
  const wantEmail = expectedEmail !== undefined && expectedEmail !== null && String(expectedEmail).trim() !== ""
    ? String(expectedEmail).trim().toLowerCase() : null
  const wantKey = typeof expectedKey === "string" && expectedKey.trim() ? expectedKey.trim() : null

  let tried = 0
  let inconclusive = 0
  const verified = []
  for (const candidate of candidates) {
    throwIfAborted(signal)
    const expires = candidateExpiresMs(candidate)
    const refresh = usableRefresh(candidate.refresh)
    const expired = expires !== null && expires - Date.now() < 60_000
    // B1：无 refresh 的过期/临期候选仍不值得试（死票规则不变）；带可用 refresh 的过期候选
    // 是可由宿主续期的会话，必须进入验证流程，绝不整枚跳过（聊天用静态 Key，导入无副作用）。
    // No refresh + expired access: still rejected outright. Expired access WITH a usable
    // refresh ticket: a renewable session the host can renew, so it must be surfaced.
    if (expired && !refresh) continue
    tried += 1
    const verdict = await verifyCandidate(fetchImpl, candidate.token, { signal, timeoutMs })
    if (verdict.state === "dead") {
      // 服务端判死（过期票的预期结果）。仅当「本地已过期 + refresh 可用」时，用同 profile
      // 的 auth_user 做本地归属证据收留可续期会话；绝不在此调 /auth/refresh 消耗 refresh。
      // 403/5xx 等 inconclusive 不走此路径：站点未表态时绝不凭本地证据收留。
      if (expired && refresh) {
        const local = localIdentity(candidate)
        if (local) {
          const uid = String(local.id)
          const email = String(local.email ?? "").trim().toLowerCase()
          if (wantUid !== null && uid !== wantUid) continue
          if (wantEmail !== null && email !== wantEmail) continue
          // expectedKey 无法用死票 GET /keys 验证：必须有 uid/email 期望锚定 Key 归属才收留，
          // 否则宁可不导入（Key 归属未经验证绝不采纳）。
          if (wantKey && wantUid === null && wantEmail === null) continue
          verified.push({ candidate, data: local, expires, localOnly: true })
        }
      }
      continue
    }
    if (verdict.state === "inconclusive") { inconclusive += 1; continue }
    const uid = String(verdict.data.id)
    const email = String(verdict.data.email ?? "").trim().toLowerCase()
    if (wantUid !== null && uid !== wantUid) continue
    if (wantEmail !== null && email !== wantEmail) continue
    verified.push({ candidate, data: verdict.data, expires })
  }

  if (!verified.length) {
    if (wantUid !== null || wantEmail !== null) return { ok: false, reason: "expected_account_not_found", tried }
    return {
      ok: false,
      reason: inconclusive > 0 && tried > 0 ? "site_unreachable" : "session_expired",
      tried,
    }
  }

  // 按 uid 去重：同账号多 profile 只算一个账户。服务器验证过的证据强于本地 auth_user：
  // 同账号同时有两种证据时保留前者（本地收留只是可续期兜底，不冒充已验证会话）。
  // Dedupe by uid; server-verified evidence outranks local-only renewable evidence.
  const byUid = new Map()
  for (const v of verified) {
    const uid = String(v.data.id)
    const prev = byUid.get(uid)
    if (!prev || (prev.localOnly && !v.localOnly)) byUid.set(uid, v)
  }

  let chosen = null
  let keyRecord = null
  let keyChecked = false
  if (byUid.size === 1) {
    chosen = [...byUid.values()][0]
  } else if (wantKey) {
    // expectedKey 本身可以指认账号：逐账号 GET /keys 找这把 Key 的主人
    const owners = []
    let keyInconclusive = 0
    for (const v of byUid.values()) {
      throwIfAborted(signal)
      const check = await verifyKeyOwnership(fetchImpl, v.candidate.token, wantKey, { signal, timeoutMs })
      if (check.state === "ok") { owners.push(v); keyRecord = check.record }
      else if (check.state === "inconclusive") keyInconclusive += 1
    }
    if (owners.length === 1) { chosen = owners[0]; keyChecked = true }   // keyRecord 即唯一 owner 的记录
    else if (owners.length > 1) {
      return { ok: false, reason: "ambiguous_accounts", tried, accounts: accountSummaries(owners) }
    } else {
      return { ok: false, reason: keyInconclusive > 0 ? "site_unreachable" : "expected_key_not_found", tried }
    }
  } else {
    // 多账号且没有任何明确选择：绝不按最近 profile 任选
    return { ok: false, reason: "ambiguous_accounts", tried, accounts: accountSummaries([...byUid.values()]) }
  }

  // localOnly（可续期兜底）的 access 已被服务端判死，GET /keys 必然 401：跳过 Key 验证，
  // 也不把 Key 冒充成已验证（调用方沿用自有 Key）。归属由循环里的 uid/email 期望锚定。
  // A local-only renewable candidate has a server-dead access: GET /keys can only 401.
  // Skip key verification and never claim the key as verified; the caller keeps its own.
  if (wantKey && !keyChecked && !chosen.localOnly) {
    throwIfAborted(signal)
    const check = await verifyKeyOwnership(fetchImpl, chosen.candidate.token, wantKey, { signal, timeoutMs })
    if (check.state !== "ok") {
      return {
        ok: false,
        reason: check.state === "dead" ? "session_expired"
          : check.state === "inconclusive" ? "site_unreachable"
          : "expected_key_not_found",
        tried,
      }
    }
    keyRecord = check.record
  }

  const data = chosen.data
  const email = typeof data.email === "string" ? data.email.trim() : ""
  // 本地收留的可续期会话不带余额：auth_user 里的 balance 是陈旧快照，绝不冒充当前读数。
  // A local-only renewable session carries no balance: the stored one is a stale snapshot.
  const balance = chosen.localOnly ? null : numOrNull(data.balance)
  const refresh = usableRefresh(chosen.candidate.refresh)
  return {
    ok: true,
    access: chosen.candidate.token,
    ...(chosen.expires !== null ? { expires: chosen.expires } : {}),
    ...(email ? { email } : {}),
    uid: data.id,
    ...(balance !== null ? { balance } : {}),
    // refresh 随已验证会话或可续期兜底会话输出；本模块绝不主动刷新/消耗它。
    // The refresh ticket rides along for the host to renew; never spent here.
    ...(refresh ? { refresh } : {}),
    // renewable:true —— access 已死、凭本地归属证据收留的可续期会话；Key 未经本轮 GET
    // 验证，不合并 key/keyRecord，宿主按 expires+refresh 续期后即可正常使用。
    ...(chosen.localOnly ? { renewable: true } : {}),
    ...(wantKey && !chosen.localOnly ? { key: wantKey, keyRecord } : {}),
    source: "browser",
  }
}

export const BROWSER_SESSION_EXPORTS = ["browserProfileDirs", "collectSessionCandidates", "verifyCandidate", "importSiteSession", "maskEmail", "jwtExpiresMs"]