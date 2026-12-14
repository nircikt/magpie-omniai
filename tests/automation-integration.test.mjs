import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OmniAIPlugin } from '../index.mjs'
import { withAccountLock } from '../src/auth.mjs'

const json = data => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } })
const ciDirs = []
const ciDir = () => { const dir = mkdtempSync(join(tmpdir(), 'omniai-ci-')); ciDirs.push(dir); return dir }
after(() => { for (const dir of ciDirs) rmSync(dir, { recursive: true, force: true }) })

test('browser login authorize is immediate; reads only inside explicit callback', async () => {
  let calls = 0
  const plugin = await OmniAIPlugin({getAuth: () => null}, {fetch: async () => {calls++; throw new Error('unexpected network')}})
  const method = plugin.auth.methods.find(m => m.type === 'oauth')
  assert.ok(method)
  const flow = await method.authorize()
  assert.equal(flow.method, 'auto')
  assert.equal(typeof flow.callback, 'function')
  assert.equal(calls, 0)
  assert.equal(plugin._internal.autoCheckin, undefined)
})

test('checkin hook does not retry a failed POST and keeps chat key intact', async () => {
  let posts = 0
  const auth = {type: 'api', key: 'test-key-original', access: 'test-session', expires: Date.now()+600_000}
  const plugin = await OmniAIPlugin({}, {fetch: async (url, init) => {
    if (init.method === 'POST') { posts++; throw new Error('connection lost') }
    return json({enabled: true, checked_in: false, can_checkin: true})
  }, checkinDirectory: ciDir()})
  const result = await plugin.auth.checkin(() => auth, {}, {})
  assert.equal(result.outcome, 'failed')
  assert.equal(posts, 1)
  assert.equal(auth.key, 'test-key-original')
})

test('checkin hook does not submit after unreadable status', async () => {
  let posts = 0
  const plugin = await OmniAIPlugin({}, {fetch: async (_, init) => {
    if (init.method === 'POST') posts++
    return new Response('{}', {status: 503})
  }, checkinDirectory: ciDir()})
  const result = await plugin.auth.checkin(() => ({access:'test-session', expires:Date.now()+600_000}), {}, {})
  assert.equal(result.outcome, 'failed')
  assert.equal(posts, 0)
})

test('relay cancel tolerates a synchronous reader.cancel throw (no unhandled rejection)', async () => {
  const { createRelay } = await import('../src/relay.mjs')
  let unhandled = null
  const onUnhandled = (reason) => { unhandled = reason }
  process.prependOnceListener('unhandledRejection', onUnhandled)
  try {
    const relay = createRelay({
      fetchImpl: async () => new Response(new ReadableStream({
        start(c) { c.error(new Error('upstream failure')) },
        cancel() { throw new Error('cancel failed') },
      }), { headers: { 'content-type': 'text/event-stream' } }),
      getAuth: async () => ({ key: 'test-key-cancel' }),
      tokenOf: (a) => a.key,
      baseURL: 'https://sub.omniai.cc/v1',
    })
    const response = await relay('https://sub.omniai.cc/v1/chat/completions', { method: 'POST', body: '{}' })
    await assert.rejects(response.text())
    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.equal(unhandled, null, 'cancel throw must not become an unhandled rejection')
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
})

test('enabled scheduler uses real modules and persisted daily deduplication', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omniai-integration-'))
  let posts = 0
  const auth = {type:'oauth', key:'test-key-automation', access:'test-session', metadata:{uid:'integration'}}
  const plugin = await OmniAIPlugin({getAuth: () => auth, account:'integration'}, {
    autoCheckin: true, checkinDirectory: directory,
    fetch: async (_, init) => {
      if (init.method === 'POST') {posts++; return json({amount:10})}
      return json({enabled:true, checked_in:false, can_checkin:true, period_key:'2026-12-13', next_reset_at:'2099-01-01T00:00:00Z'})
    },
  })
  try {
    assert.ok(plugin._internal.autoCheckin)
    const first = await plugin._internal.autoCheckin.tick()
    assert.equal(first.outcome, 'claimed')
    await plugin._internal.autoCheckin.tick()
    assert.equal(posts, 1)
  } finally {
    plugin._internal.autoCheckin.stop()
    rmSync(directory, {recursive:true, force:true})
  }
})

