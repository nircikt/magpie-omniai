// 兑换提交独占 claim（AO1/AO2/AO5）：非幂等写（卡密兑换）在调上游之前落盘独占记录。
// pending/success/损坏记录一律阻止重提；只有「确定未发出/确定被拒」的失败才释放；无 TTL 解锁。
// claim 写失败 → 零上游执行。文件只存哈希与状态，绝不存卡密明文/Key/JWT。
import { openSync, writeFileSync, readFileSync, fsyncSync, closeSync, mkdirSync, unlinkSync, renameSync } from "node:fs"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { workDir } from "./scheduler.mjs"

export function claimDir(directory) {
  return join(workDir(directory), "omniai-redeem-claims")
}

export function claimId(account, code) {
  return createHash("sha256").update(`${String(account ?? "")}\u0000${String(code ?? "")}`).digest("hex").slice(0, 32)
}

export function claimPath(directory, account, code) {
  return join(claimDir(directory), `${claimId(account, code)}.json`)
}

// 返回 {ok:true,path} = 拿到独占提交权；{ok:false,reason} = 被阻止（pending/already_redeemed/claim_io）。
export function acquireClaim(directory, account, code) {
  const dir = claimDir(directory)
  const path = claimPath(directory, account, code)
  try { mkdirSync(dir, { recursive: true }) } catch { return { ok: false, reason: "claim_io" } }
  const record = { state: "pending", at: new Date().toISOString(), id: claimId(account, code) }
  let fd
  try {
    fd = openSync(path, "wx")
  } catch (error) {
    if (error?.code === "EEXIST") {
      let existing = null
      try { existing = JSON.parse(readFileSync(path, "utf8")) } catch { /* 损坏 → 保守阻止 */ }
      return { ok: false, reason: existing?.state === "success" ? "already_redeemed" : "pending", path }
    }
    return { ok: false, reason: "claim_io" }
  }
  try {
    writeFileSync(fd, JSON.stringify(record))
    fsyncSync(fd)
  } catch {
    try { unlinkSync(path) } catch { /* 留给下次保守判定 */ }
    return { ok: false, reason: "claim_io" }
  } finally {
    try { closeSync(fd) } catch { /* 已关 */ }
  }
  return { ok: true, path }
}

// 同一账号的多个稳定身份（uid 账本键 + Key 凭据键）必须一起占位：只按 accountKeyOf 落一份时，
// 「uid 有/无」两种记录形状会各拿一份 claim，同码端到端双 POST（签到侧早已双身份防同一分裂）。
// 任一身份被阻止即整体阻止，并回收本次刚建立的占位（确定未派发，可安全释放）。
export function acquireClaimForIdentities(directory, identities, code) {
  const unique = [...new Set((Array.isArray(identities) ? identities : [identities]).filter((id) => typeof id === "string" && id))]
  if (!unique.length) return { ok: false, reason: "claim_io", paths: [] }
  const paths = []
  for (const identity of unique) {
    const claim = acquireClaim(directory, identity, code)
    if (!claim.ok) {
      for (const path of paths) settleClaim(path, "failed_definite")
      return { ...claim, paths: [] }
    }
    paths.push(claim.path)
  }
  return { ok: true, path: paths[0], paths }
}

// state: "success"（保留，永久阻止同码重提）| "failed_definite"（确定未发出/确定被拒 → 释放可重试）。
// 返回 false 表示落盘/释放失败：调用方必须如实上报（claim 仍 pending），不得静默吞掉。
export function settleClaim(path, state) {
  const tmp = `${path}.tmp-${process.pid}`
  try {
    if (state === "failed_definite") { unlinkSync(path); return true }
    const fd = openSync(tmp, "w")
    try {
      writeFileSync(fd, JSON.stringify({ state, at: new Date().toISOString() }))
      fsyncSync(fd)
    } finally { closeSync(fd) }
    renameSync(tmp, path)
    return true
  } catch {
    try { unlinkSync(tmp) } catch { /* 临时文件清理失败留给下次保守判定 */ }
    return false
  }
}