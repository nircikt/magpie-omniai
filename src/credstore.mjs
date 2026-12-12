// 凭据来源：magpie 的 plugin-auth.json（宿主登录后落盘的那一份，与插件自身请求用的是同一记录）。
// tool 钩子的 ctx 只有 abort/directory，宿主不保证向工厂注入 getAuth，也不保证有 client.auth.get()；
// 因此这里提供只读兜底：先按 provider 精确键、再按 `omniai#<slot>` 前缀匹配，取最近保存的一条。
// 唯一写凭据的地方是登录/续期，本模块只读，绝不回写。
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const PROVIDER_ID = "omniai"

export function configDir(env = process.env, dir) {
  if (dir) return dir
  if (env.MAGPIE_CONFIG) return env.MAGPIE_CONFIG
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie")
}

export function storePath(dir, env = process.env) {
  return join(configDir(env, dir), "plugin-auth.json")
}

export function recordsOf(store, provider = PROVIDER_ID) {
  if (!store || typeof store !== "object") return []
  return Object.keys(store)
    .filter((k) => k === provider || k.startsWith(`${provider}#`))
    .map((k) => ({ key: k, auth: store[k] }))
    .filter((r) => r.auth && typeof r.auth === "object")
}

// 多账号：缺省取「最近保存」的一条；给了 account 就精确匹配存储键 / 槽名 / 身份字段，
// 匹配不到返回 null（由调用方报错并列账号），绝不静默落到别的账号上。
export function pickRecord(store, want = "", provider = PROVIDER_ID) {
  const all = recordsOf(store, provider)
  if (all.length === 0) return null
  const w = String(want ?? "").trim()
  if (w) {
    return all.find((r) => r.key === w || r.key === `${provider}#${w}` || String(r.auth?.accountId ?? r.auth?.uid ?? r.auth?.metadata?.email ?? "") === w)?.auth ?? null
  }
  return [...all].sort((a, b) => String(b.auth?.metadata?.savedAt ?? "").localeCompare(String(a.auth?.metadata?.savedAt ?? "")))[0].auth
}

export function readStore(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8")) ?? {}
  } catch {
    return {}
  }
}

export function readAuthFile({ dir, env = process.env, account = "" } = {}) {
  return pickRecord(readStore(storePath(dir, env)), account)
}
