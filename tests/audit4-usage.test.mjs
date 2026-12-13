// 第三轮审计（lead）：usage 共享读取的发起方取消不得毒化搭车方（AC8，与 catalog joinFlight 同口径）。
// 旧实现 merged=AbortSignal.any([ownerSignal,ctrl.signal]) 让发起方取消 abort 共享 work，
// 搭车方拿到 {error}；且记账挂在发起方 await 上，发起方取消会抑制成功缓存。
import { test } from "node:test"
import assert from "node:assert/strict"
import { OmniAIPlugin } from "../index.mjs"

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } })

function harness(key) {
  const auth = { type: "api", key }
  const getAuth = async () => auth
  let calls = 0
  let started
  const gate = new Promise((r) => { started = r })
  const fetchImpl = async (url, init) => {
    if (String(url).includes("/v1/usage")) {
      calls += 1
      started()
      await new Promise((r) => setTimeout(r, 40))
      if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" })
      return json({ object: "list", data: [{ id: "k", balance: 100 }] })
    }
    return json({})
  }
  return { auth, getAuth, fetchImpl, gate, count: () => calls }
}

test("U1 usage：发起方取消只脱离自己，搭车方仍拿到真实结果（不被毒化）", async () => {
  const h = harness("sk-usage-u1-0001")
  const plugin = await OmniAIPlugin({ client: {}, getAuth: h.getAuth }, { fetch: h.fetchImpl })
  const ownerCtrl = new AbortController()
  const pOwner = plugin.auth.usage(h.getAuth, {}, { signal: ownerCtrl.signal })
  pOwner.catch(() => {})
  await h.gate
  const pRider = plugin.auth.usage(h.getAuth, {})
  ownerCtrl.abort()
  const [owner, rider] = await Promise.allSettled([pOwner, pRider])
  assert.equal(owner.status, "fulfilled")
  assert.equal(owner.value.cancelled, true, "发起方应只脱离自己")
  assert.equal(rider.status, "fulfilled")
  assert.ok(!rider.value?.error, `搭车方被发起方取消毒化：${JSON.stringify(rider.value)}`)
  assert.equal(h.count(), 1, "共享读取应只打一次上游")
})

test("U2 usage：发起方取消后共享成功仍写入缓存（后续命中不再打上游）", async () => {
  const h = harness("sk-usage-u2-0002")
  const plugin = await OmniAIPlugin({ client: {}, getAuth: h.getAuth }, { fetch: h.fetchImpl })
  const ownerCtrl = new AbortController()
  const pOwner = plugin.auth.usage(h.getAuth, {}, { signal: ownerCtrl.signal })
  pOwner.catch(() => {})
  await h.gate
  // 搭车方无 signal：与共享 work 同寿命，await 它即知 work 完成并记账。
  const pRider = plugin.auth.usage(h.getAuth, {})
  ownerCtrl.abort()
  await pOwner
  const rider = await pRider
  assert.ok(!rider?.error)
  const again = await plugin.auth.usage(h.getAuth, {})
  assert.ok(!again?.error)
  assert.equal(h.count(), 1, "发起方取消不应抑制成功缓存，后续应命中缓存")
})