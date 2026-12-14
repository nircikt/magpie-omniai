// OmniAI provider-slot check-in & redeem panel: a loopback transport shell only.
// Business semantics (persistent redeem claim, confirm gates, code masking,
// deadline/cancel propagation) live in the same-package tools (src/tools.mjs);
// this service keeps NO UI journal and never lets keys, tokens, raw codes or
// emails reach the page. Host bridge shell: ui/panel.html (+panel.js).
import { createServer } from "node:http"
import { readFileSync, writeFileSync } from "node:fs"
import { randomBytes, createHash, timingSafeEqual } from "node:crypto"
import { join, resolve } from "node:path"
import { createRequire } from "node:module"
import { recordsOf } from "./credstore.mjs"

const VERSION = createRequire(import.meta.url)("../package.json").version
const MARKER = "magpie-omniai-panel"
const MAX_BODY = 8192
const MAX_CODE = 200
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src http://127.0.0.1:* http://localhost:*; frame-ancestors wails: http://wails.localhost http://127.0.0.1:* http://localhost:*; base-uri 'none'; form-action 'none'"
const UI_STYLE = readFileSync(new URL("../ui/panel.css", import.meta.url), "utf8")

export function uiPortOf(value, fallback = 3500) {
  if (value === undefined || value === null || value === "") return fallback
  const n = typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)) ? Number(value) : NaN
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("OmniAI uiPort 必须是 1–65535 整数")
  return n
}

// The UI gate token is a local CSRF secret, not a website credential: the page
// route already hands it to any loopback reader. Persisting it in the store dir
// keeps already-open panels valid when the plugin host reloads and a new process
// takes the port. First writer wins via wx; a corrupt file is replaced once; an
// unwritable store degrades to the per-process token instead of failing the panel.
const TOKEN_FILE = "omniai-panel-token.json"
function persistentToken(directory) {
  const file = join(directory, TOKEN_FILE)
  const read = () => {
    try {
      const v = JSON.parse(readFileSync(file, "utf8")).token
      return typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? v : null
    } catch { return null }
  }
  const existing = read()
  if (existing) return existing
  const candidate = randomBytes(32).toString("hex")
  try {
    writeFileSync(file, JSON.stringify({ token: candidate }), { mode: 0o600, flag: "wx" })
    return candidate
  } catch (error) {
    if (error.code !== "EEXIST") return candidate
    const raced = read()
    if (raced) return raced
    try { writeFileSync(file, JSON.stringify({ token: candidate }), { mode: 0o600 }) } catch { /* keep in-memory */ }
    return candidate
  }
}

const plain = v => v !== null && typeof v === "object" && !Array.isArray(v)
const text = v => typeof v === "string" ? v.trim() : ""
const num = v => {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v)
  return null
}
const bool = v => typeof v === "boolean" ? v : null
const jsonEscape = v => JSON.stringify(v).replace(/</g, "\\u003c")

// Defense in depth: upstream text may still carry secrets; redact before the page sees it.
function safeText(value, max = 300) {
  if (typeof value !== "string") return ""
  let s = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim()
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[邮箱已隐藏]")
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, "[令牌已隐藏]")
  s = s.replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "[密钥已隐藏]")
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "[凭据已隐藏]")
  s = s.replace(/\b[a-f0-9]{32,}\b/gi, "[已隐藏]")
  return s.length > max ? s.slice(0, max) + "…" : s
}

// Opaque slot id: the page never sees the storage key (omniai#slot) itself.
const slotID = key => createHash("sha256").update(String(key)).digest("hex").slice(0, 16)

