#!/usr/bin/env node
// verify-release.mjs — one-command proof that a plugin release is real.
// See references/battle-tested.md V1: never claim "merged / tagged / installed"
// without this passing with exit 0.
//
//   node scripts/verify-release.mjs <repoDir> [tag] [magpieSpecSubstring]
//
//   tag 可省略：缺省取 package.json 的 version 拼成 v<version>（版本单一真源，
//   脚本里不硬编码版本号；tag 与 package.json 不一致仍然判失败）。
//
// Checks, all against live state:
//   1. working tree clean
//   2. HEAD == the tag's commit                 (tag points at the real code)
//   3. package.json version == tag minus "v"    (no version drift)
//   4. GitHub Release exists and is not a draft
//   5. the Release tag commit == local HEAD     (Release built from that code)
//   6. magpie has the plugin registered, on, and every declared provider switched on
//      (trap #6: plugin on != provider on; provider off means every request 404s)
//   7. the registered spec resolves to this version (local path or github sha)
// Exit 0 only when every check passes.

import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { join } from "node:path"

const [repoDir, tagArg, specNeedle] = process.argv.slice(2)
if (!repoDir) {
  console.error("usage: node scripts/verify-release.mjs <repoDir> [tag] [magpieSpecSubstring]")
  process.exit(2)
}

// 版本从 package.json 推导，tag 只是外部声明：两者不一致由第 3 步判失败
let pkg
try {
  pkg = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8"))
} catch (e) {
  console.error("cannot read package.json in " + repoDir + ": " + String(e.message).split("\n")[0])
  process.exit(2)
}
const tag = tagArg || `v${pkg.version}`
console.log(`repo ${repoDir} · tag ${tag}（package.json ${pkg.version}）`)

const fails = []
const ok = (m) => console.log("  ok   " + m)
const bad = (m) => { fails.push(m); console.log("  FAIL " + m) }
const check = (cond, m) => (cond ? ok(m) : bad(m))

function runtimeHash(root) {
  const files = ['index.mjs', 'package.json']
  const walk = (relative) => {
    for (const entry of readdirSync(join(root, relative), {withFileTypes:true})) {
      const name = `${relative}/${entry.name}`
      if (entry.isDirectory()) walk(name)
      else if (entry.isFile()) files.push(name)
    }
  }
  walk('src')
  const hash = createHash('sha256')
  for (const file of files.sort()) {
    const bytes = readFileSync(join(root,file))
    hash.update(`${file.length}:${file}:${bytes.length}:`).update(bytes)
  }
  return hash.digest('hex')
}
const git = (...a) => execFileSync("git", a, { cwd: repoDir, encoding: "utf8" }).trim()
// api.github.com usually works without the proxy while codeload/github.com git
// transport is flaky; clear the proxy so gh reads the live refs directly.
const sh = (cmd, args) =>
  execFileSync(cmd, args, { encoding: "utf8", env: { ...process.env, HTTPS_PROXY: "", HTTP_PROXY: "", ALL_PROXY: "" } }).trim()

console.log("== 1. working tree ==")
const dirty = git("status", "--porcelain")
check(dirty === "", dirty === "" ? "clean" : "dirty:\n" + dirty)

console.log("== 2. tag points at HEAD ==")
const head = git("rev-parse", "HEAD")
let tagSha = ""
try { tagSha = git("rev-list", "-n1", tag) } catch { bad("tag missing locally: " + tag) }
check(tagSha === head, `HEAD ${head.slice(0, 7)} == ${tag} ${tagSha.slice(0, 7)}`)

console.log("== 3. version agrees ==")
const want = tag.replace(/^v/, "")
check(pkg.version === want, `package.json ${pkg.version} == ${want}`)

