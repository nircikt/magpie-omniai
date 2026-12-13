// 凭据形状与登录结果 —— 只放与宿主契约相关的纯函数
//
// 契约要点（dsh-plugin-dev）：
//   - 凭据放顶层；静态 API key 用 {type:"api",key}（可移除）
//   - 登录成功项 type:"success" 必须最后写
//   - tokenOf 用 key || access（空串 key 不得挡住有效 access）
//   - 本插件的 refresh_token 只服务「额度读取」，不参与聊天鉴权，因此不会拿它覆盖 key

export function tokenOf(auth) {
  return auth?.key || auth?.access || ""
}

export function normalizeToken(raw) {
  return String(raw ?? "").trim().replace(/^Bearer\s+/i, "").trim()
}

export function successOf(creds) {
  const { type: _ignored, ...rest } = creds
  return { ...rest, type: "success" }
}

export function failedOf(error) {
  return { type: "failed", error: String(error?.message ?? error ?? "登录失败").slice(0, 500) }
}

export function mergedAuth(oldAuth, fresh) {
  return { ...(oldAuth ?? {}), ...fresh }
}

// 账号级串行锁（可选）：宿主未提供 client.auth.lock 时退化为直接执行。
// 实测宿主对未知方法返回 {data:undefined} 的 stub 而非 undefined——typeof 检测会命中假锁，
// callback 根本不会执行（实测 callbackRan=false）。因此 lock 之后必须校验回调真的跑过；
// 没跑就自己执行，绝不静默吞掉。
export function withAccountLock(client, accountPath, fn) {
  let callbackRan = false
  const run = async () => {
    callbackRan = true
    return fn(undefined)
  }
  if (typeof client?.auth?.lock !== "function") return run()
  return Promise.resolve(client.auth.lock({ path: { id: accountPath } }, run))
    .then((res) => (callbackRan ? res : run()))
    .catch((error) => (callbackRan ? Promise.reject(error) : run()))
}

// 从 JWT payload 的 exp 推算毫秒到期；非三段/无 exp/解析失败回 0（调用方不得把 0 当「已过期」）。
export function jwtExpiresMs(token) {
  const parts = String(token ?? "").split(".")
  if (parts.length !== 3) return 0
  try {
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"))
    const exp = Number(payload?.exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
  } catch { return 0 }
}

// JWT 是否仍可用（提前 60s 视为过期）
export function jwtUsable(auth, nowMs = Date.now()) {
  const jwt = String(auth?.access ?? "")
  if (!jwt) return false
  const exp = Number(auth?.expires)
  if (Number.isFinite(exp) && exp > 0) return exp - nowMs > 60_000
  return true
}
