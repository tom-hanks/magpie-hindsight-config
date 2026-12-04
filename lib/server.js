import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const ENV_PATH = path.join(os.homedir(), '.hindsight/profiles/hermes.env')
const HEALTH = 'http://127.0.0.1:9177/health'
const BANK = 'http://127.0.0.1:9177/v1/default/banks/hermes'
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

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const bak = `${ENV_PATH}.bak-${stamp}-plugin`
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

async function handle(req, res) {
  if (!originOk(req)) return json(res, 403, { error: 'origin not allowed' })
  const url = new URL(req.url, 'http://127.0.0.1')

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ui')) {
    const html = fs.readFileSync(path.join(ROOT, 'page/ui.html'), 'utf8')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(html)
  }

  if (req.method === 'GET' && url.pathname === '/api/ping') return json(res, 200, { ok: true, root: ROOT })

  if (req.method === 'GET' && url.pathname === '/api/state') {
    const pid = daemonPid()
    const h = await health()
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
      file: file ? { path: ENV_PATH, mtime: file.mtime, ...file.extra, members: summarize(file.cfg), parseError: file.parseError } : { error: fileErr },
      live: liveCfg ? { members: summarize(liveCfg) } : null,
      pendingRestart,
    })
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

  // 插件重装时 magpie 会立刻拉新宿主来抢同一个端口，而上一个宿主的 listener
  // 往往还没放手，直接 listen 必报 EADDRINUSE、整个插件被判「didn't load」。
  // 这里自己退避重试（最多 40 秒），旧 listener 一释放就接手。
  return new Promise((resolve, reject) => {
    let tries = 0
    const attempt = () => {
      tries++
      const srv = makeServer()
      srv.once('error', err => {
        if (err.code === 'EADDRINUSE' && tries < 20) {
          console.log(`[hindsight-plugin] port ${port} busy (try ${tries}), retrying in 2s`)
          setTimeout(attempt, 2000)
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