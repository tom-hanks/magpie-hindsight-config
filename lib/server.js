import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const ENV_PATH = path.join(os.homedir(), '.hindsight/profiles/hermes.env')
const PROFILES_DIR = path.dirname(ENV_PATH)
const API_BASE = 'http://127.0.0.1:9177'
const HEALTH = `${API_BASE}/health`
const BANK = `${API_BASE}/v1/default/banks/hermes`
const UI_URL = 'http://127.0.0.1:19188'   // Hindsight Control Plane（launchd com.hindsight.ui.hermes 托管）
const MAGPIE = 'http://127.0.0.1:3425/v1'
const CFG_KEY = 'HINDSIGHT_API_LLM_LITELLMROUTER_CONFIG'
const RE_LINE = new RegExp('^' + CFG_KEY + '=(.+)$', 'm')
const PROVIDERS_JSON = path.join(os.homedir(), '.config/magpie/providers.json')

let started = false
let liveServer = null
let hostOptions = {}

// ---------- magpie 供应商显示名 ----------

/** /v1/models 只给 `imported-2/spark-x2.6` 这种 id，中文名只在 providers.json 里 */
function providerNames() {
  try {
    const d = JSON.parse(fs.readFileSync(PROVIDERS_JSON, 'utf8'))
    const m = {}
    for (const p of d.providers || []) {
      if (p.id) m[p.id] = p.name || p.id
    }
    return m
  } catch {
    return {}
  }
}

// ---------- magpie 路由组 ----------

/**
 * `openai/group/hindsight` 这种模型 id 指向 magpie 的一个路由组。
 * 组定义在 providers.json 的 groups 里，members 是 `provider/model` 全称。
 * 返回 null 表示这个 id 不是组（普通模型），页面就不展开。
 */
function groupInfo(model) {
  const hit = String(model || '').match(/group\/([^/\s]+)/)
  if (!hit) return null
  try {
    const d = JSON.parse(fs.readFileSync(PROVIDERS_JSON, 'utf8'))
    const g = (d.groups || []).find(x => x.id === hit[1])
    if (!g) return null
    const names = providerNames()
    return {
      id: g.id,
      name: g.name || g.id,
      routing: g.routing || '',
      affinity: g.affinity || '',
      members: (g.members || []).map((full, i) => {
        const cut = full.indexOf('/')
        const pid = cut < 0 ? full : full.slice(0, cut)
        const mid = cut < 0 ? '' : full.slice(cut + 1)
        return { order: i + 1, provider: pid, providerName: names[pid] || pid, model: mid, full }
      }),
    }
  } catch {
    return null
  }
}

// ---------- 读配置 ----------

function maskKey(k) {
  if (!k) return ''
  if (k.length <= 8) return '*'.repeat(k.length)
  return k.slice(0, 4) + '…' + k.slice(-2) + ` (${k.length})`
}

function summarize(cfg) {
  if (!cfg || !Array.isArray(cfg.model_list)) return []
  return cfg.model_list.map(x => {
    const lp = x.litellm_params || {}
    return {
      name: x.model_name,
      model: lp.model || '',
      api_base: lp.api_base || '',
      api_key_masked: maskKey(lp.api_key),
      timeout: lp.timeout ?? null,
      reasoning_effort: (lp.extra_body || {}).reasoning_effort ?? null,
      group: groupInfo(lp.model),
    }
  })
}

function readEnvFile() {
  const src = fs.readFileSync(ENV_PATH, 'utf8')
  const m = src.match(RE_LINE)
  if (!m) return { exists: true, cfg: null, raw: null, mtime: fs.statSync(ENV_PATH).mtime }
  let cfg = null
  let parseError = null
  try { cfg = JSON.parse(m[1]) } catch (e) { parseError = String(e.message) }
  return {
    exists: true, cfg, parseError, raw: m[1],
    mtime: fs.statSync(ENV_PATH).mtime,
    extra: {
      fallbacks: cfg?.fallbacks ?? null,
      cooldown_time: cfg?.cooldown_time ?? null,
      allowed_fails: cfg?.allowed_fails ?? null,
      num_retries: cfg?.num_retries ?? null,
    },
  }
}

// ---------- 进程 / 健康 ----------

function daemonPid() {
  try {
    const out = execFileSync('lsof', ['-nP', '-iTCP:9177', '-sTCP:LISTEN', '-t'], { encoding: 'utf8' })
    return out.trim().split('\n').filter(Boolean)[0] || null
  } catch { return null }
}

function processStartedAt(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim()
  } catch { return null }
}