// ---- public whitelists: only these fields ever cross to the page ----
const SUMMARY_NUMS = ["amount", "baseAmount", "tomorrowAmount", "streak", "monthCount", "monthTotal"]
function publicSummary(summary, out) {
  const s = plain(summary) ? summary : {}
  for (const k of ["enabled", "checkedIn", "canCheckin"]) { const b = bool(s[k]); if (b !== null) out[k] = b }
  for (const k of SUMMARY_NUMS) { const n = num(s[k]); if (n !== null) out[k] = n }
  const month = text(s.month); if (/^\d{4}-\d{2}$/.test(month)) out.month = month
  const periodKey = text(s.periodKey); if (/^\d{4}-\d{2}-\d{2}$/.test(periodKey)) out.periodKey = periodKey
  const nextResetAt = text(s.nextResetAt); if (nextResetAt) out.nextResetAt = nextResetAt
  if (Array.isArray(s.history)) {
    out.history = s.history.slice(0, 62).map(x => {
      const date = text(x?.date), amount = num(x?.amount)
      return /^\d{4}-\d{2}-\d{2}$/.test(date) ? { date, ...(amount === null ? {} : { amount }) } : null
    }).filter(Boolean)
  }
}
// checkin_status tool result: {ok, status:{outcome, streak, until, summary, message}}.
function publicStatus(result) {
  const r = plain(result?.status) ? result.status : {}
  const out = { ok: result?.ok !== false && result?.success !== false }
  const outcome = text(r.outcome); if (outcome) out.outcome = outcome
  const until = text(r.until); if (until) out.until = until
  publicSummary(r.summary, out)
  const msg = safeText(r.message); if (msg) out.message = msg
  return out
}
// checkin/redeem tool result: {ok, ambiguous?, do_not_retry?, result:{...}, balance?, concurrency?}.
function publicWrite(result) {
  const out = { success: result?.ok !== false && result?.success !== false }
  for (const k of ["ambiguous", "do_not_retry", "needConfirm", "submitted", "degraded"]) {
    const b = bool(result?.[k]); if (b !== null) out[k] = b
  }
  // 失败原因常在 result.result.message（如 not_due/region 封锁），顶层无 message 时回退读它，
  // 否则面板只显示通用「未完成」，用户感知「点了没反应」（陷阱 #563 补记）。
  const msg = safeText(result?.message) || safeText(result?.result?.message); if (msg) out.message = msg
  const r = plain(result?.result) ? result.result : null
  if (r) {
    const outcome = text(r.outcome); if (outcome) out.outcome = outcome
    const streak = num(r.streak); if (streak !== null) out.streak = streak
    const amount = num(r.amount); if (amount !== null) out.amount = amount
    if (plain(r.summary)) publicSummary(r.summary, out)
  }
  for (const k of ["balance", "concurrency"]) { const n = num(result?.[k]); if (n !== null) out[k] = n }
  if (plain(result?.result)) {
    const row = result.result
    for (const k of ["type", "status"]) { const v = text(row[k]); if (v) out[k] = v }
    for (const k of ["amount", "value"]) { const n = num(row[k]); if (n !== null) out[k] = n }
  }
  if (Array.isArray(result?.errors)) out.errorCount = result.errors.length
  return out
}
const HISTORY_TYPES = new Set(["balance", "admin_balance", "concurrency", "admin_concurrency", "subscription", "daily", "bonus", "redeem"])
function publicHistory(result) {
  const out = { ok: result?.ok !== false && result?.success !== false }
  const page = num(result?.page); if (page !== null) out.page = page
  const size = num(result?.page_size); if (size !== null) out.page_size = size
  const total = num(result?.total); if (total !== null) out.total = total
  const rows = Array.isArray(result?.history) ? result.history : []
  out.history = rows.slice(0, 100).map(row => {
    const item = {}
    const type = text(row?.type); if (HISTORY_TYPES.has(type)) item.type = type
    for (const k of ["amount", "value"]) { const n = num(row?.[k]); if (n !== null) item[k] = n }
    const status = text(row?.status); if (/^[a-z_]{1,24}$/i.test(status)) item.status = status
    const at = text(row?.created_at) || text(row?.redeemed_at) || text(row?.used_at)
    if (at) item.time = at
    return Object.keys(item).length ? item : null
  }).filter(Boolean)
  const msg = safeText(result?.message); if (msg) out.message = msg
  return out
}

// Same-package tool errors: SiteError carries {status, code}; anything else is 502.
function toolError(error) {
  if (error?.name === "AbortError" || error?.code === "cancelled") return { status: 499, body: { message: "请求已取消" } }
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 502
  const body = { message: safeText(error?.message) || "操作失败，请稍后重试" }
  const code = text(error?.code); if (/^[a-z0-9_]{1,48}$/i.test(code)) body.code = code
  return { status, body }
}

async function bodyOf(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY) throw Object.assign(new Error("请求体过大"), { status: 413 })
    chunks.push(chunk)
  }
  let parsed
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) } catch { throw Object.assign(new Error("请求体必须是 JSON 对象"), { status: 400 }) }
  if (!plain(parsed)) throw Object.assign(new Error("请求体必须是 JSON 对象"), { status: 400 })
  return parsed
}

const PAGE_HEAD = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OmniAI 签到与兑换</title><style>${UI_STYLE}</style></head>`
function page(token) {
  return `${PAGE_HEAD}<body>
