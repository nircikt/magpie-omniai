// audit5-session —— 第四轮独立审计（会话存储/续期方向）确证缺陷的红回归门。
// Round-4 independent audit regression gates for session storage / refresh coordination.
//
// 全部 import 真实源码；注入 refreshFn / 临时目录 / resetSessionManager 隔离全局态，零外网、零宿主写回。
// All tests import the REAL source; refreshFn injection, temp dirs and resetSessionManager isolate
// global state. No network, no host config writes (R4-4 redirects USERPROFILE in a child process).
//
// 确证缺陷 / Confirmed defects:
//   R4-1 (HIGH)   session-manager 锁定分支主索引 renameSync 在 Windows 被读端共享冲突拒绝（EPERM）时
//                 静默 return false，无 sidecar 兜底 -> 该次轮换的收养条目永久丢失 -> 旧一次性票被重消费。
//                 Locked-branch main commit swallows EPERM with no sidecar fallback -> adoption entry lost.
//   R4-2 (MED)    session-store 用 text(uid ?? metadata.uid)（空/空白 uid 不回退），manager 用 ||（回退）->
//                 同账号 uid 形态漂移算出两个 binding -> 收养 misses。Split uid normalization.
//   R4-3 (MED-LOW) 压实把主文件中 at 在未来的有效条目丢弃（readIndexSnapshot 只收 at<=now）-> 快钟写端条目被抹。
//                 Compaction drops valid future-at main entries.
//   R4-4 (LOW)    省略 directory 时锁/索引读落在宿主默认 workdir，索引写却被拒 -> 读写不对称。
//                 Omitted directory: locks/reads hit host workdir but writes refused -> asymmetric.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createSessionManager, resetSessionManager, readIndexMerged } from "../src/session-manager.mjs"
import { createSessionStore } from "../src/session-store.mjs"

const FILE = "omniai-refresh-index.json"
const PENDING = `${FILE}.pending-`
const future = () => Date.now() + 3_600_000
const past = () => Date.now() - 1_000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const H = (s) => createHash("sha256").update(s).digest("hex")
const text = (v) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "")
// 与 manager.bindingOf 同口径计算收养键 / mirror manager.bindingOf for adoption digests.
const mgrBinding = (a) => JSON.stringify([
  text(a?.key).replace(/^Bearer\s+/i, "").trim(),
  text(a?.uid) || text(a?.metadata?.uid),
  text(a?.accountId),
  text(a?.metadata?.email).toLowerCase(),
])
const mgrDigest = (dir, binding, r) => H(`${dir ?? ""}|${binding}|${r}`)
const indexPath = (dir) => join(dir, FILE)
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"))
const save = (dir, name, obj) => fs.writeFileSync(join(dir, name), JSON.stringify(obj))
const pending = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith(PENDING))

// 一次性 refresh 服务端：同枚票第二次呈现即 invalid_grant / one-time refresh server fixture.
function oneTimeRefreshFn(state) {
  return async (_fetch, presented) => {
    state.calls.push(presented)
    if (state.consumed.has(presented)) {
      throw Object.assign(new Error("invalid_grant"), { status: 401, code: "invalid_grant" })
    }
    state.consumed.add(presented)
    const n = state.seq++
    return { access: `ACCESS-${n}`, refresh: `REFRESH-${n}`, expires: future() }
  }
}

// 临时目录 + 全局态隔离；fs hook 经 syncBuiltinESMExports 同步到源码的命名导入。
// Temp dir + global-state isolation; fs hooks are synced into the source's named imports.
async function fixture(t, fn) {
  const directory = fs.mkdtempSync(join(tmpdir(), "omniai-audit5-session-"))
  resetSessionManager()
  try {
    await fn(directory)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    resetSessionManager()
    fs.rmSync(directory, { recursive: true, force: true })
  }
}
function hook(t, method, fn) {
  const original = fs[method].bind(fs)
  t.mock.method(fs, method, (...args) => fn(original, ...args))
  syncBuiltinESMExports()
}

