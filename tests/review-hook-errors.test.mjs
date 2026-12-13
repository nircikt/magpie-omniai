import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OmniAIPlugin } from '../index.mjs'
import { accountKeyOf, readState, statePath } from '../src/scheduler.mjs'
import { readErrorBody } from '../src/errors.mjs'

const json = data => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } })
const jwt = `t.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString('base64url')}.s`

test('review: hook cancellation detaches waiter; core completes, persists and invalidates usage', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omniai-review-hook-'))
  const auth = { key: 'sk-review-hook-isolated', access: jwt, metadata: { uid: 'review-hook' } }
  let entered, release, finish
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const done = new Promise(resolve => { finish = resolve })
  let transportSignal, reads = 0
  try {
    const fetch = async (url, init = {}) => {
      if (String(url).includes('/v1/usage')) {
        reads++
        return new Response(JSON.stringify({ object: 'list', data: [{ id: 'k', balance: 100 }] }))
      }
      if (init.method === 'POST') {
        transportSignal = init.signal
        entered()
        await gate
        finish()
        return json({ amount: 2 })
      }
      return json({ enabled: true, checked_in: false, can_checkin: true })
    }
    const plugin = await OmniAIPlugin({ getAuth: () => auth }, { fetch, checkinDirectory: directory })
    await plugin.auth.usage(() => auth, {})
    const baseline = reads
    const ctrl = new AbortController()
    const hook = plugin.auth.checkin(() => auth, {}, { signal: ctrl.signal })
    hook.catch(() => {})
    await started
    ctrl.abort()
    await assert.rejects(hook, { name: 'AbortError' })
    assert.equal(transportSignal.aborted, false, 'caller must not abort dispatched shared claim')
    release()
    await done
    // Let the bounded core settle its state RMW and its promise-owned invalidation.
    for (let i = 0; i < 100; i++) {
      if (readState(statePath(directory))[accountKeyOf(auth)]?.lastOutcome === 'claimed') break
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal(readState(statePath(directory))[accountKeyOf(auth)]?.lastOutcome, 'claimed')
    await new Promise(resolve => setImmediate(resolve))
    await plugin.auth.usage(() => auth, {})
    assert.equal(reads, baseline + 1, 'late success invalidates old usage cache')
  } finally {
    release?.()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('review: pre-aborted hook sends no request', async () => {
  let calls = 0
  const plugin = await OmniAIPlugin({}, { fetch: async () => { calls++; return json({}) } })
  const ctrl = new AbortController()
  ctrl.abort()
  await assert.rejects(plugin.auth.checkin(() => ({ access: jwt }), {}, { signal: ctrl.signal }), { name: 'AbortError' })
  assert.equal(calls, 0)
})

for (const exact of [true, false]) {
  test(`review: timeout-induced done is truncated (exact-cap=${exact})`, async () => {
    let cancelled = false
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(exact ? 'abcd' : 'ab')) },
      cancel() { cancelled = true },
    })
    // The helper unrefs its idle timer: keep this isolated unit alive until it fires.
    const keepAlive = setInterval(() => {}, 100)
    try {
      const result = await readErrorBody(new Response(stream), { maxBytes: 4, timeoutMs: 10 })
      assert.equal(result.text, exact ? 'abcd' : 'ab')
      assert.equal(result.truncated, true)
      assert.equal(cancelled, true)
    } finally { clearInterval(keepAlive) }
  })
}
