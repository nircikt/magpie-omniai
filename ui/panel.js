// Provider-panel bridge shell (host-loaded). The host page CSP allows same-origin
// scripts only, so this logic stays in an external file (keyruo/openminds pattern).
// A provider panel hello carries no service address in magpie 0.1.5560; a user
// click navigates THIS iframe to the loopback service. Wails blocks 127.0.0.1
// navigation, so the target host is localhost. No auto-navigation, no auto-claim:
// the entries only carry a ?view= hint, and a pasted code rides along only to the
// redeem view, where the service page clears it from the URL and still asks for
// an explicit confirmation before any POST.
(async () => {
  const status = document.getElementById("status")
  const code = document.getElementById("code")
  const post = () => {
    try {
      const h = Math.ceil(document.body.getBoundingClientRect().height)
      parent.postMessage({ magpie: 1, method: "size", params: { height: Math.max(34, Math.min(160, h)) } }, "*")
    } catch {}
  }
  // The host applies the height asynchronously; post once now, once after layout,
  // and once after fonts settle so a two-row entry is never clipped.
  const fit = () => {
    post()
    requestAnimationFrame(post)
    setTimeout(post, 250)
  }
  try {
    await magpie.ready
    // GUI provider IDs are namespaced by the host; auth storage still uses omniai.
    if (!["omniai", "omniai-plugin"].includes(magpie.context?.provider?.id)) throw new Error("请在 OmniAI 设置中打开签到与兑换入口")
    const options = await magpie.options.get()
    if (options?.ui === false) { status.textContent = "签到与兑换页面已在插件选项中关闭"; fit(); return }
    const raw = options?.uiPort
    const port = raw === undefined || raw === null || raw === "" ? 3500 : (typeof raw === "number" || (typeof raw === "string" && /^\d+$/.test(raw)) ? Number(raw) : NaN)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("uiPort 必须是 1–65535 整数")
    const base = `http://localhost:${port}/`
    // Navigate with replace: the host serves this panel shell at a wails.localhost
    // URL that refuses a second load, so going "back" here lands on a dead page.
    // Collapsing is handled inside the service page instead (collapse to one row).
    const go = (query) => {
      for (const id of ["entry-redeem", "entry-checkin", "open"]) document.getElementById(id).disabled = true
      code.disabled = true
      parent.postMessage({ magpie: 1, method: "size", params: { height: 620 } }, "*")
      location.replace(base + query)
    }
    // A pasted code goes straight to the redeem view; the code is not kept here and
    // the service page strips it from the address bar once it fills the field.
    const redeem = () => {
      const value = code.value.trim()
      if (!value) { go("?view=redeem"); return }
      go("?view=redeem&code=" + encodeURIComponent(value))
    }
    const syncRedeem = () => { document.getElementById("entry-redeem").disabled = !code.value.trim() }
    code.disabled = false
    code.oninput = syncRedeem
    code.onkeydown = (event) => { if (event.key === "Enter") { event.preventDefault(); redeem() } }
    document.getElementById("entry-redeem").onclick = redeem
    document.getElementById("entry-checkin").disabled = false
    document.getElementById("entry-checkin").onclick = () => go("?view=checkin")
    document.getElementById("open").disabled = false
    document.getElementById("open").onclick = () => go("")
    syncRedeem()
    fit()
  } catch (error) { status.textContent = String(error?.message || error); fit() }
})()
