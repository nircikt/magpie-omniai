// audit4-session —— 第三轮独立审计（会话续期方向）确证缺陷的红回归门。
// 全部 import 真实源码；注入 refreshFn / 临时目录 / resetSessionManager 隔离全局态，零外网、零宿主写回。
// 断言「正确行为」，故在当前 0.3.2 源码上确证缺陷使测试 FAIL（红）。
//
// 确证缺陷：
//   A1 binding 形态敏感：session-manager 用裸 JSON.stringify + ?? 语义算 digest，
//      数字 uid 与字符串 uid（session-store text() 归一化后视为同账号）产生不同 digest，
//      不同锁/单飞/索引 -> 同枚一次性 refresh 被消费两次，第二槽 invalid_grant 且无法收养。
//   A2 writeIndexEntry 索引锁竞争静默跳过：重试预算 20×25ms≈500ms 后 if(!lock) return，
//      effectiveDigest(旧票收养键)条目丢失；跨进程/跨槽旧票持有者唯一收养通道是磁盘索引
//      （lastGood 仅进程内），索引丢链 -> 重消费已死的一次性 refresh。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, renameSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { createSessionManager, resetSessionManager, readIndexMerged } from "../src/session-manager.mjs"
import { createSessionStore } from "../src/session-store.mjs"
import { acquireLock, releaseLock } from "../src/scheduler.mjs"

const tempDir = () => mkdtempSync(join(tmpdir(), "omniai-audit4-session-"))
const identity = { key: "sk-fixture-key", accountId: "fixture@example.invalid", metadata: { email: "fixture@example.invalid" } }
const rec = (access, refresh, expires, extra = {}) => ({ type: "oauth", ...identity, access, refresh, expires, ...extra })
const H = (s) => createHash("sha256").update(s).digest("hex")