// ---------------------------------------------------------------------------
// R4-1 —— 锁定分支主索引提交 EPERM 必须降级为 sidecar，绝不丢失已发布的活条目。
// Locked main-index commit EPERM must degrade to a sidecar; never lose a published live entry.
// 确定性注入：仅对主文件 rename 抛 EPERM（sidecar rename 放行），复现 Windows 读端共享冲突。
// Deterministic injection: EPERM on the main-file rename only (sidecar renames pass through).
// ---------------------------------------------------------------------------
test("R4-1 locked main-commit EPERM degrades to sidecar and preserves the old-ticket adoption entry", { timeout: 15000 }, async (t) => {
  await fixture(t, async (dir) => {
    save(dir, FILE, { holder: { access: "H", refresh: "HR", expires: future(), at: Date.now() } })
    const auth = { key: "sk-r41", uid: 1, access: "OLD", refresh: "R0", expires: past() }
    const binding = mgrBinding(auth)
    const D0 = mgrDigest(dir, binding, "R0")
    const state = { calls: [], consumed: new Set(), seq: 1 }
    const mgr = createSessionManager({
      directory: dir,
      readAuth: async () => auth,
      persist: async () => true,
      refreshFn: oneTimeRefreshFn(state),
    })
    // 主文件 rename 永远 EPERM；sidecar/其它 rename 放行 / main rename always EPERM, others pass.
    hook(t, "renameSync", (rename, from, to) => {
      if (to === indexPath(dir)) throw Object.assign(new Error("fixture sharing conflict"), { code: "EPERM" })
      return rename(from, to)
    })
    const rotated = await mgr.ensure(auth)
    assert.equal(rotated.refresh, "REFRESH-1")
    assert.equal(state.calls.length, 1, "rotation consumed the one-time ticket exactly once")
    // 收养键必须仍在合并索引中（主文件提交失败 -> sidecar 兜底）/ adoption key must survive.
    const merged = readIndexMerged(dir)
    assert.equal(merged[D0]?.refresh, "REFRESH-1", "旧票收养键 D0 丢失（锁定分支无 sidecar 兜底）")
    assert.equal(merged.holder?.access, "H", "降级不得抹掉主文件既有条目")
    assert.equal(fs.readdirSync(dir).some((n) => n.startsWith(`${FILE}.tmp-`)), false, "临时文件必须清理")

    // 模拟另一进程：清空进程内 lastGood/flights，仅留磁盘索引作收养通道。
    // Simulate another process: clear in-memory lastGood/flights, disk index is the only adoption channel.
    resetSessionManager()
    const adopted = await mgr.ensure(auth)
    assert.equal(adopted.refresh, "REFRESH-1", "第二进程必须收养活链而非重消费死票")
    assert.equal(state.calls.length, 1, `死票 R0 被重消费：calls=${JSON.stringify(state.calls)}`)
  })
})

test("R4-1 writeIndexEntry failure surfaces degraded on the returned auth", { timeout: 15000 }, async (t) => {
  await fixture(t, async (dir) => {
    const auth = { key: "sk-r41d", uid: 2, access: "OLD", refresh: "R0", expires: past() }
    const mgr = createSessionManager({
      directory: dir,
      readAuth: async () => auth,
      persist: async () => true,
      refreshFn: async () => ({ access: "ANEW", refresh: "RNEW", expires: future() }),
    })
    // 主文件与 sidecar rename 全部失败 -> writeIndexEntry 返回 false。
    // Both main and sidecar renames fail -> writeIndexEntry returns false.
    hook(t, "renameSync", () => { throw Object.assign(new Error("fixture I/O failure"), { code: "EPERM" }) })
    const got = await mgr.ensure(auth)
    assert.equal(got.access, "ANEW", "索引写失败不阻塞续期结果")
    assert.equal(got.degraded, true, "writeIndexEntry 返回 false 必须 surfaced degraded")
  })
})

// ---------------------------------------------------------------------------
// R4-2 —— store 与 manager 必须共用同一 uid 归一化（trim + 空回退 metadata.uid）。
// Store and manager must share one uid accessor (trim + fall back to metadata.uid when empty).
// ---------------------------------------------------------------------------
test("R4-2 store adopts across uid empty/whitespace/missing drift via metadata.uid fallback", { timeout: 15000 }, async (t) => {
  await fixture(t, async (dir) => {
    const store = createSessionStore({ directory: dir })
    const base = { key: "sk-r42", metadata: { uid: 42, email: "a@b.c" }, access: "A0", refresh: "R0", expires: future() }
    // 写：无顶层 uid；读：uid:"" —— 同账号必须收养 / write missing uid, read uid:"" -> adopt.
    assert.equal(store.write("omniai", { ...base, access: "A1", refresh: "R1" }, base), true)
    assert.equal(store.read("omniai", { ...base, uid: "" }).access, "A1", "uid:'' 漂移收养失败")
    // 写：uid:""；读：无顶层 uid / write uid:"", read missing -> adopt.
    const emptyBase = { ...base, uid: "" }
    assert.equal(store.write("s2", { ...emptyBase, access: "A2", refresh: "R2" }, emptyBase), true)
    const { uid: _drop, ...missing } = emptyBase
    assert.equal(store.read("s2", missing).access, "A2", "uid-missing 漂移收养失败")
    // 写：空白 uid；读：无顶层 uid / write whitespace uid, read missing -> adopt.
    const wsBase = { ...base, uid: "   " }
    assert.equal(store.write("s3", { ...wsBase, access: "A3", refresh: "R3" }, wsBase), true)
    const { uid: _drop2, ...missing2 } = wsBase
    assert.equal(store.read("s3", missing2).access, "A3", "whitespace-uid 漂移收养失败")
    // 对照：数字/字符串 uid 仍统一 / control: numeric vs string uid still unified.
    const numBase = { key: "sk-r42n", uid: 42, access: "A0", refresh: "R0", expires: future() }
    assert.equal(store.write("s4", { ...numBase, access: "A4", refresh: "R4" }, numBase), true)
    assert.equal(store.read("s4", { ...numBase, uid: "42" }).access, "A4", "numeric/string uid 收养失败")
  })
})