<div id="collapsed" hidden><span class="c-title">OmniAI 签到与兑换</span><span class="c-note">已收起</span><button id="expand" type="button">展开</button></div>
<div class="bar" id="top"><select id="account" aria-label="账号"><option value="">加载中…</option></select><button id="refresh" type="button">刷新状态</button><button id="reload" type="button">重新载入</button><button id="collapse" type="button" class="ghost">收起</button></div>
<p id="hint" class="note"></p>
<p id="checkin-head" class="section-head">每日签到</p>
<div id="hero" class="hero" hidden><div class="label">今日已领取</div><div class="amount" id="amount">—</div><div class="sub"><span class="badge" id="badge"></span><span id="reset"></span></div></div>
<div class="grid" id="tiles" hidden>
<div class="tile">本月已签到<b id="month-count">—</b></div>
<div class="tile">当前连续签到<b id="streak">—</b></div>
<div class="tile">本月已领取<b id="month-total">—</b></div>
</div>
<div class="bar"><button id="checkin" type="button" disabled>立即签到</button><button id="lookup2" type="button" disabled>签到记录</button></div>
<p id="notice" class="note"></p>
<div id="cal" class="cal" hidden></div>
<ul class="rules" id="rules" hidden>
<li>首次签到领取基础额度 <b id="base">—</b></li>
<li>连续签到，每天比前一天实际领取金额多 $10</li>
<li>漏签后，下次从基础额度重新开始</li>
<li>每月 1 日重置，从基础额度开始</li>
</ul>
<p id="redeem-head" class="section-head">兑换码</p>
<input id="code" class="code-field" type="password" aria-label="兑换码" autocomplete="off" spellcheck="false" maxlength="${MAX_CODE}" placeholder="请输入兑换码（不是 sk- API key）">
<p class="note">兑换码区分大小写</p>
<div class="bar"><button id="redeem" type="button" disabled>确认兑换</button><button id="history-btn" type="button" disabled>兑换历史</button></div>
<ul class="rules" id="redeem-rules">
<li>每个兑换码只能使用一次</li>
<li>兑换码可以增加余额、并发数或试用权限</li>
<li>如有兑换问题，请联系客服</li>
<li>余额和并发数即时更新</li>
</ul>
<p id="status" role="status" aria-live="polite"></p>
<div id="history" role="status" aria-live="polite"></div>
<p class="note footnote">签到与兑换复用插件登录态 · 兑换成功后会通知宿主刷新额度卡片 · 结果待核实时请先查兑换历史，不要重复提交</p>
<script>
var TOKEN=${jsonEscape(token)};
var $=function(id){return document.getElementById(id)};
var busy=false,ready=false,current=null,gen=0,netRetry=false;
var uncertain=new Set();
var VIEW=(function(){var m=/[?&]view=(checkin|redeem)(?:&|$)/.exec(location.search||'');return m?m[1]:''})();
// A code pasted in the provider card arrives as ?code=…; fill the field, then drop
// it from the address bar so it does not linger in history. Never auto-submits.
var PRESET=(function(){var m=/[?&]code=([^&]*)/.exec(location.search||'');if(!m)return '';try{return decodeURIComponent(m[1]).trim()}catch(e){return ''}})();
if(PRESET){
$('code').value=PRESET;
try{history.replaceState(null,'',location.pathname+(VIEW?'?view='+VIEW:''))}catch(e){}
}
var viewFocused=false;
function applyView(){
if(!VIEW||viewFocused)return;
var head=$(VIEW==='redeem'?'redeem-head':'checkin-head');
if(head&&head.classList&&typeof head.classList.add==='function')head.classList.add('active');
var target=VIEW==='redeem'?$('code'):$('checkin');
if(target&&!target.disabled&&typeof target.focus==='function'){viewFocused=true;target.focus()}
}
/* 高度上报：数据没到之前不上报（否则卡片先缩到 200 再涨回 620，看着就是抖一下），
   合并到同一帧、高度没变就不发，避免「撑高 → 宿主改 iframe 高 → 再观测」的来回抖动。 */