/** 从 ps eww 里抠出 Router JSON（我们写入时不带空格，所以 \S+ 安全；手改带空格时退回括号平衡） */
function liveRouterFromProcess(pid) {
  if (!pid) return null
  let out = ''
  try { out = execFileSync('ps', ['eww', '-p', String(pid)], { encoding: 'utf8' }) } catch { return null }
  const i = out.indexOf(CFG_KEY + '=')
  if (i < 0) return null
  let s = out.indexOf('=', i) + 1
  if (out[s] !== '{') return null
  let depth = 0, inStr = false, esc = false, end = -1
  for (let j = s; j < out.length; j++) {
    const c = out[j]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) { end = j + 1; break } }
  }
  if (end < 0) return null
  try { return JSON.parse(out.slice(s, end)) } catch { return null }
}

async function health() {
  try {
    const r = await fetch(HEALTH, { signal: AbortSignal.timeout(2500) })
    return await r.json()
  } catch (e) {
    return { status: 'unreachable', error: String(e.message || e) }
  }
}

/** 记忆库体检数据：事实/关联/文档数、最近写入、待处理与失败 */
async function bankStats() {
  try {
    const r = await fetch(`${API_BASE}/v1/default/banks/hermes/stats`, { signal: AbortSignal.timeout(4000) })
    return await r.json()
  } catch (e) {
    return { error: String(e.message || e) }
  }
}

/** Control Plane 是否活着（launchd 托管，一般一直在） */
async function uiAlive() {
  try {
    const r = await fetch(UI_URL, { signal: AbortSignal.timeout(1500), redirect: 'manual' })
    return r.status > 0 && r.status < 500
  } catch {
    return false
  }
}

/** 配置文件的历史备份（hermes.env.bak-*），按时间倒序 */
function listBackups() {
  try {
    return fs.readdirSync(PROFILES_DIR)
      .filter(f => f.startsWith('hermes.env.'))
      .map(f => {
        const st = fs.statSync(path.join(PROFILES_DIR, f))
        return { name: f, size: st.size, mtime: st.mtime.toISOString() }
      })
      .sort((a, b) => b.mtime.localeCompare(a.mtime))
  } catch {
    return []
  }
}

// ---------- 写配置 ----------

function applyDefaultModel(modelId) {
  const src = fs.readFileSync(ENV_PATH, 'utf8')
  const m = src.match(RE_LINE)
  if (!m) throw new Error(`${CFG_KEY} 不在 ${ENV_PATH} 里`)
  const cfg = JSON.parse(m[1])
  const def = cfg.model_list.find(x => x.model_name === 'default')
  if (!def) throw new Error('model_list 里没有 default 成员')

  const next = modelId.trim()
  if (!/^[a-zA-Z0-9._\/-]+$/.test(next)) throw new Error('模型 id 含非法字符')
  def.litellm_params.model = next.startsWith('openai/') ? next : 'openai/' + next

  // 只保留一份「上一次应用前」的自动备份，固定文件名覆盖。
  // 改模型只是动 hermes.env 里的一行，不需要每次一份 50KB 的时间戳备份 —— 那会在 profiles/ 里堆垃圾。
  const bak = `${ENV_PATH}.bak-last-apply`
  fs.copyFileSync(ENV_PATH, bak)

  const line = CFG_KEY + '=' + JSON.stringify(cfg, null, 0).replace(/\s*([:,{}])\s*/g, '$1')
  const out = src.replace(RE_LINE, () => line)
  if ((out.match(new RegExp('^' + CFG_KEY + '=', 'mg')) || []).length !== 1) {
    throw new Error('写回时 Router 行数异常，已中止（原文件未动）')
  }
  fs.writeFileSync(ENV_PATH, out)

  // 回读校验
  const chk = JSON.parse(fs.readFileSync(ENV_PATH, 'utf8').match(RE_LINE)[1])
  const got = chk.model_list.find(x => x.model_name === 'default').litellm_params.model
  if (got !== def.litellm_params.model) throw new Error('回读校验失败：写入值不符')

  return { backup: bak, applied: got }
}

function restartDaemon() {
  const pid = daemonPid()
  if (!pid) return { killed: null, note: '没有在监听的 daemon' }
  process.kill(Number(pid), 'SIGTERM')
  return { killed: Number(pid) }
}

// ---------- HTTP ----------

function json(res, code, body) {
  const s = JSON.stringify(body)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(s)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = ''
    req.on('data', c => { b += c; if (b.length > 1e6) reject(new Error('body too large')) })
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
}

/** 只允许本机：magpie 的 sandbox frame Origin 是 "null"，桌面窗口是 wails:// 或 http://127.0.0.1 */
function originOk(req) {
  const o = req.headers.origin
  if (!o) return true                    // curl / 服务端自查
  if (o === 'null') return true          // sandbox="allow-scripts" 的 iframe
  return /^(wails:\/\/|https?:\/\/(127\.0\.0\.1|localhost))/.test(o)
}