test('withAccountLock runs the callback even when the host lock is a {data:undefined} stub', async () => {
  // 宿主实测：client.auth.lock 是未知方法 stub（函数存在但 callback 永不执行）。
  // 旧实现 typeof 检测命中 stub → callbackRan=false → 登录/续期静默丢失。
  const stubClient = { auth: { lock: () => ({ data: undefined }) } }
  let ran = false
  const out = await withAccountLock(stubClient, 'omniai#slot', async () => { ran = true; return 'ok' })
  assert.equal(ran, true, 'callback must actually run despite the stub')
  assert.equal(out, 'ok')

  // 真锁：callback 执行且返回值透传。
  let lockRan = false
  const realClient = { auth: { lock: async (_path, fn) => { const r = await fn({}); lockRan = true; return { data: r } } } }
  const real = await withAccountLock(realClient, 'omniai#slot', async () => 'real')
  assert.equal(lockRan, true)
  assert.deepEqual(real, { data: 'real' })

  // 无 lock：直接执行。
  const plain = await withAccountLock({}, 'omniai', async () => 'plain')
  assert.equal(plain, 'plain')

  // lock 抛错且 callback 未跑：仍要执行 callback，不静默吞。
  const throwing = { auth: { lock: async () => { throw new Error('host lock broken') } } }
  const fallback = await withAccountLock(throwing, 'omniai', async () => 'fallback')
  assert.equal(fallback, 'fallback')
})

test('persistRefresh writes via {path:{id},body} shape and rejects stub no-writes', async () => {
  // 实测宿主 set 只认 {path:{id},body}；裸对象与 stub {data:undefined} 都不算写成功。
  const seen = []
  const realClient = { auth: { set: async (arg) => { seen.push(arg); return { data: true } } } }
  const plugin = await OmniAIPlugin({ client: realClient, getAuth: () => ({ key: 'sk-test-0001', access: 'jwt-old', refresh: 'r-old', expires: Date.now() + 600_000 }) }, {
    fetch: async (url, init) => {
      if (String(url).endsWith('/api/v1/auth/refresh')) return json({ access_token: 'jwt-new', refresh_token: 'r-new', expires_in: 7200 })
      return json({})
    },
  })
  const usage = await plugin.auth.usage(async () => ({ key: 'sk-test-0001', access: 'jwt-old', refresh: 'r-old', expires: Date.now() - 1000 }), {}, {})
  assert.ok(usage, 'usage should still resolve')
  assert.ok(seen.length >= 1, 'refresh must persist through host set')
  const first = seen[0]
  assert.ok(first.path && typeof first.path.id === 'string', 'set arg must carry path.id')
  assert.ok(first.body && first.body.access === 'jwt-new', 'set arg must carry merged body')
  assert.ok(first.body.key === 'sk-test-0001', 'merged body must keep chat key')

  // stub set（{data:undefined}）不得被当写成功——但也不能崩。
  const stubClient = { auth: { set: async () => ({ data: undefined }) } }
  const stubPlugin = await OmniAIPlugin({ client: stubClient, getAuth: () => ({ key: 'sk-test-0002', access: 'jwt-a', refresh: 'r-a', expires: Date.now() - 1000 }) }, {
    fetch: async (url) => {
      if (String(url).endsWith('/api/v1/auth/refresh')) return json({ access_token: 'jwt-b', refresh_token: 'r-b', expires_in: 7200 })
      return json({})
    },
  })
  await stubPlugin.auth.usage(async () => ({ key: 'sk-test-0002', access: 'jwt-a', refresh: 'r-a', expires: Date.now() - 1000 }), {}, {})
})