test("R4-2 manager treats uid:'' and missing uid (metadata.uid fallback) as one identity", { timeout: 15000 }, async (t) => {
  await fixture(t, async (dir) => {
    const state = { calls: [], consumed: new Set(), seq: 1 }
    const mgr = createSessionManager({
      directory: dir, readAuth: async () => null, persist: async () => true,
      refreshFn: oneTimeRefreshFn(state),
    })
    const a1 = { key: "sk-r42m", uid: "", metadata: { uid: 42 }, access: "OLD", refresh: "R0", expires: past() }
    const a2 = { key: "sk-r42m", metadata: { uid: 42 }, access: "OLD", refresh: "R0", expires: past() }
    const r1 = await mgr.ensure(a1)
    const r2 = await mgr.ensure(a2)
    assert.equal(state.calls.length, 1, "uid:'' 与 missing uid 必须共享单飞/收养，恰消费一次")
    assert.equal(r1.access, r2.access)
  })
})

// ---------------------------------------------------------------------------
// R4-3 —— 压实必须保留主文件中 at 在未来的有效条目（不提前收养、不提前删除）。
// Compaction must keep valid future-at main entries (do not adopt early, do not delete early).
// ---------------------------------------------------------------------------
test("R4-3 compaction keeps a valid future-at main entry until the clock catches up", { timeout: 15000 }, async (t) => {
  await fixture(t, async (dir) => {
    const stale = (r) => ({ key: "sk-r43", uid: 7, access: "OLD", refresh: r, expires: past() })
    const mgr = createSessionManager({
      directory: dir, readAuth: async () => null, persist: async () => true,
      refreshFn: async (_f, r) => ({ access: `A-${r}`, refresh: `N-${r}`, expires: future() }),
    })
    await mgr.ensure(stale("R0"))
    const futureAt = Date.now() + 150
    const main = readJson(indexPath(dir))
    main["fast-clock-writer-entry"] = { access: "AF", refresh: "RF", expires: future(), at: futureAt }
    save(dir, FILE, main)
    save(dir, `${PENDING}control-future`, { "sidecar-future-entry": { access: "AF2", refresh: "RF2", expires: future(), at: futureAt } })
    // 触发一次压实 / trigger a compaction.
    await mgr.ensure(stale("R9"))
    const after = readJson(indexPath(dir))
    assert.ok(after["fast-clock-writer-entry"], "快钟写端的主文件未来条目被压实抹掉")
    assert.ok(fs.existsSync(join(dir, `${PENDING}control-future`)), "未来 sidecar 文件不得提前删除")
    // 时钟未追上：不得提前收养 / before catch-up: must not adopt early.
    assert.equal(readIndexMerged(dir)["fast-clock-writer-entry"], undefined, "未来条目不得提前进入收养视图")
    await sleep(250)
    const merged = readIndexMerged(dir)
    assert.equal(merged["fast-clock-writer-entry"]?.access, "AF", "时钟追上后主文件未来条目应可收养")
    assert.equal(merged["sidecar-future-entry"]?.access, "AF2", "sidecar 未来条目应可收养")
  })
})

