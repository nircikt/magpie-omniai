// 凭据来源：magpie 的 plugin-auth.json（宿主登录后落盘的那一份，与插件自身请求用的是同一记录）。
// tool 钩子的 ctx 只有 abort/directory，宿主不保证向工厂注入 getAuth，也不保证有 client.auth.get()；
// 因此这里提供只读兜底：按明确存储键/身份选择；多账号缺省报歧义，绝不按保存时间换号。
// 唯一写凭据的地方是登录/续期，本模块只读，绝不回写。
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const PROVIDER_ID = "omniai"

export function configDir(env = process.env, dir) {
  if (dir) return dir
  if (env.MAGPIE_CONFIG_DIR) return env.MAGPIE_CONFIG_DIR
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

// 精确存储键优先；身份匹配必须唯一。缺省仅允许单账号，避免定时器/工具静默换号。
export function pickRecord(store, want = "", provider = PROVIDER_ID) {
  const all = recordsOf(store, provider)
  if (all.length === 0) return null
  const w = String(want ?? "").trim()
  let matches = all
  if ((!w || w === provider) && all.length > 1) {
    throw Object.assign(new Error("存在多个 OmniAI 账号，请指定 account（账号存储槽或邮箱）"), { code: "account_ambiguous", ambiguous: true })
  }
  if (w) {
    const exact = all.find((r) => r.key === w || r.key === `${provider}#${w}`)
    if (exact) return exact.auth
    matches = all.filter((r) => [r.auth?.accountId, r.auth?.uid, r.auth?.metadata?.email, r.auth?.metadata?.uid]
      .some((value) => value !== undefined && String(value).trim() === w))
  }
  if (matches.length > 1) {
    throw Object.assign(new Error("存在多个 OmniAI 账号，请指定 account（账号存储槽或邮箱）"), { code: "account_ambiguous", ambiguous: true })
  }
  return matches[0]?.auth ?? null
}

export function readStore(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8")) ?? {}
  } catch {
    return {}
  }
}

export function resolveScope({ dir, env = process.env, account = "" } = {}) {
  const store = readStore(storePath(dir, env))
  const auth = pickRecord(store, account)
  return recordsOf(store).find((r) => r.auth === auth)?.key ?? null
}

export function readAuthFile({ dir, env = process.env, account = "" } = {}) {
  return pickRecord(readStore(storePath(dir, env)), account)
}