/**
 * 页面自愈用：ui.html 的修改时间。
 * magpie 的 page frame 会缓存文档（默认离开 10 分钟才释放），改了 UI 用户看不到，
 * 所以页面每轮询一次就要问“我是不是旧版本”，不一致就自己 reload。
 */
function uiBuild() {
  try {
    return String(Math.floor(fs.statSync(path.join(ROOT, 'page/ui.html')).mtimeMs))
  } catch { return '0' }
}

/**
 * 抢端口之前先请旧实例让位。
 * 为什么不能傻等：magpie 的插件宿主是**共享单例进程**，所有插件住在里面；
 * 更新时新旧 listener 会在同一个进程里并存，旧的不会自己消失。所以给它发个请求让它关 listener。
 * 只关 listener、不退出进程 —— 退出会连累同一个宿主里的其他插件。
 */
async function kickOld(port) {
  const withTimeout = async (fn, ms) => {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), ms)
    try { return await fn(ac.signal) } finally { clearTimeout(t) }
  }
  try {
    const info = await withTimeout(async signal => {
      const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal })
      return r.json()
    }, 1200)
    // 只有确认占端口的是「同一个插件」才动手，别去打别人的服务。
    // 判断用标识字段 + root 里的 hindsight 兜底：开发副本目录叫 -plugin、装进 magpie 的叫 -config，
    // 写死任一目录名都会在某一边失效。
    if (!info || !(info.app === 'hindsight-plugin' || /hindsight/i.test(String(info.root || '')))) return false
    await withTimeout(signal => fetch(`http://127.0.0.1:${port}/api/_shutdown`, { method: 'POST', signal }), 1200)
    return true
  } catch { return false }
}

async function handle(req, res) {
  if (!originOk(req)) return json(res, 403, { error: 'origin not allowed' })
  const url = new URL(req.url, 'http://127.0.0.1')

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ui')) {
    // 把文件 mtime 注入进页面，页面拿它和 /api/state 返回的 uiBuild 比对，判断自己是否过期
    // 注意：只替换 const BUILD 那一行，别用裸占位符 —— 注释里也出现过同样的串，会先命中注释
    const html = fs.readFileSync(path.join(ROOT, 'page/ui.html'), 'utf8')
      .replace("const BUILD = '__BUILD__'", 'const BUILD = ' + JSON.stringify(uiBuild()))
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(html)
  }

  if (req.method === 'GET' && url.pathname === '/api/ping')
    return json(res, 200, { ok: true, root: ROOT, app: 'hindsight-plugin' })

  // 给「新实例抢端口」用：只关自己的 listener，不退出宿主进程（同一宿主里还有其他插件）。
  // 调用方只能是本机（见 kickOld），且不识别的请求一律 404，不泄露信息。
  if (req.method === 'POST' && url.pathname === '/api/_shutdown') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
    setImmediate(() => {
      try { if (liveServer) liveServer.close() } catch {}
      liveServer = null
      started = false
      console.log('[hindsight-plugin] released port on request from a newer instance')
    })
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/state') {
    const pid = daemonPid()
    const [h, stats, uiUp] = await Promise.all([health(), bankStats(), uiAlive()])
    let file = null, fileErr = null
    try { file = readEnvFile() } catch (e) { fileErr = String(e.message || e) }
    const liveCfg = liveRouterFromProcess(pid)
    const startedAt = pid ? processStartedAt(pid) : null
    let pendingRestart = false
    if (file && liveCfg) {
      const a = summarize(file.cfg).find(x => x.name === 'default')
      const b = summarize(liveCfg).find(x => x.name === 'default')
      pendingRestart = !!a && !!b && a.model !== b.model
    }
    return json(res, 200, {
      daemon: { pid, startedAt, health: h },
      bank: { apiUrl: API_BASE, uiUrl: UI_URL, uiAlive: uiUp, stats },
      backups: listBackups(),
      file: file ? { path: ENV_PATH, mtime: file.mtime, ...file.extra, members: summarize(file.cfg), parseError: file.parseError } : { error: fileErr },
      live: liveCfg ? { members: summarize(liveCfg) } : null,
      pendingRestart,
      uiBuild: uiBuild(),
    })
  }

  // 页面在 sandbox（无 allow-popups）里打不开新窗口，所以「打开网页版」交给服务端用 open 命令
  if (req.method === 'POST' && url.pathname === '/api/open') {
    const body = await readBody(req)
    const target = String(body.url || '')
    if (![API_BASE, UI_URL].includes(target)) {
      return json(res, 400, { ok: false, error: '只允许打开本机控制台地址' })
    }
    try {
      spawn('open', [target], { detached: true, stdio: 'ignore' }).unref()
      return json(res, 200, { ok: true, opened: target })
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) })
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/models') {
    try {
      const r = await fetch(`${MAGPIE}/models`, {
        headers: { authorization: 'Bearer magpie' },
        signal: AbortSignal.timeout(8000),
      })
      const d = await r.json()
      const ids = (d.data || []).map(x => x.id)
      const others = ids.filter(i => !i.startsWith('group/') && !i.startsWith('auto/'))

      // /v1/models 只给 id，`imported-2/spark-x2.6` 这种里 imported-2 是 provider id。
      // 供应商的中文显示名只有 providers.json 里有（"讯飞星辰"），拿它才能中文搜索。
      const byProv = {}
      for (const id of others) {
        const k = id.split('/')[0]
        ;(byProv[k] ||= []).push(id)
      }
      const providers = Object.entries(byProv).map(([id, models]) => ({
        id,
        name: providerNames()[id] || id,
        models,
      })).sort((a, b) => a.name.localeCompare(b.name, 'zh'))

      return json(res, 200, {
        total: ids.length,
        groups: ids.filter(i => i.startsWith('group/')),
        autos: ids.filter(i => i.startsWith('auto/')),
        others,
        providers,
      })
    } catch (e) {
      return json(res, 502, { error: '拉不到 magpie 模型列表: ' + String(e.message || e) })
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/apply') {
    const body = await readBody(req)
    if (!body.model) return json(res, 400, { error: '缺 model' })
    try {
      const r = applyDefaultModel(body.model)
      const k = restartDaemon()
      return json(res, 200, { ok: true, ...r, ...k, hint: 'daemon 正在重启，约 40–60 秒；本页会自动轮询' })
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) })
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/test') {
    try {
      const r = await fetch(`${BANK}/memories/dry-run-extract`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '插件连通性测试：碳基在 2026-12-04 要求把 Hindsight 的模型配置做成 magpie 页面插件。' }),
        signal: AbortSignal.timeout(120000),
      })
      const d = await r.json()
      return json(res, 200, { ok: true, usage: d.usage || null, facts: (d.facts || []).length })
    } catch (e) {
      return json(res, 502, { ok: false, error: String(e.message || e) })
    }
  }

  return json(res, 404, { error: 'no such route', path: url.pathname })
}

