// 第三轮独立审计：只导入真实源码，全部请求使用离线桩；每例独立目录及卡密。
// 红色用例断言期望契约，绿色用例固定已排除的攻击面；不修改产品源码。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { createTools } from '../src/tools.mjs'
import { claimPath, claimDir } from '../src/redeem-claims.mjs'
import { accountKeyOf } from '../src/scheduler.mjs'

const json = (body) => new Response(JSON.stringify(body))
const flush = () => new Promise(resolve => setImmediate(resolve))
const caught = p => p.catch(e => ({ thrown: true, code: e.code, status: e.status, name: e.name, do_not_retry: e.do_not_retry, degraded: e.degraded }))
function fixture(t) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'omniai-audit4-redeem-case-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const code = `fixture-card-${directory.split(/[\\/]/).at(-1)}`
  const auth = { type: 'oauth', key: 'fixture-key-not-real', access: 'fixture-access-not-real', uid: 42, expires: Date.now() + 3600000 }
  const path = claimPath(directory, accountKeyOf(auth), code)
  const tools = (fetchImpl, extra = {}) => createTools({ fetchImpl, getAuth: () => auth, claimDirectory: directory, ...extra })
  const execute = (tools, ctx = {}) => tools.omniai_redeem.execute({ code, confirm: true }, { directory, ...ctx })
  return { directory, code, auth, path, tools, execute }
}
const audit = (name, fn) => test(name, { timeout: 9000 }, fn)

// 纯 Key 没有 JWT，会在持久 claim 之前退出；数字与字符串 uid 是同一键。
audit('GREEN identity: pure key stops before POST; numeric/string uid share claim', async t => {
  const f = fixture(t)
  let posts = 0
  const tools = f.tools(async (_u, init) => { if (init.method === 'POST') posts++; return json({ code: 0, data: { balance: 1, concurrency: 1 } }) }, { getAuth: a => a === 'key' ? { type: 'api', key: f.auth.key } : f.auth })
  await assert.rejects(tools.omniai_redeem.execute({ account: 'key', code: f.code, confirm: true }, { directory: f.directory }), { code: 'need_sign_in' })
  assert.equal(fs.existsSync(f.path), false)
  assert.equal(posts, 0)
  assert.equal((await f.execute(tools)).ok, true)
  assert.equal(accountKeyOf(f.auth), accountKeyOf({ ...f.auth, uid: '42' }))
  assert.equal((await f.execute(f.tools(async () => { posts++; return json({ code: 0 }) }, { getAuth: () => ({ ...f.auth, uid: '42' }) }))).submitted, false)
  assert.equal(posts, 1)
})

// 桩在本地校验阶段同步抛出；此例确实零上游派发，当前实现仍永久保留 pending。
audit('BUG sync throw before dispatch must release the claim', async t => {
  const f = fixture(t)
  let calls = 0
  const tools = f.tools(() => { calls++; throw new TypeError('fixture local validation before dispatch') })
  const out = await caught(f.execute(tools))
  assert.equal(calls, 1)
  assert.equal(fs.existsSync(f.path), false, `zero-dispatch local throw left pending: ${JSON.stringify(out)}`)
})

// 只对本例 claim 路径注入文件系统故障；恢复导出后再清理目录。
for (const op of ['renameSync', 'unlinkSync']) audit(`BUG settle ${op} failure must be surfaced to caller`, async t => {
  const f = fixture(t)
  const original = fs[op]
  fs[op] = (...args) => {
    if (String(args[op === 'renameSync' ? 1 : 0]) === f.path) throw Object.assign(new Error('fixture disk failure'), { code: 'EACCES' })
    return original(...args)
  }
  syncBuiltinESMExports()
  try {
    let posts = 0
    const tools = f.tools(async (_u, init) => { if (init.method === 'POST') posts++; return json(op === 'renameSync' ? { code: 0, data: { balance: 1, concurrency: 1 } } : { code: 400 }) })
    const first = await caught(f.execute(tools))
    const second = await caught(f.execute(tools))
    assert.equal(posts, 1)
    assert.equal(second.do_not_retry, true)
    assert.equal(JSON.parse(fs.readFileSync(f.path, 'utf8')).state, 'pending')
    if (op === 'renameSync') {
      assert.equal(first.ok, true, '上游成功保持成功，不把落盘失败改成业务失败')
      assert.equal(first.degraded, true, `success persistence failure hidden: ${JSON.stringify(first)}`)
    } else {
      assert.equal(first.do_not_retry, true, `failed release hidden: ${JSON.stringify(first)}`)
    }
  } finally { fs[op] = original; syncBuiltinESMExports() }
})

