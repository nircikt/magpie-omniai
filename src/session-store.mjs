// Private session sidecar. No host auth writes, network calls, or credential logging.
// Omitted directory deliberately means instance-local memory, never a host config path.
import {
  mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, rmSync,
  statSync, existsSync, openSync, fsyncSync, closeSync,
} from "node:fs"
import { join } from "node:path"
import { createHash, randomUUID } from "node:crypto"

const FILE = "omniai-sessions.json"
const ORPHAN_LOCK_MS = 30_000
const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value)
const text = (value) => typeof value === "string" || typeof value === "number" ? String(value).trim() : ""
const digest = (value) => createHash("sha256").update(value).digest("hex")

// 唯一 uid 归一化口径（trim；空/空白回退 metadata.uid），store 与 manager 共用，杜绝 ??/|| 分裂。
// Single shared uid accessor (trim; fall back to metadata.uid when empty/whitespace). Store and
// manager both use it so the same account never drifts into two bindings (R4-2).
export function normalizedUid(auth) {
  return text(auth?.uid) || text(auth?.metadata?.uid)
}

function bindingOf(auth) {
  if (!isObject(auth)) return null
  // Bind the original static Key AND account identity. Access/refresh rotate and are
  // deliberately excluded. A Key change on the same uid must invalidate adoption.
  const key = text(auth.key).replace(/^Bearer\s+/i, "").trim()
  const uid = normalizedUid(auth)
  const account = text(auth.accountId)
  const email = text(auth.metadata?.email).toLowerCase()
  if (!key && !uid && !account && !email) return null
  return digest(JSON.stringify({ key, uid, account, email }))
}

function entryKey(scope, binding) {
  return digest(JSON.stringify([text(scope) || "default", binding]))
}

function generationOf(auth) {
  if (!isObject(auth)) return null
  const access = typeof auth.access === "string" ? auth.access : ""
  const refresh = typeof auth.refresh === "string" ? auth.refresh : ""
  return access || refresh ? digest(JSON.stringify([access, refresh])) : null
}

function belongsTo(entry, generation) {
  return !!generation && [entry?.origin, entry?.prior, entry?.current].includes(generation)
}

function rotatedEntry(previous, binding, session, original) {
  const prior = generationOf(original)
  const current = generationOf(session)
  return {
    binding, ...session,
    origin: belongsTo(previous, prior) ? previous.origin : prior,
    prior,
    current,
  }
}

function sessionOf(auth) {
  if (!isObject(auth)) return null
  if (!["access", "refresh", "expires"].some((name) => Object.hasOwn(auth, name))) return null
  // All three fields are explicit, including refresh:"" and expires:0. Callers
  // pass the merged auth record so a partial refresh response loses no fields.
  if (auth.access !== undefined && typeof auth.access !== "string") return null
  if (auth.refresh !== undefined && typeof auth.refresh !== "string") return null
  if (auth.expires !== undefined && (!Number.isFinite(auth.expires) || auth.expires < 0)) return null
  return { access: auth.access ?? "", refresh: auth.refresh ?? "", expires: auth.expires ?? 0 }
}