export function start(options = {}) {
  if (started) return Promise.resolve({ already: true })
  hostOptions = options || {}
  const port = Number(options.port) || 3489

  const makeServer = () => http.createServer((req, res) => {
    // magpie 的 page frame 是 sandbox="allow-scripts"（不含 allow-same-origin），
    // 所以就算导航到这里、成了同源文档，脚本拿到的 origin 仍是 null（opaque）。
    // 在此之前 fetch 一律被当跨域；没有下面这几个头，浏览器会拿到空响应 → "Load failed"。
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    res.setHeader('Access-Control-Max-Age', '600')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      return res.end()
    }
    handle(req, res).catch(e => {
      try { json(res, 500, { error: String(e.message || e) }) } catch {}
    })
  })

  // magpie 只给插件 20 秒完成加载，超时判 failed（"didn't finish in 20s"），所以重试总预算压 15 秒。
  // 关键不是「等更久」而是「叫旧实例让位」：宿主是共享进程，新旧 listener 并存时，
  // 旧的不主动关就永远抢不到 —— 傻等 16 秒就是这么失败的（auto-update 每次都踩）。
  // 每次失败都要 close 掉落败的 server，否则 server 对象会累积，在 Bun 里表现为「端口 busy 但没人监听」。
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    let tries = 0
    const attempt = () => {
      tries++
      const srv = makeServer()
      srv.once('error', async err => {
        try { srv.close() } catch {}
        if (err.code === 'EADDRINUSE' && Date.now() - t0 < 15000) {
          const kicked = await kickOld(port)
          console.log(`[hindsight-plugin] port ${port} busy (try ${tries})` +
            (kicked ? ' — old instance released it, retrying now' : ', retrying in 2s'))
          setTimeout(attempt, kicked ? 300 : 2000)
          return
        }
        reject(err)
      })
      srv.listen(port, '127.0.0.1', () => {
        started = true
        liveServer = srv
        console.log(`[hindsight-plugin] listening on 127.0.0.1:${port} (root=${ROOT})`)
        resolve({ port })
      })
    }
    attempt()
  })
}

export function stop() {
  try { if (liveServer) liveServer.close() } catch {}
  liveServer = null
  started = false
  return Promise.resolve()
}