console.log("== 4/5. GitHub Release ==")
let remote = ""
try { remote = git("config", "--get", "remote.origin.url") } catch { bad("remote.origin missing") }
const slug = (remote.match(/github\.com[:/]([^/]+\/[^/.]+)/) || [])[1]
let rel = null
if (!slug) {
  if (remote) bad("cannot parse GitHub slug from remote: " + remote)
} else {
try {
  rel = JSON.parse(sh("gh", ["release", "view", tag, "--repo", slug, "--json", "tagName,isDraft,url"]))
} catch (e) { bad("gh release view failed: " + String(e.message).split("\n")[0]) }
if (rel) {
  check(rel.isDraft === false, "release published (not draft): " + rel.url)
  try {
    const ref = JSON.parse(sh("gh", ["api", `repos/${slug}/git/ref/tags/${tag}`]))
    let remoteSha = ref.object.sha
    if (ref.object.type === "tag") {
      remoteSha = JSON.parse(sh("gh", ["api", `repos/${slug}/git/tags/${remoteSha}`])).object.sha
    }
    check(remoteSha === head, `remote tag commit ${remoteSha.slice(0, 7)} == local HEAD`)
  } catch (e) { bad("remote tag lookup failed: " + String(e.message).split("\n")[0]) }
}
}

console.log("== 6/7. magpie install ==")
try {
  const list = sh("magpie", ["plugin", "list"])
  const lines = list.split(/\r?\n/)
  const needle = specNeedle || (slug ? slug.split("/")[1] : pkg.name)
  const idx = lines.findIndex((l) => l.includes(needle) && !l.includes("keepalive"))
  if (idx < 0) bad("plugin not registered: " + needle)
  else {
    const line = lines[idx]
    // the spec may contain spaces (local path); the tail is "[ (pkgname x.y.z) ] on|off"
    // on/off 只认行尾状态词：\bon\b 会被 spec 文本里的 "on" 凑出假绿。
    const parsed = line.trim().match(/^(.*?)(?:\s+\(([^)]*)\))?\s+(on|off)\s*$/)
    check(!!parsed && parsed[3] === "on", "registered and on: " + line.trim())
    const spec = parsed ? parsed[1].trim() : line.trim()
    const shown = parsed && parsed[2] ? (parsed[2].match(/(\d+\.\d+\.\d+)/) || [])[1] : undefined
    // 解析不到版本是门禁失败，不是静默跳过（旧 if(shown) 会放行未知版本）。
    check(shown === want, `magpie reports version ${shown ?? "(unparseable)"} == ${want}`)
    if (/^[A-Za-z]:[\\/]/.test(spec)) {
      const installed = JSON.parse(readFileSync(join(spec, "package.json"), "utf8"))
      check(installed.version === want, `local-path spec version ${installed.version} == ${want}`)
      const installedHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: spec, encoding: "utf8" }).trim()
      check(installedHead === head, "installed tree == released commit")
      check(runtimeHash(spec) === runtimeHash(repoDir), "installed runtime bytes == source")
    } else {
      const sha = (spec.match(/#([0-9a-f]{7,40})/) || [])[1]
      check(!!sha && head.startsWith(sha), `github spec sha ${sha} matches HEAD`)
      const pj = join(process.env.USERPROFILE || process.env.HOME, ".config", "magpie", "plugins", "node_modules", pkg.name, "package.json")
      try {
        const installed = JSON.parse(readFileSync(pj, "utf8"))
        check(installed.version === want, `installed package version ${installed.version} == ${want}`)
        check(runtimeHash(join(pj, '..')) === runtimeHash(repoDir), "installed runtime bytes == source")
      } catch { bad("installed package.json unreadable: " + pj) }
    }
    const provider = lines.slice(idx + 1).find((l) => /^\s+\S+\s+\(/.test(l))
    check(!!provider, "provider line present under plugin: " + (provider ? provider.trim() : "(missing)"))
    // 陷阱 #6：plugin on ≠ provider on（provider off → 请求全 404）。逐个核对声明的 provider 运行态开关。
    const providerIds = Object.keys(pkg.magpie?.providers ?? {})
    try {
      const provLines = sh("magpie", ["providers"]).split(/\r?\n/)
      for (const id of providerIds) {
        const pl = provLines.find((l) => new RegExp(`\\s${id}\\s`).test(l))
        if (!pl) bad(`provider ${id} not listed by magpie providers`)
        else check(!/switched off/.test(pl), `provider ${id} switched on`)
      }
    } catch (e) { bad("magpie providers failed: " + String(e.message).split("\n")[0]) }
  }
} catch (e) { bad("magpie plugin list failed: " + String(e.message).split("\n")[0]) }

console.log("")
console.log(`RESULT: ${fails.length} fail`)
process.exit(fails.length ? 1 : 0)