test('getStoredAuth ignores {data:undefined} stubs and falls back to disk by exact slot', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omniai-credstore-'))
  try {
    writeFileSync(join(directory, 'plugin-auth.json'), JSON.stringify({
      omniai: { key: 'sk-disk-slot', access: 'jwt-disk', metadata: { savedAt: '2026-01-01' } },
      'omniai#slot1': { key: 'sk-disk-slot1', access: 'jwt-disk1', metadata: { savedAt: '2026-06-01' } },
    }))
    // 宿主 stub：auth.get 返回 {data:undefined}，绝不能被当凭据；必须落到磁盘槽位 omniai#slot1。
    const stubClient = { auth: { get: () => ({ data: undefined }) } }
    const plugin = await OmniAIPlugin({ client: stubClient, directory, magpie: { account: () => 'omniai#slot1' } }, {
      fetch: async (url) => {
        if (String(url).endsWith('/api/v1/keys')) {
          return json([{ id: 7, name: 'cli', key: 'sk-listed-0007', status: 'active' }])
        }
        return json({})
      },
    })
    // 纯 Key 场景（无 access）下工具应能从磁盘槽位读到 key 并走 /keys。
    const keys = await plugin._internal.tools.omniai_key_list.execute({}, {})
    assert.equal(keys.count, 1)
    assert.equal(keys.keys[0].name, 'cli')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('checkin status and claim share one rotated refresh token and updated expiry', async () => {
  let refreshes = 0, posts = 0
  const plugin = await OmniAIPlugin({}, { fetch: async (url, init = {}) => {
    if (String(url).endsWith('/api/v1/auth/refresh')) {
      refreshes++
      assert.equal(JSON.parse(init.body).refresh_token, 'r-original')
      return json({access_token:'jwt-rotated',refresh_token:'r-rotated',expires_in:7200})
    }
    if (init.method === 'POST') {
      posts++
      assert.equal(init.headers.authorization, 'Bearer jwt-rotated')
      return json({amount:10,streak:1})
    }
    return json({enabled:true,checked_in:false,can_checkin:true,period_key:'2026-12-13',next_reset_at:'2026-12-14T00:00:00+08:00'})
  }, checkinDirectory: ciDir()})
  const result = await plugin.auth.checkin(() => ({key:'sk-rotation',access:'jwt-expired',refresh:'r-original',expires:Date.now()-1000}), {}, {})
  assert.equal(result.outcome, 'claimed')
  assert.equal(refreshes, 1)
  assert.equal(posts, 1)
})

test('tool explicit account overrides host slot and rotates into that exact slot', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omniai-explicit-'))
  const store = {omniai:{key:'fixture-base-key',access:'base-access',expires:Date.now()+600000},'omniai#slot1':{key:'fixture-slot1-key',access:'old-slot1',refresh:'explicit-refresh-slot1',expires:1}}
  writeFileSync(join(directory,'plugin-auth.json'),JSON.stringify(store))
  const writes = []
  try {
    const plugin = await OmniAIPlugin({directory,magpie:{account:()=> 'omniai'},client:{auth:{set:async arg=>{writes.push(arg);return {data:true}}}}},{fetch:async (url,init)=>{
      if(String(url).endsWith('/auth/refresh')) return json({access_token:'new-slot1',refresh_token:'next-slot1-refresh',expires_in:7200})
      assert.equal(init.headers.authorization,'Bearer new-slot1')
      return json({items:[],total:0})
    }})
    const result = await plugin._internal.tools.omniai_redeem_history.execute({account:'slot1'})
    assert.equal(result.ok,true)
    assert.equal(writes.length,1)
    assert.equal(writes[0].path.id,'omniai#slot1')
    assert.equal(writes[0].body.key,store['omniai#slot1'].key)
  } finally { rmSync(directory,{recursive:true,force:true}) }
})

test('host refresh without set persists rotation across plugin reconstruction', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omniai-persist-false-'))
  const original = {key:'fixture-reconstruct-key',access:'expired-original',refresh:'fixture-reconstruct-refresh',expires:1}
  writeFileSync(join(directory,'plugin-auth.json'),JSON.stringify({omniai:original}))
  let refreshes = 0
  const fetchImpl = async (url) => {
    if(String(url).endsWith('/auth/refresh')) {refreshes++;return json({access_token:'recovered-access',refresh_token:'recovered-refresh',expires_in:7200})}
    return json({items:[],total:0})
  }
  try {
    const a = await OmniAIPlugin({directory},{fetch:fetchImpl})
    assert.equal((await a.auth.refresh(original)).refresh,'recovered-refresh')
    const {resetSessionManager} = await import('../src/session-manager.mjs')
    resetSessionManager()
    const b = await OmniAIPlugin({directory},{fetch:fetchImpl})
    assert.equal((await b._internal.tools.omniai_redeem_history.execute({})).ok,true)
    assert.equal(refreshes,1,'reconstruction must recover rotated refresh without consuming original twice')
  } finally {rmSync(directory,{recursive:true,force:true})}
})

