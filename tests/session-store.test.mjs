import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, mkdirSync, statSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { createSessionStore } from "../src/session-store.mjs"

const moduleUrl = new URL("../src/session-store.mjs", import.meta.url).href
const base = { type: "api", key: "fixture-key-a", uid: 7, accountId: "fixture@example.test", metadata: { uid: 7, email: "fixture@example.test", retained: true }, access: "fixture-access-0", refresh: "fixture-refresh-0", expires: 100 }
const next = (n) => ({ ...base, access: `fixture-access-${n}`, refresh: `fixture-refresh-${n}`, expires: 100 + n })

function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), "omniai-session-store-test-"))
  t.after(() => {
    // List only this test's own newly created directory before removing fixtures.
    const candidates = readdirSync(directory, { recursive: true })
    assert.ok(candidates.every((name) => !String(name).includes("..")))
    rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

function child(code) {
  return new Promise((resolve, reject) => {
    const processHandle = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "pipe"] })
    let stderr = ""
    processHandle.stderr.on("data", (chunk) => { stderr += chunk })
    const timer = setTimeout(() => {
      processHandle.kill("SIGKILL")
      reject(new Error("session store child timed out"))
    }, 15_000)
    processHandle.once("error", (error) => { clearTimeout(timer); reject(error) })
    processHandle.once("exit", (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`session store child exit ${code}: ${stderr}`))
    })
  })
}

test("real sidecar survives reconstruction and preserves all three session fields", (t) => {
  const directory = temporary(t)
  const hostPath = join(directory, "plugin-auth.json")
  const hostText = JSON.stringify({ omniai: base })
  writeFileSync(hostPath, hostText)
  const store = createSessionStore({ directory })
  assert.equal(store.write("omniai#one", next(1), base), true)
  const recovered = createSessionStore({ directory }).read("omniai#one", base)
  assert.deepEqual(recovered, next(1))
  assert.deepEqual(base.metadata, { uid: 7, email: "fixture@example.test", retained: true })
  assert.equal(base.access, "fixture-access-0")
  assert.equal(readFileSync(hostPath, "utf8"), hostText)
  assert.deepEqual(readdirSync(directory).sort(), ["omniai-sessions.json", "plugin-auth.json"])
  const doc = JSON.parse(readFileSync(join(directory, "omniai-sessions.json"), "utf8"))
  const entry = Object.values(doc.sessions)[0]
  for (const name of ["access", "refresh", "expires"]) assert.equal(Object.hasOwn(entry, name), true)
  assert.equal(entry.refresh, next(1).refresh)
  assert.equal(JSON.stringify(doc).includes(base.key), false)
  assert.equal(JSON.stringify(doc).includes(base.accountId), false)
  if (process.platform !== "win32") assert.equal(statSync(join(directory, "omniai-sessions.json")).mode & 0o077, 0)
})

test("scope, changed Key and account identity each isolate stored refresh", (t) => {
  const store = createSessionStore({ directory: temporary(t) })
  assert.equal(store.write("omniai#one", next(1), base), true)
  for (const auth of [
    { ...base, key: "fixture-key-b" },
    { ...base, uid: 8 },
    { ...base, accountId: "other@example.test" },
    { ...base, metadata: { ...base.metadata, email: "other@example.test" } },
  ]) assert.equal(store.read("omniai#one", auth), auth)
  assert.equal(store.read("omniai#two", base), base)
  const changed = { ...next(2), key: "fixture-key-b" }
  assert.equal(store.write("omniai#one", changed, { ...base, key: changed.key }), true)
  assert.equal(store.read("omniai#one", base).refresh, next(1).refresh)
  assert.equal(store.read("omniai#one", { ...base, key: changed.key }).refresh, changed.refresh)
})

test("same Key new sign-in does not adopt old sidecar even at equal expiry", (t) => {
  const store = createSessionStore({ directory: temporary(t) })
  const rotated = next(1)
  assert.equal(store.write("one", rotated, base), true)
  const signedIn = { ...base, access: "new-sign-in-access", refresh: "new-sign-in-refresh", expires: rotated.expires }
  assert.equal(store.read("one", signedIn), signedIn)
  assert.equal(store.read("one", { ...base, refresh: "new-sign-in-refresh" }).refresh, "new-sign-in-refresh")
  const newerHost = { ...base, expires: rotated.expires + 1 }
  assert.equal(store.read("one", newerHost), newerHost)
})

test("rotation keeps initial generation across repeated reconstruction with bounded hashes", (t) => {
  const directory = temporary(t)
  let previous = base
  for (let n = 1; n <= 8; n++) {
    const store = createSessionStore({ directory })
    const rotated = next(n)
    assert.equal(store.write("one", rotated, previous), true)
    assert.deepEqual(createSessionStore({ directory }).read("one", base), rotated)
    assert.deepEqual(store.read("one", previous), rotated)
    previous = rotated
  }
  const entry = Object.values(JSON.parse(readFileSync(join(directory, "omniai-sessions.json"), "utf8")).sessions)[0]
  assert.deepEqual(Object.keys(entry).sort(), ["access", "binding", "current", "expires", "origin", "prior", "refresh"])
  assert.deepEqual(createSessionStore({ directory }).read("one", previous), previous)
})

test("equal-expiry rotation and explicit refresh clearing are recovered", (t) => {
  const directory = temporary(t)
  const store = createSessionStore({ directory })
  const rotated = { ...base, access: "fixture-same-expiry", refresh: "", expires: 100 }
  assert.equal(store.write("one", rotated, base), true)
  assert.deepEqual(createSessionStore({ directory }).read("one", base), rotated)
  const cleared = { ...rotated, expires: 0 }
  assert.equal(store.write("one", cleared, rotated), true)
  assert.equal(store.read("one", { ...rotated, expires: 0 }).expires, 0)
})

