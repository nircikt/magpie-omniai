import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionManager, resetSessionManager } from "../src/session-manager.mjs"

const oldAuth = () => ({ type: "oauth", key: "fixture-key", access: "expired-access", refresh: "fixture-refresh-token-0001", expires: 1, accountId: "fixture@example.invalid", metadata: { keep: true } })
const freshTokens = () => ({ access: "fresh-access-token", refresh: "rotated-refresh-token-0002", expires: Date.now() + 3_600_000 })
const tempDir = () => mkdtempSync(join(tmpdir(), "omniai-session-manager-"))

test("ensure singleflights same refresh token and preserves credentials", async () => {
  resetSessionManager()
  const directory = tempDir()
  let refreshCalls = 0
  let persistCalls = 0
  try {
    const manager = createSessionManager({
      directory,
      readAuth: async () => oldAuth(),
      persist: async (_scope, auth) => { persistCalls += 1; assert.equal(auth.key, "fixture-key"); return true },
      refreshFn: async (_fetch, refresh, { signal }) => {
        refreshCalls += 1
        assert.equal(refresh, "fixture-refresh-token-0001")
        // 轮换 POST 用内部屏蔽 signal（调用方取消不得打断已发出的一次性轮换，F3）。
        assert.ok(signal instanceof AbortSignal)
        assert.equal(signal.aborted, false)
        await new Promise((resolve) => setTimeout(resolve, 20))
        return freshTokens()
      },
    })
    const original = oldAuth()
    const [a, b] = await Promise.all([
      manager.ensure(original, { scope: "omniai#one" }),
      manager.ensure(original, { scope: "omniai#one" }),
    ])
    assert.equal(refreshCalls, 1)
    assert.equal(persistCalls, 1)
    assert.equal(a.access, "fresh-access-token")
    assert.equal(b.refresh, "rotated-refresh-token-0002")
    assert.equal(a.key, original.key)
    assert.equal(a.accountId, original.accountId)
    assert.equal(a.type, "oauth")
  } finally {
    rmSync(directory, { recursive: true, force: true })
    resetSessionManager()
  }
})

test("ensure reuses a persisted refresh written by another process", async () => {
  resetSessionManager()
  const directory = tempDir()
  let refreshCalls = 0
  const latest = { ...oldAuth(), access: "already-rotated-access", refresh: "already-rotated-refresh-token", expires: Date.now() + 3_600_000 }
  try {
    const manager = createSessionManager({
      directory,
      readAuth: async () => latest,
      persist: async () => true,
      refreshFn: async () => { refreshCalls += 1; return freshTokens() },
    })
    const result = await manager.ensure(oldAuth(), { scope: "omniai#two" })
    assert.equal(result.access, latest.access)
    assert.equal(result.refresh, latest.refresh)
    assert.equal(refreshCalls, 0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
    resetSessionManager()
  }
})

test("failed persistence returns degraded good auth and never consumes old refresh twice", async () => {
  resetSessionManager()
  const directory = tempDir()
  let refreshCalls = 0
  try {
    const manager = createSessionManager({
      directory,
      readAuth: async () => oldAuth(),
      persist: async () => false,
      refreshFn: async () => { refreshCalls += 1; return freshTokens() },
    })
    const first = await manager.ensure(oldAuth(), { scope: "omniai#three" })
    const second = await manager.ensure(oldAuth(), { scope: "omniai#three" })
    assert.equal(first.access, "fresh-access-token")
    assert.equal(first.degraded, true)
    assert.equal(second.access, "fresh-access-token")
    assert.equal(second.degraded, true)
    assert.equal(refreshCalls, 1)
    const hookResult = await manager.refresh(oldAuth(), { scope: "omniai#three" })
    assert.deepEqual(hookResult, { access: "fresh-access-token", refresh: "rotated-refresh-token-0002", expires: first.expires })
  } finally {
    rmSync(directory, { recursive: true, force: true })
    resetSessionManager()
  }
})

test("readAuth errors fail closed without consuming the refresh token", async () => {
  resetSessionManager()
  const directory = tempDir()
  let refreshCalls = 0
  try {
    const manager = createSessionManager({
      directory,
      readAuth: async () => { throw Object.assign(new Error("ambiguous"), { code: "account_ambiguous" }) },
      refreshFn: async () => { refreshCalls += 1; return freshTokens() },
    })
    await assert.rejects(manager.ensure(oldAuth(), { scope: "omniai#read-failure" }), { code: "account_ambiguous" })
    assert.equal(refreshCalls, 0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
    resetSessionManager()
  }
})

test("successful rotation is persisted even when cancellation arrives with response", async () => {
  resetSessionManager()
  const directory = tempDir()
  const ctrl = new AbortController()
  let saved = 0
  try {
    const manager = createSessionManager({directory,readAuth:oldAuth,persist:async()=>{saved++;return true},refreshFn:async()=>{ctrl.abort();return freshTokens()}})
    // 调用方自己的 signal 已 abort → 本次等待按取消拒绝；但 flight 屏蔽取消跑到底，
    // 轮换必须落盘，后续调用收养新链（取消语义与链保全同时成立）。
    await assert.rejects(manager.ensure(oldAuth(),{scope:'omniai#cancel',signal:ctrl.signal}),{name:'AbortError'})
    for (let i=0;i<100 && saved<1;i++) await new Promise(r=>setTimeout(r,10))
    assert.equal(saved,1)
    const adopted = await manager.ensure(oldAuth(),{scope:'omniai#cancel'})
    assert.equal(adopted.refresh,'rotated-refresh-token-0002')
  } finally {rmSync(directory,{recursive:true,force:true});resetSessionManager()}
})

test("degraded cached and joined rotations preserve each caller metadata", async () => {
  resetSessionManager()
  const directory = tempDir()
  try {
    const manager = createSessionManager({directory,persist:async()=>false,refreshFn:async()=>{await new Promise(r=>setTimeout(r,5));return freshTokens()}})
    const original = oldAuth()
    const [,joined] = await Promise.all([manager.ensure(original,{scope:'same'}),manager.ensure({...original,metadata:{...original.metadata,alias:'new-alias'}},{scope:'same'})])
    assert.equal(joined.metadata.alias,'new-alias')
    const cached = await manager.ensure({...original,metadata:{...original.metadata,alias:'latest-alias'}},{scope:'same'})
    assert.equal(cached.metadata.alias,'latest-alias')
    const changed = await manager.ensure({...original,key:'replacement-key'},{scope:'same'})
    assert.equal(changed.key,'replacement-key')
  } finally {rmSync(directory,{recursive:true,force:true});resetSessionManager()}
})

test("refresh returns undefined when access is already current", async () => {
  resetSessionManager()
  const directory = tempDir()
  try {
    const manager = createSessionManager({ directory, refreshFn: async () => assert.fail("must not refresh") })
    const auth = { type: "oauth", access: "current-access", refresh: "unused-refresh", expires: Date.now() + 3_600_000 }
    assert.equal(await manager.refresh(auth), undefined)
  } finally {
    rmSync(directory, { recursive: true, force: true })
    resetSessionManager()
  }
})
