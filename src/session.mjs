// 会话纯函数 —— JWT 可用性判断与续期结果的合并语义
// index.mjs 仍保留自己的 ensureJwt 装配（需要 client.auth.set），这里提供无副作用纯函数供跨文件复用/测试。
import { jwtUsable } from "./auth.mjs"

// 是否值得尝试 refresh：无 refresh 就不是「会话过期」，不得标 expired
export function canRefresh(auth) {
  return String(auth?.refresh ?? "").trim().length > 0
}

// JWT 是否还能用于用户面 API（提前 60s 视为过期）
export function usableJwt(auth, nowMs = Date.now()) {
  return jwtUsable(auth, nowMs)
}

// refresh 返回值只合并到期/令牌字段，绝不携带 type:"success"（宿主合并语义）
export function mergeRefreshedAuth(auth, fresh) {
  const out = { ...(auth ?? {}) }
  if (fresh?.access) {
    const changed = String(fresh.access) !== String(auth?.access ?? "")
    out.access = String(fresh.access)
    // 新轮换的 access 绝不继承旧记录的过期时刻：expires_in 缺失时保留旧 expires
    // 会让 jwtUsable 永判过期 → 每次 ensure 再轮换，烧光一次性 refresh 链。
    if (changed && !(Number.isFinite(fresh?.expires) && fresh.expires > 0)) delete out.expires
  }
  if (fresh?.refresh) out.refresh = String(fresh.refresh)
  if (Number.isFinite(fresh?.expires) && fresh.expires > 0) out.expires = fresh.expires
  if (out.type === "success") delete out.type
  return out
}

// 需要续期时返回 refresh_token；否则返回空串（调用方据此决定是「续期」还是「会话不可用」）
export function refreshTokenOf(auth, nowMs = Date.now()) {
  if (usableJwt(auth, nowMs)) return ""
  return canRefresh(auth) ? String(auth.refresh) : ""
}