for (const code of [500, 502, 503, 408, '500']) audit(`GREEN HTTP200 envelope ${typeof code}:${code} stays ambiguous`, async t => {
  const f = fixture(t)
  let posts = 0
  const tools = f.tools(async () => { posts++; return json({ code }) })
  const first = await f.execute(tools)
  assert.equal(first.ambiguous, true)
  assert.equal(first.do_not_retry, true)
  assert.equal((await f.execute(tools)).submitted, false)
  assert.equal(posts, 1)
})
for (const code of [400, 404]) audit(`GREEN HTTP200 business ${code} releases definite failure`, async t => {
  const f = fixture(t)
  let posts = 0
  const tools = f.tools(async () => { posts++; return json({ code }) })
  await assert.rejects(f.execute(tools), { code: 'redeem_failed' })
  assert.equal(fs.existsSync(f.path), false)
  await assert.rejects(f.execute(tools), { code: 'redeem_failed' })
  assert.equal(posts, 2)
})
audit('BUG HTTP200 success:false without code must not release unknown write', async t => {
  const f = fixture(t)
  let posts = 0
  const tools = f.tools(async () => { posts++; return json({ success: false }) })
  const first = await caught(f.execute(tools))
  const second = await caught(f.execute(tools))
  assert.equal(posts, 1, `unknown business failure permitted resubmit: ${JSON.stringify({ first, second, posts })}`)
  assert.equal(first.ambiguous, true)
})
audit('BUG HTTP200 business 400 error must carry effective status 400', async t => {
  const f = fixture(t)
  const out = await caught(f.execute(f.tools(async () => json({ code: 400 }))))
  assert.equal(out.code, 'redeem_failed')
  assert.equal(out.status, 400)
})

audit('GREEN abort immediately after claim fsync releases before dispatch', async t => {
  const f = fixture(t)
  const ctrl = new AbortController()
  const original = fs.fsyncSync
  fs.fsyncSync = (...args) => { const out = original(...args); ctrl.abort(); return out }
  syncBuiltinESMExports()
  try {
    let calls = 0
    await assert.rejects(f.execute(f.tools(() => { calls++; throw new Error('unexpected fetch') }), { abort: ctrl.signal }), { name: 'AbortError' })
    assert.equal(calls, 0)
    assert.equal(fs.existsSync(f.path), false)
  } finally { fs.fsyncSync = original; syncBuiltinESMExports() }
})

for (const phase of ['before-return', 'after-headers']) audit(`GREEN cancellation ${phase} keeps pending and forbids retry`, async t => {
  const f = fixture(t)
  const ctrl = new AbortController()
  let posts = 0
  const tools = f.tools(() => {
    posts++
    if (phase === 'before-return') { ctrl.abort(); return new Promise(() => {}) }
    setImmediate(() => ctrl.abort())
    return { ok: true, status: 200, text: () => new Promise(() => {}) }
  })
  const out = await f.execute(tools, { abort: ctrl.signal })
  assert.equal(out.ambiguous, true)
  assert.equal(out.do_not_retry, true)
  assert.notEqual(out.submitted, false)
  assert.equal((await f.execute(tools)).submitted, false)
  assert.equal(posts, 1)
})
audit('GREEN abort after successful POST preserves success with degraded refresh', async t => {
  const f = fixture(t)
  const ctrl = new AbortController()
  const tools = f.tools((_u, init) => {
    if (init.method === 'POST') return json({ code: 0, data: { amount: 1 } })
    ctrl.abort()
    return new Promise(() => {})
  })
  const out = await f.execute(tools, { abort: ctrl.signal })
  assert.equal(out.ok, true)
  assert.equal(out.degraded, true)
  assert.equal(JSON.parse(fs.readFileSync(f.path, 'utf8')).state, 'success')
  assert.doesNotThrow(() => JSON.stringify(out))
})