// ---------------------------------------------------------------------------
// R4-4 —— 省略 directory 必须读写对称：锁/索引读/索引写都走实例内存，绝不触碰宿主默认 workdir。
// Omitted directory must be symmetric: locks/reads/writes all use instance memory, never the host workdir.
// 子进程重定向 USERPROFILE 到临时 fake home，真实宿主配置零写入。
// Child redirects USERPROFILE to a temp fake home; the real host config is never written.
// ---------------------------------------------------------------------------
test("R4-4 omitted-directory manager uses instance memory and never touches the host workdir", { timeout: 20000 }, async (t) => {
  const fakeHome = fs.mkdtempSync(join(tmpdir(), "omniai-audit5-fakehome-"))
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }))
  const srcUrl = (name) => new URL(`../src/${name}`, import.meta.url).href
  const childCode = `
    import { existsSync, mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { homedir } from "node:os";
    import { createHash } from "node:crypto";
    import { createSessionManager, resetSessionManager } from ${JSON.stringify(srcUrl("session-manager.mjs"))};
    import { createSessionStore } from ${JSON.stringify(srcUrl("session-store.mjs"))};
    import { workDir } from ${JSON.stringify(srcUrl("scheduler.mjs"))};
    const future = () => Date.now() + 3600000;
    const past = () => Date.now() - 1000;
    const text = (v) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");
    const binding = (a) => JSON.stringify([text(a.key).replace(/^Bearer\\s+/i, "").trim(), text(a.uid) || text(a.metadata?.uid), text(a.accountId), text(a.metadata?.email).toLowerCase()]);
    const digest = (dir, b, r) => createHash("sha256").update((dir ?? "") + "|" + b + "|" + r).digest("hex");
    const wd = workDir(undefined);
    const out = { homedir: homedir(), workDirUndefined: wd };
    // 对照：纯内存 store 不落盘 / control: memory-only store creates nothing.
    const memStore = createSessionStore({});
    const mb = { key: "sk-mem", uid: 1, access: "A0", refresh: "R0", expires: future() };
    out.memStoreWrite = memStore.write("s", { ...mb, access: "A1", refresh: "R1" }, mb);
    out.memStoreRead = memStore.read("s", mb).access;
    // 省略 directory 的轮换：锁/索引去哪？ / omitted-dir rotation: where do locks/index go?
    resetSessionManager();
    const stale = { key: "sk-od", uid: 3, access: "OLD", refresh: "R0", expires: past() };
    let calls = 0;
    const mgr = createSessionManager({ readAuth: async () => null, persist: async () => true, refreshFn: async (_f, r) => { calls++; return { access: "A-" + r, refresh: "N-" + r, expires: future() }; } });
    const got = await mgr.ensure(stale);
    out.rotationAccess = got.access;
    out.rotationCalls = calls;
    out.defaultWorkDirExists = existsSync(wd);
    out.indexFileWritten = existsSync(join(wd, "omniai-refresh-index.json"));
    // 在默认 workdir 种一条目；省略 directory 的 manager 是否读它？（对称后不应读）
    // Seed an entry in the default workdir; an omitted-dir manager must NOT read it after the fix.
    resetSessionManager();
    const stale2 = { key: "sk-od", uid: 3, access: "OLD", refresh: "R9", expires: past() };
    const d = digest(undefined, binding(stale2), "R9");
    mkdirSync(wd, { recursive: true });
    writeFileSync(join(wd, "omniai-refresh-index.json"), JSON.stringify({ [d]: { access: "SEEDED-ACCESS", refresh: "SEEDED-REFRESH", expires: future(), at: Date.now() } }));
    let calls2 = 0;
    const mgr2 = createSessionManager({ readAuth: async () => null, persist: async () => true, refreshFn: async () => { calls2++; return { access: "A-R9", refresh: "N-R9", expires: future() }; } });
    const got2 = await mgr2.ensure(stale2);
    out.adoptedFromDefaultIndex = got2.access;
    out.adoptCalls = calls2;
    console.log(JSON.stringify(out));
  `
  const res = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
      env: { ...process.env, USERPROFILE: fakeHome, HOMEDRIVE: fakeHome.slice(0, 2), HOMEPATH: fakeHome.slice(2) },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = "", err = ""
    child.stdout.on("data", (d) => { out += d })
    child.stderr.on("data", (d) => { err += d })
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("R4-4 child timed out")) }, 15000)
    child.once("error", (e) => { clearTimeout(timer); reject(e) })
    child.once("exit", (code) => {
      clearTimeout(timer)
      try { resolve(JSON.parse(out.trim().split("\n").pop())) } catch { reject(new Error(`R4-4 child exit ${code}: ${err || out}`)) }
    })
  })
  assert.equal(res.homedir, fakeHome, "USERPROFILE 必须重定向到 fake home")
  assert.equal(res.workDirUndefined, join(fakeHome, ".config", "magpie", "plugin-work", "magpie-omniai"))
  assert.equal(res.memStoreWrite, true, "内存 store 写")
  assert.equal(res.memStoreRead, "A1", "内存 store 读")
  assert.equal(res.rotationCalls, 1, "轮换恰消费一次")
  assert.equal(res.rotationAccess, "A-R0")
  // 对称：省略 directory 不得创建宿主默认 workdir，也不得写/读宿主索引。
  // Symmetric: omitted directory must not create the host workdir nor write/read the host index.
  assert.equal(res.defaultWorkDirExists, false, "省略 directory 仍创建了宿主默认 workdir（锁/读不对称）")
  assert.equal(res.indexFileWritten, false, "省略 directory 不得写宿主索引")
  assert.equal(res.adoptCalls, 1, "省略 directory 不得从宿主索引收养（读不对称）")
  assert.equal(res.adoptedFromDefaultIndex, "A-R9", "省略 directory 应走实例内存而非宿主索引")
})