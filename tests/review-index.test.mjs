// Real production reader/writer; FS hooks model a second process at exact syscall boundaries.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionManager, resetSessionManager, readIndexMerged } from "../src/session-manager.mjs"
import { acquireLock, releaseLock } from "../src/scheduler.mjs"

const FILE = "omniai-refresh-index.json"
const PENDING = `${FILE}.pending-`
const TTL = 86_400_000
const entry = (access, at = Date.now()) => ({ access, refresh: `${access}-refresh`, expires: Date.now() + 3600_000, at })
const save = (dir, name, obj) => fs.writeFileSync(join(dir, name), JSON.stringify(obj))
const pending = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith(PENDING))
async function fixture(t, fn) {
  const directory = fs.mkdtempSync(join(tmpdir(), "omniai-review-index-"))
  resetSessionManager()
  try { await fn(directory) }
  finally {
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
async function rotate(directory, suffix = "x") {
  const auth = { key: `key-${suffix}`, access: "old", refresh: `old-${suffix}`, expires: 1 }
  const manager = createSessionManager({
    directory, readAuth: async () => auth, persist: async () => true,
    refreshFn: async () => ({ access: `new-${suffix}`, refresh: `rotated-${suffix}`, expires: Date.now() + 3600_000 }),
  })
  return manager.ensure(auth)
}

test("index reads basename sidecars, isolates corrupt files, filters TTL in both stores and resolves ties independently of location", async (t) => {
  await fixture(t, async (dir) => {
    const now = Date.now()
    const newest = entry("newest", now - 100)
    const older = entry("older", now - 200)
    const tieA = entry("a", now - 100)
    const tieZ = entry("z", now - 100)
    save(dir, FILE, { main: newest, newerMain: newest, newerSide: older, tieMain: tieZ, tieSide: tieA, staleMain: entry("stale", now - TTL - 1) })
    fs.writeFileSync(join(dir, `${PENDING}00-corrupt`), "{broken")
    save(dir, `${PENDING}10-older`, { newerMain: older, newerSide: newest, tieMain: tieA, tieSide: tieZ, side: newest })
    save(dir, `${PENDING}20-junk`, { mixedValid: newest, staleSide: entry("stale", now - TTL - 1), missingAt: { access: "bad" }, future: entry("future", now + TTL), stringAt: { ...newest, at: String(now) }, array: [] })
    const result = readIndexMerged(dir)
    assert.deepEqual(Object.keys(result).sort(), ["main", "mixedValid", "newerMain", "newerSide", "side", "tieMain", "tieSide"].sort())
    assert.equal(result.newerMain.access, "newest")
    assert.equal(result.newerSide.access, "newest")
    assert.equal(result.tieMain.access, "z")
    assert.equal(result.tieSide.access, "z")
  })
})

test("lock-free reader survives compaction between sidecar enumeration and reading", async (t) => {
  await fixture(t, async (dir) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
    const value = { D0: entry("adopt") }
    const side = join(dir, `${PENDING}race`)
    save(dir, FILE, {})
    save(dir, `${PENDING}race`, value)
    let moved = false
    hook(t, "readFileSync", (read, path, ...args) => {
      if (path === side && !moved) {
        moved = true
        // Independent compactor: commit main, then delete precisely its consumed sidecar.
        // Its newer stamp is after this reader began; it must not be mistaken for future data.
        t.mock.timers.tick(10)
        value.D0 = entry("adopt-newer")
        save(dir, `${FILE}.fixture`, value)
        fs.renameSync(join(dir, `${FILE}.fixture`), join(dir, FILE))
        fs.unlinkSync(side)
      }
      return read(path, ...args)
    })
    assert.equal(readIndexMerged(dir).D0?.access, "adopt-newer")
    assert.equal(moved, true)
  })
})

test("locked RMW retains sidecar published after its snapshot and compacts only after commit", async (t) => {
  await fixture(t, async (dir) => {
    save(dir, FILE, { holder: entry("holder") })
    const before = `${PENDING}before`
    const late = `${PENDING}late`
    save(dir, before, { before: entry("before") })
    let commits = 0
    hook(t, "renameSync", (rename, from, to) => {
      if (to === join(dir, FILE)) {
        commits++
        assert.ok(fs.existsSync(join(dir, before)) || commits > 1, "cleanup must follow rename")
        if (commits === 1) save(dir, late, { late: entry("late") })
        if (commits === 2) assert.ok(fs.existsSync(join(dir, late)), "post-snapshot sidecar must survive first cleanup")
      }
      return rename(from, to)
    })
    await rotate(dir)
    const idx = readIndexMerged(dir)
    for (const name of ["holder", "before", "late"]) assert.equal(idx[name]?.access, name)
    assert.equal(Object.keys(idx).length, 5, "three fixtures plus old/new digest")
    assert.equal(commits, 2)
    assert.deepEqual(pending(dir), [], "consumed immutable sidecars deduplicate on successful commit")
  })
})

test("failed main rename retains adoption sidecars and cleans temporary writes", async (t) => {
  await fixture(t, async (dir) => {
    save(dir, FILE, { main: entry("main") })
    save(dir, `${PENDING}retain`, { D0: entry("retain") })
    hook(t, "renameSync", (rename, from, to) => {
      if (to === join(dir, FILE)) throw Object.assign(new Error("fixture I/O failure"), { code: "EACCES" })
      return rename(from, to)
    })
    await rotate(dir)
    assert.equal(readIndexMerged(dir).D0?.access, "retain")
    assert.equal(readIndexMerged(dir).main?.access, "main")
    // R4-1 兜底：主索引 rename 永久失败时，轮换收养键降级发布到 UUID sidecar
    // （claim + retain 两条）以保收养；读取序完整、收养键仍在合并索引。
    assert.equal(Object.values(readIndexMerged(dir)).some((e) => e?.access === "new-x"), true, "rotated adoption entry must survive in the merged index")
    assert.equal(pending(dir).length, 3)
    assert.equal(fs.readdirSync(dir).some((n) => n.startsWith(`${FILE}.tmp-`)), false)
  })
})

test("sidecar cleanup is bounded per write and drains duplicate backlog without dropping live entries", async (t) => {
  await fixture(t, async (dir) => {
    for (let i = 0; i < 300; i++) save(dir, `${PENDING}${String(i).padStart(3, "0")}`, { D0: entry("deduplicated", Date.now() - 100) })
    await rotate(dir, "first")
    assert.equal(pending(dir).length, 44, "two commits remove at most 128 files each")
    assert.equal(readIndexMerged(dir).D0?.access, "deduplicated")
    await rotate(dir, "second")
    assert.equal(pending(dir).length, 0)
    assert.equal(readIndexMerged(dir).D0?.access, "deduplicated")
  })
})

test("fallback publishes complete UUID sidecars atomically, prunes expired junk while locked, and never RMWs main", { timeout: 15000 }, async (t) => {
  await fixture(t, async (dir) => {
    const holder = { holder: entry("holder") }
    save(dir, FILE, holder)
    save(dir, `${PENDING}expired`, { expired: entry("expired", Date.now() - TTL - 1) })
    fs.writeFileSync(join(dir, `${FILE}.tmp-abandoned`), "partial")
    fs.writeFileSync(join(dir, `${PENDING}bad-old`), "{")
    for (const name of [`${FILE}.tmp-abandoned`, `${PENDING}bad-old`]) fs.utimesSync(join(dir, name), new Date(0), new Date(0))
    const mainText = fs.readFileSync(join(dir, FILE), "utf8")
    const lock = acquireLock(dir, "refresh-index")
    assert.equal(lock.ok, true)
    const publications = []
    hook(t, "writeFileSync", (write, path, data, ...args) => {
      if (String(path).startsWith(join(dir, `${FILE}.tmp-`))) {
        assert.deepEqual(pending(dir).filter((n) => ![`${PENDING}expired`, `${PENDING}bad-old`].includes(n)), publications)
      }
      return write(path, data, ...args)
    })
    hook(t, "renameSync", (rename, from, to) => {
      assert.notEqual(to, join(dir, FILE), "fallback must never replace main")
      assert.match(String(to), /\.pending-\d+-[0-9a-f-]{36}$/)
      JSON.parse(fs.readFileSync(from, "utf8"))
      const result = rename(from, to)
      publications.push(String(to).slice(dir.length + 1))
      return result
    })
    try { await rotate(dir) } finally { releaseLock(lock) }
    assert.equal(publications.length, 2)
    assert.equal(new Set(publications).size, 2)
    assert.equal(fs.readFileSync(join(dir, FILE), "utf8"), mainText)
    assert.equal(Object.keys(readIndexMerged(dir)).length, 3)
    assert.equal(fs.existsSync(join(dir, `${PENDING}expired`)), false)
    assert.equal(fs.existsSync(join(dir, `${PENDING}bad-old`)), false)
    assert.equal(fs.existsSync(join(dir, `${FILE}.tmp-abandoned`)), false)
  })
})
