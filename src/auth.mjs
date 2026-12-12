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

// 账号级串行锁（可选）：宿主未提供 client.auth.lock 时退化为直接执行
export function withAccountLock(client, accountPath, fn) {
  if (typeof client?.auth?.lock !== "function") return fn(undefined)
  return client.auth.lock({ path: { id: accountPath } }, async (stored) => fn(stored))
}

// JWT 是否仍可用（提前 60s 视为过期）
export function jwtUsable(auth, nowMs = Date.now()) {
  const jwt = String(auth?.access ?? "")
  if (!jwt) return false
  const exp = Number(auth?.expires)
  if (Number.isFinite(exp) && exp > 0) return exp - nowMs > 60_000
  return true
}