var lastSize=0,sizeQueued=false;
var postSize=function(h){if(h===lastSize)return;lastSize=h;parent.postMessage({magpie:1,method:'size',params:{height:h}},'*')};
var resize=function(){
if(!ready&&!document.body.classList.contains('collapsed'))return;
if(sizeQueued)return;
sizeQueued=true;
requestAnimationFrame(function(){sizeQueued=false;postSize(Math.min(620,Math.max(200,Math.ceil(document.body.getBoundingClientRect().height))))});
};
new ResizeObserver(resize).observe(document.body);
var money=function(v){return typeof v==='number'&&Number.isFinite(v)?'$'+(Math.round(v*100)/100).toFixed(2).replace(/\\.00$/,''):'—'};
var errorMessage=function(e){return e.status===403&&!e.code?'页面已更新，请点击「重新载入」后重新选择账号。':(e.message||'请求失败')};
function controls(){
var a=$('account').value,s=current;
var canCheck=!!(a&&ready&&!busy&&s&&s.checkedIn!==true&&s.canCheckin!==false&&s.enabled!==false);
$('checkin').disabled=!canCheck;
$('refresh').disabled=busy||!ready||!a;
$('reload').disabled=busy;
$('lookup2').disabled=busy||!ready||!a;
$('redeem').disabled=busy||!ready||!a||!$('code').value.trim()||uncertain.has(a);
$('history-btn').disabled=busy||!ready||!a;
$('account').disabled=busy;
$('code').disabled=busy||!ready;
applyView();
}
var RETRY_PATHS=['api/accounts','api/status','api/history'];
async function api(path,body){
var init={method:body?'POST':'GET',headers:{'x-omniai-ui-token':TOKEN},credentials:'omit'};
if(body){init.headers['content-type']='application/json';init.body=JSON.stringify(body)}
var url=new URL(path,location.href);
var retryable=RETRY_PATHS.indexOf(path)>=0;
// 服务端不响应（持有 socket 却永不回包）时页面必须有出口：本地上限比服务端 deadline 略长，
// 命中就明确报「读取超时」，而不是让「正在读取签到状态…」一直挂着。
var ctl=new AbortController();init.signal=ctl.signal;
var timedOut=false;
var timer=setTimeout(function(){timedOut=true;ctl.abort()},15000);
var r;
try{
for(var attempt=0;;attempt++){
try{r=await fetch(url,init)}
catch(e){
if(timedOut)throw Object.assign(new Error('读取超时：面板服务没有响应，请点「重新载入」后重试。'),{timeout:true,network:true});
if(!retryable||attempt>=2)throw Object.assign(new Error('网络中断：宿主可能刚重载，请点「重新载入」。'),{network:true,cause:e});
await new Promise(function(res){setTimeout(res,250*(attempt+1))});continue;
}
if(retryable&&attempt<2&&(r.status===502||r.status===503||r.status===504)){await new Promise(function(res){setTimeout(res,250*(attempt+1))});continue}
break;
}
}finally{clearTimeout(timer)}
var out;try{out=await r.json()}catch(e){if(r.ok)throw e}
if(!r.ok)throw Object.assign(new Error(out&&out.message||'请求失败'),{status:r.status,code:out&&out.code});
return out;
}
function renderCalendar(s){
var box=$('cal');box.replaceChildren();
var m=/^(\\d{4})-(\\d{2})$/.exec(s.month||'');
if(!m)return;
var year=Number(m[1]),mon=Number(m[2]);
var days=new Date(Date.UTC(year,mon,0)).getUTCDate();
var offset=(new Date(Date.UTC(year,mon-1,1)).getUTCDay()+6)%7;
var paid=new Map();
var hs=Array.isArray(s.history)?s.history:[];
for(var i=0;i<hs.length;i++){if(hs[i]&&hs[i].date)paid.set(hs[i].date,hs[i].amount)}
var dows=['一','二','三','四','五','六','日'];
for(var d=0;d<dows.length;d++){var h=document.createElement('div');h.className='dow';h.textContent=dows[d];box.append(h)}
for(var b=0;b<offset;b++){var blank=document.createElement('div');blank.className='cell blank';box.append(blank)}
for(var day=1;day<=days;day++){
var key=year+'-'+String(mon).padStart(2,'0')+'-'+String(day).padStart(2,'0');
var cell=document.createElement('div');cell.className='cell';
var n=document.createElement('span');n.className='num';n.textContent=String(day);cell.append(n);
if(paid.has(key)){cell.classList.add('on');var a=document.createElement('span');a.className='amt';a.textContent='✓'+money(paid.get(key));cell.append(a)}
if(key===s.periodKey)cell.classList.add('today');
box.append(cell);
}
box.hidden=false;
}
function renderStatus(s){
current=s;
$('hero').hidden=false;$('tiles').hidden=false;$('rules').hidden=false;
$('amount').textContent=money(s.amount);
$('badge').textContent=s.streak?'已连续签到 '+s.streak+' 天':'今日可签到';
$('reset').textContent=s.nextResetAt?'下次重置 '+String(s.nextResetAt).replace('T',' ').slice(0,16):'';
$('month-count').textContent=typeof s.monthCount==='number'?s.monthCount+' 天':'—';
$('streak').textContent=typeof s.streak==='number'?s.streak+' 天':'—';
$('month-total').textContent=money(s.monthTotal);
$('base').textContent=money(s.baseAmount);
$('checkin').textContent=s.checkedIn===true?'今日已领取，明天再来':'立即签到';
$('notice').textContent=s.checkedIn===true
?'明天继续签到可领 '+money(s.tomorrowAmount)+(s.message?' · '+s.message:'')
:(typeof s.amount==='number'?'今天签到可领 '+money(s.amount)+'，别错过':'');
renderCalendar(s);
controls();resize();
}
async function loadStatus(opts){
var a=$('account').value;if(!a)return;
var g=++gen;
var body={account:a};if(opts&&opts.refresh)body.refresh=true;
if(!current)$('status').textContent='正在读取签到状态…';
try{
var r=await api('api/status',body);
if(g!==gen)return;
if(r.ok===false){current=null;$('hero').hidden=true;$('tiles').hidden=true;$('cal').hidden=true;$('rules').hidden=true;$('status').textContent=r.message||'签到状态读取失败';controls();resize();return}
$('status').textContent='';
renderStatus(r);
}catch(e){
if(g!==gen)return;
current=null;$('hero').hidden=true;$('tiles').hidden=true;$('cal').hidden=true;$('rules').hidden=true;
$('status').textContent=errorMessage(e);
}
controls();resize();
}
async function load(){
try{
var r=await api('api/accounts');
var sel=$('account');sel.replaceChildren();
var list=Array.isArray(r.accounts)?r.accounts:[];
if(list.length>1){var first=document.createElement('option');first.value='';first.textContent='请选择账号';sel.append(first)}
for(var i=0;i<list.length;i++){var o=document.createElement('option');o.value=list[i].id;o.textContent=list[i].label;sel.append(o)}
$('top').hidden=false;
ready=true;netRetry=false;$('status').textContent='';
$('hint').textContent=list.length?'':'请先在 magpie 的 OmniAI 登录方式中填入站点 API key。';
if(list.length===1){sel.value=list[0].id;await loadStatus()}
}catch(e){$('status').textContent=errorMessage(e);if(e.network&&!ready&&!netRetry){netRetry=true;setTimeout(function(){if(!ready)load()},2500)}}
controls();resize();
}
async function write(path,body,okText){
if(busy)return;
var a=$('account').value;busy=true;controls();$('status').textContent='正在处理，请勿重复提交…';
try{
var r=await api(path,{account:a,...body});
if(r.success){
var extra='';
if(typeof r.amount==='number')extra+='\\n今日已领取 '+money(r.amount);
if(typeof r.streak==='number')extra+='\\n已连续签到 '+r.streak+' 天';
if(typeof r.balance==='number')extra+='\\n兑换后余额 '+money(r.balance);
if(typeof r.concurrency==='number')extra+='\\n并发 '+r.concurrency;
$('status').textContent=(r.message||okText)+extra+(r.degraded?'\\n部分刷新信息暂未读取，请稍后刷新状态。':'');
if(path==='api/redeem')$('code').value='';
await loadStatus({refresh:true});
}else{
if(r.ambiguous||r.do_not_retry){uncertain.add(a);if(path==='api/redeem')$('code').value=''}
if(r.needConfirm){$('status').textContent='请核对兑换码与目标账号后，再点一次「确认兑换」。'}
else{$('status').textContent=(r.message||'未完成')+(r.ambiguous?'\\n结果待核实：请先点「兑换历史」，不要重复提交。':'')}
}
}catch(e){
if(e.status>=400&&e.status<500&&e.status!==499){$('status').textContent=errorMessage(e)+'\\n本次未提交，请处理提示后手动操作。'}
else if(e.status===499){$('status').textContent='请求已取消。'}
else{uncertain.add(a);if(path==='api/redeem')$('code').value='';$('status').textContent=(e.network?'网络中断：连接失败。':errorMessage(e))+'\\n提交结果待核实，请先查兑换历史。'}
}finally{busy=false;controls();resize()}
}
async function lookupHistory(){
if(busy||!$('account').value)return;
busy=true;controls();
try{
var r=await api('api/history',{account:$('account').value});
var items=Array.isArray(r.history)?r.history:[];
var label=function(t){return t==='balance'?'余额':t==='admin_balance'?'管理员调整':t==='concurrency'?'并发':t==='admin_concurrency'?'管理员并发':t==='subscription'?'订阅':t==='daily'?'签到':t==='bonus'?'奖励':t==='redeem'?'兑换':'其他'};
$('history').textContent=items.length?items.map(function(x){
var v=typeof x.amount==='number'?x.amount:(typeof x.value==='number'?x.value:null);
return [label(x.type),v===null?'':(v>=0?'+':'')+v,x.status,x.time].filter(function(z){return z!==null&&z!==undefined&&z!==''}).join(' · ');
}).join('\\n'):'暂无兑换记录';
if(r.ok!==false&&items.length>0)uncertain.delete($('account').value);
}catch(e){$('history').textContent=errorMessage(e)}
finally{busy=false;controls();resize()}
}
$('checkin').onclick=function(){if(!$('checkin').disabled)write('api/checkin',{},'签到完成')};
$('redeem').onclick=function(){if(!$('redeem').disabled)write('api/redeem',{code:$('code').value,confirm:true},'兑换成功')};
$('refresh').onclick=async function(){if(busy||$('refresh').disabled)return;busy=true;controls();try{await loadStatus({refresh:true})}finally{busy=false;controls();resize()}};
$('lookup2').onclick=lookupHistory;
$('history-btn').onclick=lookupHistory;
$('account').onchange=function(){if(!busy){current=null;$('history').textContent='';$('status').textContent='';loadStatus()}};
$('code').oninput=controls;
$('reload').onclick=function(){if(!busy)location.reload()};
/* 收起 = 就地折叠成一行（不跳转）。宿主给面板壳的 wails.localhost 地址是一次性的，
   用浏览器历史回退会落到「拒绝连接」，所以折叠与展开都在本页内完成：
   折叠时把整页收成 34px 一条，并把宿主卡片高度报回一行。 */