test('refresh writeback preserves a concurrent replacement sign-in', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omniai-relogin-'))
  const original = {key:'fixture-original-key',access:'fixture-old',refresh:'fixture-old-refresh',expires:1}
  const replacement = {key:'fixture-replacement-key',access:'fixture-new-login',refresh:'fixture-new-login-refresh',expires:Date.now()+7200000}
  const path = join(directory,'plugin-auth.json')
  writeFileSync(path,JSON.stringify({omniai:original}))
  let writes = 0
  try {
    const plugin = await OmniAIPlugin({directory,client:{auth:{set:async()=>{writes++;return {data:true}}}}},{fetch:async url=>{
      if(String(url).endsWith('/auth/refresh')) {
        writeFileSync(path,JSON.stringify({omniai:replacement}))
        return json({access_token:'rotated-old-access',refresh_token:'rotated-old-refresh',expires_in:7200})
      }
      return json({items:[],total:0})
    }})
    await plugin._internal.tools.omniai_redeem_history.execute({})
    assert.equal(writes,0,'old rotation must not replace concurrent login')
    const {readAuthFile} = await import('../src/credstore.mjs')
    assert.equal(readAuthFile({dir:directory}).key,replacement.key)
  } finally {rmSync(directory,{recursive:true,force:true})}
})

test('site refresh failure preserves independently successful Key balance', async () => {
  const auth = {key:'fixture-balance-survives',access:'expired-site',refresh:'fixture-site-dead',expires:1}
  const plugin = await OmniAIPlugin({getAuth:()=>auth},{fetch:async url=>{
    if(String(url).endsWith('/auth/refresh')) return new Response(JSON.stringify({code:401}),{status:401})
    return new Response(JSON.stringify({mode:'unrestricted',balance:123}),{headers:{'content-type':'application/json'}})
  }})
  const result = await plugin.auth.usage(async()=>auth,{}, {asked:true})
  assert.ok(result.windows.some(w=>w.balance===123),JSON.stringify(result))
  assert.equal(result.degraded,true)
})

test('host base-slot auth identifies itself among multiple accounts for refresh', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omniai-base-hook-'))
  const auth = {key:'fixture-base-hook',access:'old-base',refresh:'fixture-base-refresh',expires:1}
  writeFileSync(join(directory,'plugin-auth.json'),JSON.stringify({omniai:auth,'omniai#other':{key:'fixture-other-hook'}}))
  try {
    const plugin = await OmniAIPlugin({directory,magpie:{account:()=> 'omniai'}},{fetch:async()=>json({access_token:'fresh-base',refresh_token:'fresh-base-refresh',expires_in:7200})})
    const result = await plugin.auth.refresh(auth)
    assert.equal(result.access,'fresh-base')
  } finally {rmSync(directory,{recursive:true,force:true})}
})

test('tool missing account stays ambiguous even when host keyFor returns base provider', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omniai-ambiguous-'))
  try {
    writeFileSync(join(directory, 'plugin-auth.json'), JSON.stringify({ omniai:{type:'api',key:'fixture-base'}, 'omniai#other':{type:'api',key:'fixture-other'} }))
    const plugin = await OmniAIPlugin({directory, magpie:{account:()=> 'omniai'}}, {fetch:async()=>{throw new Error('unexpected network')}})
    await assert.rejects(plugin._internal.tools.omniai_usage.execute({}, {}), error => error.code === 'account_ambiguous')
  } finally { rmSync(directory, {recursive:true,force:true}) }
})