function readDocument(path) {
  try {
    const doc = JSON.parse(readFileSync(path, "utf8"))
    if (doc?.version !== 1 || !isObject(doc.sessions)) throw new Error("session sidecar shape")
    return doc
  } catch (error) {
    if (error?.code === "ENOENT") return { version: 1, sessions: {} }
    // A damaged/unreadable file is not an empty store: write must preserve it and
    // report false instead of silently erasing other accounts during RMW.
    throw error
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try { process.kill(pid, 0); return true } catch (error) {
    if (error?.code === "ESRCH") return false
    if (error?.code === "EPERM") return true
    return null
  }
}

function ownerOf(path) {
  try { return JSON.parse(readFileSync(join(path, "owner.json"), "utf8")) } catch { return null }
}

function reclaimDeadLock(path) {
  const owner = ownerOf(path)
  if (owner) {
    if (alive(owner.pid) !== false) return
  } else {
    try { if (Date.now() - statSync(path).mtimeMs < ORPHAN_LOCK_MS) return } catch { return }
  }
  // Atomic move before removal, then recheck the snapshot: never unlink a new
  // owner's lock after observing a stale one (compare-then-unlink race).
  const aside = `${path}.stale-${randomUUID()}`
  try { renameSync(path, aside) } catch { return }
  const moved = ownerOf(aside)
  if (JSON.stringify(moved) !== JSON.stringify(owner)) {
    try { if (!existsSync(path)) renameSync(aside, path) } catch { /* preserve unverified owner */ }
    return
  }
  try { rmSync(aside, { recursive: true, force: true }) } catch { /* harmless dead lock */ }
}

function acquireFileLock(directory) {
  const path = join(directory, `${FILE}.lock`)
  const token = randomUUID()
  // Never wait synchronously on a live writer: callers receive false immediately
  // and the refresh manager retains its already-rotated in-memory session.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(path, { mode: 0o700 })
      try {
        writeFileSync(join(path, "owner.json"), JSON.stringify({ pid: process.pid, token }), { mode: 0o600, flag: "wx" })
      } catch (error) {
        try { rmSync(path, { recursive: true, force: true }) } catch { /* orphan is reclaimed later */ }
        throw error
      }
      return { path, token }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      reclaimDeadLock(path)
    }
  }
  throw new Error("session sidecar lock held")
}

function releaseFileLock(lock) {
  if (!lock || ownerOf(lock.path)?.token !== lock.token) return
  // Live owners are never reclaimed, so matching our token is stable here.
  try { rmSync(lock.path, { recursive: true, force: true }) } catch { /* write result remains truthful */ }
}

function atomicWrite(path, document) {
  const temp = `${path}.${process.pid}-${randomUUID()}.tmp`
  let fd
  try {
    // Exclusive, owner-only temp file in the same directory; rename publishes the
    // entire token rotation at once. Existing broad target modes are not reused.
    fd = openSync(temp, "wx", 0o600)
    writeFileSync(fd, `${JSON.stringify(document)}\n`, "utf8")
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, path)
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* best effort */ } }
    try { unlinkSync(temp) } catch { /* renamed or never created */ }
  }
}

/**
 * createSessionStore({ directory? }) -> synchronous { read(scope, auth), write(scope, auth, original = auth) }.
 * Pass pre-refresh original to retain recovery from the unchanged host generation.
 * Explicit directory stores ONLY omniai-sessions.json plus short-lived private lock/temp files.
 * No directory uses isolated instance memory. Call write inside the refresh coordinator's lock;
 * the additional short sidecar lock serializes RMW across different refresh/account locks.
 */
export function createSessionStore({ directory } = {}) {
  const disk = typeof directory === "string" && !!directory.trim()
  const path = disk ? join(directory, FILE) : null
  const memory = { version: 1, sessions: {} }

  function read(scope, auth) {
    const binding = bindingOf(auth)
    if (!binding) return auth
    try {
      const doc = disk ? readDocument(path) : memory
      const entry = doc.sessions[entryKey(scope, binding)]
      if (!isObject(entry) || entry.binding !== binding || !belongsTo(entry, generationOf(auth))) return auth
      const session = sessionOf(entry)
      if (!session) return auth
      // An explicitly newer host expiry wins, including all host token fields.
      // Equal expiry adopts the sidecar: rotation can retain the same expiry.
      const hostExpires = Number(auth.expires)
      if (Number.isFinite(hostExpires) && hostExpires > session.expires) return auth
      return { ...auth, ...session }
    } catch { return auth }
  }

  function write(scope, auth, original = auth) {
    const binding = bindingOf(auth)
    const session = sessionOf(auth)
    if (!binding || !session || bindingOf(original) !== binding || !generationOf(original)) return false
    const key = entryKey(scope, binding)
    if (!disk) {
      memory.sessions[key] = rotatedEntry(memory.sessions[key], binding, session, original)
      return true
    }
    let lock
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      lock = acquireFileLock(directory)
      const document = readDocument(path) // RMW entirely inside the independent lock.
      document.sessions[key] = rotatedEntry(document.sessions[key], binding, session, original)
      atomicWrite(path, document)
      return true
    } catch { return false } finally { releaseFileLock(lock) }
  }

  return { read, write }
}