test("default store is isolated instance memory and creates no default directory", () => {
  const one = createSessionStore()
  const two = createSessionStore()
  assert.equal(one.write("one", next(1), base), true)
  assert.deepEqual(one.read("one", base), next(1))
  assert.equal(two.read("one", base), base)
  assert.equal(createSessionStore({ directory: " " }).write("one", base), true)
})

test("disk errors, damaged document and target directory report false and keep prior data", (t) => {
  const directory = temporary(t)
  const fileDirectory = join(directory, "regular-file")
  writeFileSync(fileDirectory, "fixture")
  const broken = createSessionStore({ directory: fileDirectory })
  assert.equal(broken.write("one", next(1), base), false)
  assert.equal(broken.read("one", base), base)

  const corruptDirectory = join(directory, "corrupt")
  mkdirSync(corruptDirectory)
  const corruptPath = join(corruptDirectory, "omniai-sessions.json")
  writeFileSync(corruptPath, "{broken")
  const corrupt = createSessionStore({ directory: corruptDirectory })
  assert.equal(corrupt.read("one", base), base)
  assert.equal(corrupt.write("one", next(1), base), false)
  assert.equal(readFileSync(corruptPath, "utf8"), "{broken")
  assert.deepEqual(readdirSync(corruptDirectory), ["omniai-sessions.json"])

  const renameDirectory = join(directory, "rename-failure")
  mkdirSync(join(renameDirectory, "omniai-sessions.json"), { recursive: true })
  assert.equal(createSessionStore({ directory: renameDirectory }).write("one", next(1), base), false)
  assert.deepEqual(readdirSync(renameDirectory), ["omniai-sessions.json"])
})

test("atomic publication failure preserves the last rotation and removes temp and lock", async (t) => {
  const directory = temporary(t)
  const store = createSessionStore({ directory })
  assert.equal(store.write("one", next(1), base), true)
  const before = readFileSync(join(directory, "omniai-sessions.json"), "utf8")
  await child(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { createSessionStore } from ${JSON.stringify(moduleUrl)};
    const originalRename = fs.renameSync;
    fs.renameSync = () => { throw Object.assign(new Error('fixture publication failure'), { code: 'EACCES' }); };
    syncBuiltinESMExports();
    const store = createSessionStore({ directory: ${JSON.stringify(directory)} });
    const saved = store.write('one', ${JSON.stringify(next(2))}, ${JSON.stringify(next(1))});
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    if (saved !== false) process.exit(2);
  `)
  assert.equal(readFileSync(join(directory, "omniai-sessions.json"), "utf8"), before)
  assert.deepEqual(createSessionStore({ directory }).read("one", base), next(1))
  assert.deepEqual(readdirSync(directory), ["omniai-sessions.json"])
})

test("invalid auth and mismatched original identity fail without creating disk files", (t) => {
  const directory = temporary(t)
  const store = createSessionStore({ directory })
  for (const auth of [null, {}, { access: "orphan", refresh: "orphan" }, { ...base, expires: NaN }, { ...base, refresh: 7 }]) {
    assert.equal(store.write("one", auth), false)
    assert.equal(store.read("one", auth), auth)
  }
  assert.equal(store.write("one", next(1), { ...base, key: "another-key" }), false)
  assert.deepEqual(readdirSync(directory), [])
})

test("live short lock returns false, dead owner is reclaimed, no temporary leftovers", (t) => {
  const directory = temporary(t)
  const lock = join(directory, "omniai-sessions.json.lock")
  mkdirSync(lock)
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, token: "fixture-live" }))
  const store = createSessionStore({ directory })
  assert.equal(store.write("one", next(1), base), false)
  assert.equal(existsSync(join(directory, "omniai-sessions.json")), false)
  assert.equal(JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")).token, "fixture-live")
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: 2147483647, token: "fixture-dead" }))
  assert.equal(store.write("one", next(1), base), true)
  assert.deepEqual(readdirSync(directory), ["omniai-sessions.json"])
})

test("cross-process writers preserve independent scopes instead of overwriting full snapshot", async (t) => {
  const directory = temporary(t)
  await Promise.all(Array.from({ length: 6 }, (_, worker) => child(`
    import { createSessionStore } from ${JSON.stringify(moduleUrl)};
    const store = createSessionStore({ directory: ${JSON.stringify(directory)} });
    const auth = { key: 'fixture-worker-' + ${worker}, access: 'fixture-access', refresh: 'fixture-refresh', expires: 100 };
    for (let n = 0; n < 20; n++) {
      const deadline = Date.now() + 10_000;
      while (!store.write('worker-${worker}-' + n, { ...auth, access: 'fixture-rotated' }, auth)) {
        if (Date.now() >= deadline) process.exit(2);
        await new Promise((resolve) => setTimeout(resolve, 2 + Math.random() * 5));
      }
    }
  `)))
  const doc = JSON.parse(readFileSync(join(directory, "omniai-sessions.json"), "utf8"))
  assert.equal(Object.keys(doc.sessions).length, 120)
  for (let worker = 0; worker < 6; worker++) {
    for (let n = 0; n < 20; n++) {
      const auth = { key: `fixture-worker-${worker}`, access: "fixture-access", refresh: "fixture-refresh", expires: 100 }
      assert.deepEqual(createSessionStore({ directory }).read(`worker-${worker}-${n}`, auth), { ...auth, access: "fixture-rotated" })
    }
  }
  assert.deepEqual(readdirSync(directory), ["omniai-sessions.json"])
})