var setCollapsed=function(v){
document.body.classList.toggle('collapsed',v);
$('collapsed').hidden=!v;
if(v){postSize(34)}else{lastSize=0;resize()}
};
$('collapse').onclick=function(){setCollapsed(true)};
$('expand').onclick=function(){setCollapsed(false)};
load();
if(PRESET)setTimeout(function(){if($('code').value)$('code').focus()},60);
if(VIEW){var hh=$(VIEW==='redeem'?'redeem-head':'checkin-head');if(hh&&typeof hh.scrollIntoView==='function')hh.scrollIntoView({block:'start'})}
</script></body></html>`
}

// tools: the same-package tool table (createTools() result). listAccounts reads
// the host auth store; this service never touches credentials itself.
export async function startCheckinPanel({ port = 3500, tools, listAccounts, storeDir, version = VERSION, gatewayPort = 3425, followerIntervalMs = 1000 } = {}) {
  for (const name of ["omniai_checkin_status", "omniai_checkin", "omniai_redeem", "omniai_redeem_history"]) {
    if (typeof tools?.[name]?.execute !== "function") throw new Error("OmniAI 面板缺少工具 " + name)
  }
  if (typeof listAccounts !== "function") throw new Error("OmniAI 面板缺少账号读取函数")
  const requestedPort = port === 0 ? 0 : uiPortOf(port)
  const directory = resolve(String(storeDir || "."))
  const storeIdentity = createHash("sha256").update(directory.toLowerCase()).digest("hex")
  const token = persistentToken(directory)
  const pending = new Set()
  const active = new Set()
  const waitingBody = new Set()
  const sockets = new Set()
  // 读状态每次要打 2 轮上游（站点 RTT 实测 ~1s），页面一开一刷就是 4 次往返。
  // 20 秒内复用同一账号结果；「刷新状态」带 refresh:true 强制回源；签到/兑换成功后立即失效。
  const STATUS_TTL = 20_000
  // 现场（2026-12-13 23:00）：两条到 3500 的连接停在 CLOSE_WAIT，页面永久停在
  // 「正在读取签到状态…」。原因是 await 的共享任务永不 abort 也没有 deadline：
  // 上游/账号锁慢一次，页面就再没有出口。页面等数据的上限与任务自身兜底分开设，
  // 超时给 504（可诊断、可点「重新读取」），任务到点也 abort，不留下死任务。
  const STATUS_DEADLINE_MS = 10_000
  const STATUS_JOB_MS = 40_000
  const TIMED_OUT = Symbol("timed-out")
  const bounded = async (promise, ms) => {
    let timer
    try {
      return await Promise.race([
        Promise.resolve(promise),
        new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms) }),
      ])
    } finally { clearTimeout(timer) }
  }
  const statusCache = new Map()
  const statusInflight = new Map()
  const load = async () => {
    let rows
    try { rows = await listAccounts() } catch (error) { throw Object.assign(new Error("账号文件读取失败，请检查登录状态"), { status: 503 }) }
    if (!Array.isArray(rows)) throw Object.assign(new Error("账号文件损坏，请检查登录状态"), { status: 503 })
    return rows.filter(r => r && typeof r.id === "string" && r.id).map(r => ({ id: r.id, label: safeText(r.label, 60) || "OmniAI 账号 " + slotID(r.id).slice(0, 6) }))
  }
  const notifyRefresh = () => {
    try {
      let lanKey
      try { lanKey = JSON.parse(readFileSync(join(directory, "settings.json"), "utf8")).lanKey } catch { return "skipped" }
      if (typeof lanKey !== "string" || !lanKey.trim()) return "skipped"
      void fetch("http://127.0.0.1:" + uiPortOf(gatewayPort, 3425) + "/v1/magpie/quotas/refresh?provider=omniai", {
        method: "POST", headers: { authorization: "Bearer " + lanKey }, signal: AbortSignal.timeout(6000),
      }).then(r => r.body?.cancel()).catch(() => {})
      return "notified"
    } catch { return "skipped" }
  }
  const baseHeaders = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" }
  const handle = async (req, res) => {
    const actualPort = server.address()?.port
    const allowedHosts = new Set(["127.0.0.1:" + actualPort, "localhost:" + actualPort])
    const reply = (status, value, extra = {}) => {
      if (!res.destroyed) { res.writeHead(status, { ...baseHeaders, "content-type": "application/json; charset=utf-8", ...extra }); res.end(JSON.stringify(value)) }
    }
    if (!allowedHosts.has(req.headers.host)) return reply(403, { message: "Host 不匹配" })
    // Origin-form only: protocol-relative/absolute-form targets are rejected before URL parsing.
    if (typeof req.url !== "string" || !req.url.startsWith("/") || req.url.startsWith("//")) return reply(400, { message: "请求路径不合法" })
    let path
    try { path = new URL(req.url, "http://127.0.0.1:" + actualPort).pathname }
    catch { return reply(400, { message: "请求路径不合法" }) }
    if (path === "/health" && req.method === "GET") return reply(200, { service: MARKER, version, storeIdentity })
    if (path === "/" && req.method === "GET") {
      res.writeHead(200, { ...baseHeaders, "content-type": "text/html; charset=utf-8", "content-security-policy": CSP })
      return res.end(page(token))
    }
    if (!path.startsWith("/api/")) return reply(404, { message: "入口不存在" })
    // Opaque-origin requests carry the string "null", not a JS null.
    // Same-origin GET carries no Origin header at all; the Host + token gates
    // below still bind the request to this panel, so a missing Origin is allowed.
    const origin = req.headers.origin
    if (origin !== undefined && origin !== "null" && origin !== "http://127.0.0.1:" + actualPort && origin !== "http://localhost:" + actualPort) return reply(403, { message: "页面来源不匹配" })
    const cors = origin === undefined ? { vary: "Origin" } : { "access-control-allow-origin": origin, vary: "Origin" }
    // The custom token header triggers a preflight; it must answer before the token gate.
    if (req.method === "OPTIONS") return reply(204, null, { ...cors, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type, x-omniai-ui-token" })
    const given = req.headers["x-omniai-ui-token"]
    if (typeof given !== "string" || !/^[0-9a-f]{64}$/.test(given) || !timingSafeEqual(Buffer.from(given), Buffer.from(token))) return reply(403, { message: "页面已过期，请重新打开 OmniAI 面板" }, cors)
    try {
      if (path === "/api/accounts" && req.method === "GET") {
        const accounts = (await load()).map(r => ({ id: slotID(r.id), label: r.label }))
        return reply(200, { accounts }, cors)
      }
      const POSTS = ["/api/status", "/api/checkin", "/api/redeem", "/api/history"]
      if (req.method !== "POST" || !POSTS.includes(path)) return reply(404, { message: "入口不存在" }, cors)
      if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) return reply(415, { message: "请求必须使用 application/json" }, cors)
      waitingBody.add(req)
      let args
      try { args = await bodyOf(req) } finally { waitingBody.delete(req) }
      const opaqueID = typeof args.account === "string" ? args.account : ""
      const record = (await load()).find(x => slotID(x.id) === opaqueID)
      if (!opaqueID || !record) return reply(400, { message: "请明确选择当前存在的 OmniAI 账号" }, cors)
      const account = record.id
      const ctrl = new AbortController()
      active.add(ctrl)
      res.once("close", () => { if (!res.writableEnded) ctrl.abort() })
      const ctx = { directory, abort: ctrl.signal }
      try {
        if (path === "/api/status") {
          const fresh = args.refresh === true
          const hit = fresh ? null : statusCache.get(account)
          if (hit && Date.now() - hit.at < STATUS_TTL) return reply(200, hit.body, { ...cors, "cache-control": "no-store" })
          let job = fresh ? null : statusInflight.get(account)
          if (!job) {
            // 共享任务不绑请求的 abort：任一页面断开不应连累另一个在等同一条数据的请求。
            // 但必须自带兜底超时，否则一个死任务会永久占着 inflight、把所有后续页面卡死。
            const jobCtx = { directory, abort: AbortSignal.timeout(STATUS_JOB_MS) }
            job = (async () => tools.omniai_checkin_status.execute({ account }, jobCtx))().finally(() => { if (statusInflight.get(account) === job) statusInflight.delete(account) })
            if (!fresh) statusInflight.set(account, job)
          }
          let result
          try {
            result = await bounded(job, STATUS_DEADLINE_MS)
          } catch (e) { const m = toolError(e); return reply(m.status, m.body, cors) }
          if (result === TIMED_OUT) {
            // 撤掉挂起的任务条目：下一次请求要能重新取数，而不是继续排队等一个死任务。
            if (statusInflight.get(account) === job) statusInflight.delete(account)
            return reply(504, { message: "签到状态读取超时（上游或账号锁无响应），请点「重新读取」或稍后再试", timeout: true }, { ...cors, "cache-control": "no-store" })
          }
          const body = publicStatus(result)
          statusCache.set(account, { at: Date.now(), body })
          return reply(200, body, { ...cors, "cache-control": "no-store" })
        }
        if (path === "/api/history") {
          const pageN = args.page === undefined ? 1 : args.page
          const size = args.page_size === undefined ? 20 : args.page_size
          if (!Number.isInteger(pageN) || pageN < 1 || pageN > 100000 || !Number.isInteger(size) || size < 1 || size > 50) return reply(400, { message: "分页参数不合法" }, cors)
          let result
          try {
            result = await bounded(tools.omniai_redeem_history.execute({ account, page: pageN, page_size: size }, ctx), STATUS_DEADLINE_MS)
          } catch (e) { const m = toolError(e); return reply(m.status, m.body, cors) }
          if (result === TIMED_OUT) return reply(504, { message: "兑换历史读取超时，请稍后重试", timeout: true }, { ...cors, "cache-control": "no-store" })
          return reply(200, publicHistory(result), cors)
        }
        if (path === "/api/redeem") {
          if (args.confirm !== true) return reply(200, { success: false, needConfirm: true, submitted: false, message: "请核对兑换码与目标账号后，点击「确认兑换」。" }, cors)
          if (typeof args.code !== "string" || !args.code.trim() || args.code.trim().length > MAX_CODE) return reply(400, { message: "兑换码必须是 1–" + MAX_CODE + " 字符的字符串", submitted: false }, cors)
        }
        // One in-flight write per account: the gate sits before any claim/upstream work.
        if (pending.has(account)) return reply(409, { message: "该账号正在处理，请等待当前结果" }, cors)
        pending.add(account)
        try {
          let result
          try {
            if (path === "/api/checkin") result = await tools.omniai_checkin.execute({ account }, ctx)
            else result = await tools.omniai_redeem.execute({ account, code: args.code.trim(), confirm: true }, ctx)
          } catch (e) { const m = toolError(e); return reply(m.status, m.body, cors) }
          const out = publicWrite(result)
          if (out.success) { statusCache.delete(account); out.host_refresh = notifyRefresh() }
          return reply(200, out, cors)
        } finally { pending.delete(account) }
      } finally { active.delete(ctrl) }
    } catch (error) {
      reply(error.status || 500, { message: error.status ? safeText(error.message) : "签到页面服务异常，请重新打开页面" }, cors)
    }
  }
  // Async handler rejections must never become unhandledRejection (host process exit).
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      try {
        if (!res.destroyed && !res.headersSent) { res.writeHead(500, { ...baseHeaders, "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ message: "签到页面服务异常，请重新打开页面" })) }
        else if (!res.destroyed) res.end()
      } catch { /* socket already gone */ }
    })
  })
  server.on("connection", s => { sockets.add(s); s.once("close", () => sockets.delete(s)) })
  server.requestTimeout = 50_000
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 1000
  let closed = false, owned = false, watcher, inflight, closing
  const interval = Number.isFinite(followerIntervalMs) && followerIntervalMs > 0 ? Math.min(2_147_483_647, Math.max(1, followerIntervalMs)) : 1000
  const matches = r => r?.service === MARKER && r?.version === version && r?.storeIdentity === storeIdentity
  const probe = () => fetch("http://127.0.0.1:" + requestedPort + "/health", { signal: AbortSignal.timeout(2000) }).then(x => x.json()).catch(() => null)
  const listen = () => new Promise((resolvePromise, reject) => {
    const cleanup = () => { server.off("error", failed); server.off("listening", listening) }
    const failed = error => { cleanup(); reject(error) }
    const listening = () => {
      cleanup()
      // Only a successful bind grants ownership; a matching health response never does.
      owned = true
      server.unref()
      resolvePromise()
    }
    server.once("error", failed)
    try { server.listen(requestedPort, "127.0.0.1", listening) } catch (error) { failed(error) }
  })
  const close = () => {
    if (closing) return closing
    closed = true
    clearTimeout(watcher)
    closing = (async () => {
      // A pending listen can succeed after close starts: drain it first.
      await inflight
      for (const ctrl of active) ctrl.abort()
      active.clear()
      // Requests stuck mid-body never reached the abort set: drop them now.
      for (const req of waitingBody) req.destroy()
      waitingBody.clear()
      if (owned) await new Promise(resolvePromise => {
        const grace = setTimeout(() => { for (const s of sockets) s.destroy() }, 200)
        grace.unref()
        server.once("close", () => clearTimeout(grace))
        server.close(resolvePromise)
        server.closeIdleConnections?.()
      })
      owned = false
    })()
    return closing
  }
  const watch = () => {
    if (closed || owned) return
    watcher = setTimeout(() => {
      if (closed || owned) return
      inflight = (async () => {
        try { await listen() }
        catch (error) {
          if (error.code !== "EADDRINUSE" || closed) return
          const current = await probe()
          // Unreadable/disappearing peer is inconclusive: retry bind, never infer ownership.
          if (!closed && (current === null || matches(current))) watch()
        }
      })()
    }, interval)
    watcher.unref()
  }
  let reused = false
  try { await listen() }
  catch (error) {
    if (error.code !== "EADDRINUSE") throw error
    if (!matches(await probe())) throw new Error("OmniAI 面板端口 " + requestedPort + " 已被其他服务或版本占用，请配置 uiPort")
    reused = true
    watch()
  }
  const actualPort = reused ? requestedPort : server.address().port
  return { url: "http://localhost:" + actualPort + "/", port: actualPort, reused, get owned() { return owned }, close }
}