// ---------------------------------------------------------------------------
// A1 —— binding 形态敏感导致同枚一次性 refresh 双消费（src/session-manager.mjs:117,159,234）
// recA：密码登录形态，metadata.uid 为数字 42，无顶层 uid。
// recB：uid 为字符串 "42" 且在顶层。session-store text() 把两者归一化为同 binding，
// 但 session-manager 裸 JSON.stringify([...,42,...]) vs ([...,"42",...]) 产生不同 digest。
// 正确行为：同账号同枚 refresh 恰消费一次，第二槽收养活链 R1。
// ---------------------------------------------------------------------------
test("A1 numeric-vs-string uid of the SAME account must not double-consume a one-time refresh", { timeout: 15000 }, async () => {
  resetSessionManager()
  const directory = tempDir()
  const consumed = new Set()
  const calls = []
  try {
    const recA = rec("A0", "R0", 1, { metadata: { email: "fixture@example.invalid", uid: 42 } })
    const recB = rec("A0", "R0", 1, { uid: "42" })
    // 佐证：session-store 视 recA/recB 为同 binding（cross-write 成功要求 bindingOf 相等）。
    const store = createSessionStore({})
    assert.equal(store.write("slot", recB, recA), true, "session-store 应视数字/字符串 uid 为同账号 binding")

    const refreshFn = async (_fetch, refresh) => {
      calls.push(refresh)
      if (consumed.has(refresh)) throw Object.assign(new Error("invalid_grant: refresh already used"), { code: "invalid_grant", status: 401 })
      consumed.add(refresh)
      return { access: "A1", refresh: "R1", expires: Date.now() + 3600_000 }
    }
    const slots = { sA: recA, sB: recB }
    const mgr = createSessionManager({
      directory,
      readAuth: async (scope) => slots[scope] ?? null,
      persist: async (scope, merged) => { slots[scope] = merged; return true },
      refreshFn,
    })
    const a = await mgr.ensure(recA, { scope: "sA" })
    assert.equal(a.refresh, "R1")
    const b = await mgr.ensure(recB, { scope: "sB" }).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }))
    assert.equal(calls.length, 1, `同枚一次性 refresh 被消费 ${calls.length} 次（binding 形态分裂 digest）：calls=${JSON.stringify(calls)}`)
    assert.equal(b.ok, true, `第二槽未能收养活链：${b.e?.code ?? b.e?.name}`)
    assert.equal(b.v?.refresh, "R1")
  } finally {
    resetSessionManager()
    rmSync(directory, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// A2 —— 索引锁竞争下 writeIndexEntry 静默跳过 -> 跨进程旧票收养丢链
// （src/session-manager.mjs:36-41,253-254）
// 持有 refresh-index 锁覆盖整次轮换：两次 writeIndexEntry（effectiveDigest/nextDigest）
// 各重试 ~500ms 后跳过，磁盘索引缺少旧票收养键 D0。resetSessionManager 模拟另一进程的空内存，
// 旧票 R0 持有者唯一收养通道（磁盘索引）失效 -> 重消费死票。
// 正确行为：索引写失败应有兜底（重试至 deadline / 不丢 effectiveDigest），第二进程收养 R1，恰一次消费。
// ---------------------------------------------------------------------------
test("A2 index-lock contention must not lose the old-ticket adoption entry (no dead-refresh re-consume)", { timeout: 15000 }, async () => {
  resetSessionManager()
  const directory = tempDir()
  const consumed = new Set()
  const calls = []
  let lock = null
  try {
    const refreshFn = async (_fetch, refresh) => {
      calls.push(refresh)
      if (consumed.has(refresh)) throw Object.assign(new Error("invalid_grant: refresh already used"), { code: "invalid_grant", status: 401 })
      consumed.add(refresh)
      return { access: "A1", refresh: "R1", expires: Date.now() + 3600_000 }
    }
    // 槽记录永远停在 R0（模拟另一进程/另一槽未被更新）；收养只能靠磁盘索引。
    const staleSlot = rec("A0", "R0", 1, { metadata: { email: "fixture@example.invalid", uid: "42" } })
    const mgr = createSessionManager({
      directory,
      readAuth: async () => staleSlot,
      persist: async () => true,
      refreshFn,
    })
    // 持有索引全局短锁，覆盖整次轮换的两次 writeIndexEntry（当前各约 1s 重试预算）。
    lock = acquireLock(directory, "refresh-index", { staleMs: 5000 })
    assert.equal(lock.ok, true, "测试需先持有 refresh-index 锁")
    // 两个不同摘要的收养写同时耗尽索引锁预算，必须各自保留 D0。
    const otherSlot = { ...staleSlot, key: "other-fixture-key", refresh: "S0" }
    const other = createSessionManager({
      directory, readAuth: async () => otherSlot, persist: async () => true,
      refreshFn: async () => ({ access: "B1", refresh: "S1", expires: Date.now() + 3600_000 }),
    })
    const [a, concurrent] = await Promise.all([
      mgr.ensure(staleSlot, { scope: "A" }), other.ensure(otherSlot, { scope: "other" }),
    ])
    assert.equal(a.refresh, "R1")
    assert.equal(concurrent.refresh, "S1")
    // 模拟持锁者最后提交一份没有 sidecar 的旧 RMW 快照。
    const idxPath = join(directory, "omniai-refresh-index.json")
    writeFileSync(`${idxPath}.fixture`, JSON.stringify({ holder: { access: "H1", refresh: "HR1", expires: Date.now() + 3600_000, at: Date.now() } }))
    renameSync(`${idxPath}.fixture`, idxPath)
    releaseLock(lock); lock = null

    // 生产读取路径必须同时看到主文件持锁者条目和两个 fallback 收养键。
    const binding = JSON.stringify(["sk-fixture-key", "42", "fixture@example.invalid", "fixture@example.invalid"])
    const D0 = H(`${directory}|${binding}|R0`)
    const otherBinding = JSON.stringify(["other-fixture-key", "42", "fixture@example.invalid", "fixture@example.invalid"])
    const otherD0 = H(`${directory}|${otherBinding}|S0`)
    const idx = readIndexMerged(directory)
    assert.equal(idx[D0]?.refresh, "R1", "生产合并索引应保留旧票收养键 D0")
    assert.equal(idx[otherD0]?.refresh, "S1", "并发 fallback 不得相互抹掉")
    assert.equal(idx.holder?.refresh, "HR1", "fallback 不得抹掉持锁者条目")

    // 模拟另一进程：清空进程内 lastGood/flights，仅留磁盘索引作为收养通道。
    resetSessionManager()
    const b = await mgr.ensure(rec("A0", "R0", 1, { metadata: { email: "fixture@example.invalid", uid: "42" } }), { scope: "B" }).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }))
    assert.equal(calls.length, 1, `死票 R0 被重消费：calls=${JSON.stringify(calls)}`)
    assert.equal(b.ok, true, `第二进程未能收养活链：${b.e?.code ?? b.e?.name}`)
    assert.equal(b.v?.refresh, "R1")
  } finally {
    if (lock) releaseLock(lock)
    resetSessionManager()
    rmSync(directory, { recursive: true, force: true })
  }
})