audit('BUG history malformed rows must report degradation instead of five valid records', async t => {
  const f = fixture(t)
  let url
  const tools = f.tools(async u => { url = String(u); return json({ code: 0, data: { items: [null, 'junk', {}, 12, { id: 7, status: 'success' }], total: 5 } }) })
  const out = await tools.omniai_redeem_history.execute({ page: 2, page_size: 5 }, { directory: f.directory })
  assert.ok(url.endsWith('/redeem/history?page=2&page_size=5'))
  assert.equal(out.degraded, true, JSON.stringify(out))
})
audit('GREEN history valid page is selected and secrets omitted', async t => {
  const f = fixture(t)
  const tools = f.tools(async () => json({ code: 0, data: { items: [{ id: 7, status: 'success', code: f.code, message: f.code }], total: 21 } }))
  const out = await tools.omniai_redeem_history.execute({ page: 2, page_size: 1 }, { directory: f.directory })
  assert.deepEqual(out, { ok: true, page: 2, page_size: 1, count: 1, history: [{ id: 7, status: 'success' }], total: 21 })
  for (const args of [{ page: 0 }, { page_size: 101 }, { page: '2' }]) await assert.rejects(tools.omniai_redeem_history.execute(args), { code: 'invalid_args' })
})
audit('GREEN usage empty/nonJSON/primitive responses fail explicitly', async t => {
  const f = fixture(t)
  for (const body of ['', '<html>fixture</html>', 'null', '[]', 'false']) {
    await assert.rejects(f.tools(async () => new Response(body)).omniai_usage.execute({}, { directory: f.directory }), { code: 'invalid_response' })
  }
})
audit('GREEN usage body read respects abort and 45s deadline under fake clock', async t => {
  const f = fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let signal
  const tools = f.tools((_u, init) => { signal = init.signal; return { ok: true, status: 200, text: () => new Promise(() => {}) } })
  const p = caught(tools.omniai_usage.execute({}, { directory: f.directory }))
  await flush()
  t.mock.timers.tick(45001)
  const out = await p
  assert.equal(out.code, 'timeout')
  assert.equal(signal.aborted, true)
  const ctrl = new AbortController()
  const q = caught(tools.omniai_usage.execute({}, { abort: ctrl.signal, directory: f.directory }))
  await flush()
  ctrl.abort()
  assert.equal((await q).name, 'AbortError')
})
audit('GREEN models pass caller cancellation to read and forceRead', async t => {
  const f = fixture(t)
  for (const force of [false, true]) {
    const ctrl = new AbortController()
    let received
    const read = (_key, opts) => { received = opts.signal; return new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('fixture abort'), { name: 'AbortError' })), { once: true })) }
    const tools = f.tools(() => { throw new Error('unexpected fetch') }, { catalog: { read, forceRead: read } })
    const p = caught(tools.omniai_models.execute({ force }, { abort: ctrl.signal, directory: f.directory }))
    await flush()
    ctrl.abort()
    assert.equal((await p).name, 'AbortError')
    assert.equal(received.aborted, true)
  }
})
audit('GREEN all tools pre-abort before fetch; key_update declares machine needConfirm', async t => {
  const f = fixture(t)
  let calls = 0
  const tools = f.tools(() => { calls++; throw new Error('unexpected fetch') })
  const ctrl = new AbortController()
  ctrl.abort()
  for (const tool of Object.values(tools)) await assert.rejects(tool.execute({}, { abort: ctrl.signal, directory: f.directory }), { name: 'AbortError' })
  assert.equal(calls, 0)
  assert.equal(tools.omniai_key_update.needConfirm, true)
  assert.doesNotThrow(() => JSON.stringify(Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, tool.args]))))
})
for (const mode of ['corrupt', 'directory-blocked']) audit(`GREEN ${mode} claim blocks every upstream call`, async t => {
  const f = fixture(t)
  if (mode === 'corrupt') { fs.mkdirSync(claimDir(f.directory)); fs.writeFileSync(f.path, '{broken') }
  else fs.writeFileSync(claimDir(f.directory), 'fixture obstruction')
  let calls = 0
  const tools = f.tools(() => { calls++; throw new Error('unexpected fetch') })
  const out = await caught(f.execute(tools))
  assert.equal(calls, 0)
  if (mode === 'corrupt') { assert.equal(out.ambiguous, true); assert.equal(out.submitted, false) }
  else assert.equal(out.code, 'claim_write_failed')
})

// 同一账号在两个工作目录执行同一卡密：工作目录不应成为兑换身份的一部分。
audit('BUG same account and code in different work directories must not double POST', async t => {
  const f = fixture(t)
  const secondDirectory = fs.mkdtempSync(join(tmpdir(), 'omniai-audit4-redeem-case-'))
  t.after(() => fs.rmSync(secondDirectory, { recursive: true, force: true }))
  let posts = 0
  const tools = f.tools(async () => { posts++; return json({ code: 503 }) })
  assert.equal((await f.execute(tools)).ambiguous, true)
  assert.equal((await tools.omniai_redeem.execute({ code: f.code, confirm: true }, { directory: secondDirectory })).ambiguous, true)
  assert.equal(posts, 1, 'same uid and code were submitted once per workspace')
})

// 两个真实 Node 进程、共享真实文件系统、同账号同码；没有网络及 IPC 管道依赖。
audit('GREEN two concurrent Node processes produce exactly one POST', async t => {
  const f = fixture(t)
  const entry = new URL('../src/tools.mjs', import.meta.url).href
  const child = `import fs from 'node:fs'; import {join} from 'node:path'; import {setTimeout as delay} from 'node:timers/promises'; import {createTools} from ${JSON.stringify(entry)}; const dir=process.argv[1],id=process.argv[2]; fs.writeFileSync(join(dir,'ready-'+id),'1'); while(!fs.existsSync(join(dir,'go'))) await delay(5); const tools=createTools({getAuth:()=>(${JSON.stringify(f.auth)}),fetchImpl:async(_u,init)=>{if(init.method==='POST'){fs.appendFileSync(join(dir,'posts'),'POST\\n');await delay(100)}return new Response(JSON.stringify({code:0,data:{balance:1,concurrency:1}}))}}); const out=await tools.omniai_redeem.execute({code:${JSON.stringify(f.code)},confirm:true},{directory:dir});fs.writeFileSync(join(dir,'out-'+id),JSON.stringify(out));`
  const children = [0, 1].map(id => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', child, f.directory, String(id)], { stdio: 'inherit', timeout: 7000 })
    t.after(() => { if (proc.exitCode === null) proc.kill() })
    return new Promise((resolve, reject) => { proc.once('error', reject); proc.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`child exit ${code} ${signal}`))) })
  })
  const done = Promise.all(children)
  done.catch(() => {})
  const deadline = Date.now() + 4000
  while (![0, 1].every(id => fs.existsSync(join(f.directory, 'ready-' + id)))) {
    assert.ok(Date.now() < deadline, '子进程须及时抵达并发屏障')
    await delay(10)
  }
  fs.writeFileSync(join(f.directory, 'go'), '1')
  await done
  assert.equal(fs.readFileSync(join(f.directory, 'posts'), 'utf8').trim().split('\n').length, 1)
  const outputs = [0, 1].map(id => JSON.parse(fs.readFileSync(join(f.directory, 'out-' + id), 'utf8')))
  assert.equal(outputs.filter(o => o.ok).length, 1)
  assert.equal(outputs.filter(o => o.do_not_retry && o.submitted === false).length, 1)
})
