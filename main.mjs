import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ASSETS_SRC = path.join(__dirname, 'assets')
export const LOADER_API = 1
export const LOADER_VERSION = '0.1.1'
const SCRIPT_TAG = '<script data-uml="1" src="../../../../ui-module-loader/loader.js"></script>'
const LEGACY_OUL_RE = /<script data-oul="(\d+)" src="\.\.\/\.\.\/\.\.\/\.\.\/orca-ui-loader\/loader\.js"><\/script>/
const MARKER_RE = /<script data-uml="(\d+)" src="\.\.\/\.\.\/\.\.\/\.\.\/ui-module-loader\/loader\.js"><\/script>/
const LAYER_ORDER = { runtime: 0, theme: 20, feature: 50, override: 80 }

export function findOrcaDir() {
  const candidates = [
    process.env.ORCA_APP_DIR,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'orca'),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (fs.existsSync(indexPath(dir))) return dir
  }
  return null
}

export function indexPath(orcaDir) {
  return path.join(orcaDir, 'resources', 'app.asar.unpacked', 'out', 'renderer', 'index.html')
}

export function sharedDir(orcaDir) {
  return path.join(orcaDir, 'ui-module-loader')
}

export function writeAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = filePath + '.uml-tmp-' + process.pid + '-' + Math.random().toString(16).slice(2, 6)
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, filePath)
}

export function parseSemver(v) {
  const m = String(v || '').trim().match(/^(\d+)\.(\d+)\.(\d+)$/)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

function satisfiesComparator(a, token) {
  if (!token || token === '*') return true
  if (token.startsWith('^')) {
    const r = parseSemver(token.slice(1))
    if (!r) return false
    if (r[0] > 0) return a[0] === r[0] && compareSemver(a, r) >= 0
    if (r[1] > 0) return a[0] === 0 && a[1] === r[1] && a[2] >= r[2]
    return a[0] === 0 && a[1] === 0 && a[2] === r[2]
  }
  if (token.startsWith('~')) {
    const r = parseSemver(token.slice(1))
    if (!r) return false
    return a[0] === r[0] && a[1] === r[1] && a[2] >= r[2]
  }
  if (token.startsWith('>=')) {
    const r = parseSemver(token.slice(2))
    return Boolean(r && compareSemver(a, r) >= 0)
  }
  if (token.startsWith('<=')) {
    const r = parseSemver(token.slice(2))
    return Boolean(r && compareSemver(a, r) <= 0)
  }
  if (token.startsWith('>')) {
    const r = parseSemver(token.slice(1))
    return Boolean(r && compareSemver(a, r) > 0)
  }
  if (token.startsWith('<')) {
    const r = parseSemver(token.slice(1))
    return Boolean(r && compareSemver(a, r) < 0)
  }
  if (token.startsWith('=')) {
    const r = parseSemver(token.slice(1))
    return Boolean(r && compareSemver(a, r) === 0)
  }
  const r = parseSemver(token)
  return Boolean(r && compareSemver(a, r) === 0)
}

export function satisfiesSemver(actual, range) {
  if (!range || String(range).trim() === '*') return true
  const a = parseSemver(actual)
  if (!a) return false
  const branches = String(range).trim().split(/\s*\|\|\s*/).filter(Boolean)
  if (branches.length === 0) return true
  return branches.some((branch) => {
    const parts = branch.trim().split(/\s+/).filter(Boolean)
    return parts.length > 0 && parts.every((token) => satisfiesComparator(a, token))
  })
}

export function resolveLoadOrder(modules) {
  const byId = new Map()
  for (const mod of modules) {
    if (mod && typeof mod.id === 'string') byId.set(mod.id, mod)
  }
  const ordered = []
  const skipped = []
  const visiting = new Set()
  const visited = new Set()

  const sorted = [...byId.values()].sort((a, b) => {
    const la = LAYER_ORDER[a.layer] ?? 50
    const lb = LAYER_ORDER[b.layer] ?? 50
    if (la !== lb) return la - lb
    const pa = Number.isFinite(a.priority) ? a.priority : 50
    const pb = Number.isFinite(b.priority) ? b.priority : 50
    if (pa !== pb) return pa - pb
    return a.id.localeCompare(b.id)
  })

  function visit(mod) {
    if (visited.has(mod.id)) return true
    if (visiting.has(mod.id)) {
      skipped.push({ id: mod.id, reason: 'circular-dependency' })
      return false
    }
    visiting.add(mod.id)
    const reqs = mod.requires && typeof mod.requires === 'object' ? Object.entries(mod.requires) : []
    for (const [depId, range] of reqs) {
      const dep = byId.get(depId)
      if (!dep) {
        visiting.delete(mod.id)
        skipped.push({ id: mod.id, reason: 'missing-dependency', dependency: depId, range })
        return false
      }
      if (!satisfiesSemver(dep.version, range)) {
        visiting.delete(mod.id)
        skipped.push({ id: mod.id, reason: 'version-mismatch', dependency: depId, range, actual: dep.version })
        return false
      }
      if (!visit(dep)) {
        visiting.delete(mod.id)
        skipped.push({ id: mod.id, reason: 'dependency-skipped', dependency: depId })
        return false
      }
    }
    visiting.delete(mod.id)
    visited.add(mod.id)
    ordered.push(mod)
    return true
  }

  for (const mod of sorted) visit(mod)
  return { ordered, skipped }
}

export function stripHeadIndent(buf, need) {
  const s = buf.toString('latin1')
  const headEnd = s.indexOf('</head>')
  if (headEnd < 0) return null
  let left = need
  const head = s.slice(0, headEnd).replace(/^ +/gm, (spaces) => {
    if (left <= 0) return spaces
    const take = Math.min(spaces.length, left)
    left -= take
    return spaces.slice(take)
  })
  if (left > 0) return null
  return Buffer.from(head + s.slice(headEnd), 'latin1')
}

export function renderPatchedIndex(origBuf) {
  const s = origBuf.toString('latin1')
  const headEnd = s.indexOf('</head>')
  if (headEnd < 0) return null
  const trimmed = stripHeadIndent(origBuf, Buffer.byteLength(SCRIPT_TAG, 'latin1'))
  if (!trimmed) return null
  const ts = trimmed.toString('latin1')
  const pos = ts.indexOf('</head>')
  const patched = Buffer.from(ts.slice(0, pos) + SCRIPT_TAG + ts.slice(pos), 'latin1')
  return patched.length === origBuf.length ? patched : null
}

export function isPatched(buf) {
  return MARKER_RE.test(buf.toString('latin1'))
}

export function ensurePatched(idxFile) {
  if (!fs.existsSync(idxFile)) return 'index-not-found'
  const bakFile = idxFile + '.uml-orig'
  const legacyOulBak = idxFile + '.oul-orig'
  const cueBakFile = idxFile + '.cue-orig'
  const cur = fs.readFileSync(idxFile)

  if (isPatched(cur)) {
    if (!fs.existsSync(bakFile)) return 'already-patched'
    const orig = fs.readFileSync(bakFile)
    const expected = renderPatchedIndex(orig)
    if (expected && expected.equals(cur)) return 'already-patched'
    return 'backup-mismatch'
  }

  if (LEGACY_OUL_RE.test(cur.toString('latin1'))) {
    if (fs.existsSync(legacyOulBak)) {
      const orig = fs.readFileSync(legacyOulBak)
      if (!LEGACY_OUL_RE.test(orig.toString('latin1')) && !isPatched(orig)) {
        const next = renderPatchedIndex(orig)
        if (!next) return 'no-space'
        writeAtomic(bakFile, orig)
        writeAtomic(idxFile, next)
        try { fs.unlinkSync(legacyOulBak) } catch {}
        return 'patched'
      }
    }
    return 'legacy-loader-active'
  }

  if (/data-cue="/.test(cur.toString('latin1'))) {
    return fs.existsSync(cueBakFile) ? 'cue-active' : 'other-patch-active'
  }

  const next = renderPatchedIndex(cur)
  if (!next) return 'no-space'
  writeAtomic(bakFile, cur)
  writeAtomic(idxFile, next)
  return 'patched'
}

export function restoreOrca(orcaDir) {
  const idxFile = indexPath(orcaDir)
  const bakFile = idxFile + '.uml-orig'
  if (fs.existsSync(idxFile)) {
    const cur = fs.readFileSync(idxFile)
    const patched = isPatched(cur)
    if (fs.existsSync(bakFile)) {
      if (patched) {
        const orig = fs.readFileSync(bakFile)
        const expected = !isPatched(orig) ? renderPatchedIndex(orig) : null
        if (!expected || !expected.equals(cur)) {
          return 'backup-mismatch'
        }
        writeAtomic(idxFile, orig)
      }
      try { fs.unlinkSync(bakFile) } catch {}
    } else if (patched) {
      return 'backup-missing'
    }
  }
  const dir = sharedDir(orcaDir)
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
  return 'restored'
}

export function syncLoaderAssets(orcaDir, srcDir = ASSETS_SRC) {
  const dst = sharedDir(orcaDir)
  fs.mkdirSync(path.join(dst, 'modules'), { recursive: true })
  const loaderSrc = fs.readFileSync(path.join(srcDir, 'loader.js'))
  writeAtomic(path.join(dst, 'loader.js'), loaderSrc)
  return crypto.createHash('sha256').update(loaderSrc).digest('hex').slice(0, 16)
}

export function scanModules(orcaDir) {
  const modsRoot = path.join(sharedDir(orcaDir), 'modules')
  if (!fs.existsSync(modsRoot)) return []
  const list = []
  for (const entry of fs.readdirSync(modsRoot)) {
    const dir = path.join(modsRoot, entry)
    try {
      if (!fs.statSync(dir).isDirectory()) continue
      const metaPath = path.join(dir, 'module.json')
      if (!fs.existsSync(metaPath)) continue
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
      if (!meta || typeof meta.id !== 'string' || typeof meta.pluginKey !== 'string') continue
      list.push({
        id: meta.id,
        pluginKey: meta.pluginKey,
        dir: entry,
        version: String(meta.version || '0.0.0'),
        loaderApi: Number(meta.loaderApi || 1),
        layer: LAYER_ORDER[meta.layer] !== undefined ? meta.layer : 'feature',
        priority: Number.isFinite(meta.priority) ? meta.priority : 50,
        requires: meta.requires && typeof meta.requires === 'object' ? meta.requires : {},
        scripts: Array.isArray(meta.scripts) ? meta.scripts.filter((s) => typeof s === 'string') : [],
        styles: Array.isArray(meta.styles) ? meta.styles.filter((s) => typeof s === 'string') : [],
        rev: typeof meta.rev === 'string' ? meta.rev : '',
      })
    } catch {}
  }
  return list
}

export function rebuildRegistry(orcaDir, options = {}) {
  const safeMode = Boolean(options.safeMode)
  const disabledModules = Array.isArray(options.disabledModules) ? options.disabledModules : []
  const modules = scanModules(orcaDir)
  const payload = {
    loaderApi: LOADER_API,
    loaderVersion: LOADER_VERSION,
    generatedAt: Date.now(),
    safeMode,
    disabledModules,
    modules,
  }
  const js = 'window.__uiModuleLoaderReceiveRegistry && window.__uiModuleLoaderReceiveRegistry(' +
    JSON.stringify(payload) + ');\n'
  writeAtomic(path.join(sharedDir(orcaDir), 'registry.js'), Buffer.from(js, 'utf8'))
  return payload
}

async function readOptions(orca) {
  let safeMode = false
  let disabledModules = []
  try {
    safeMode = (await orca.settings?.get?.('safeMode')) === true
    const raw = await orca.settings?.get?.('disabledModules')
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) disabledModules = parsed.filter((x) => typeof x === 'string')
    }
  } catch {}
  return { safeMode, disabledModules }
}

export default async function activate(orca) {
  const orcaDir = findOrcaDir()
  if (!orcaDir) return

  let generation = 0
  const rebuild = async () => {
    const request = ++generation
    const options = await readOptions(orca)
    return request === generation ? rebuildRegistry(orcaDir, options) : { modules: scanModules(orcaDir) }
  }
  orca.settings?.onDidChange?.(() => { void rebuild().catch(err => console.error('[ui-module-loader] settings', err)) })

  orca.events?.on?.('workspace.changed', () => {})

  if (orca.commands?.register) {
    orca.commands.register('rebuild-registry', async () => {
      const reg = await rebuild()
      orca.window?.showInformationMessage?.(`UI Module Loader: ${reg.modules.length} 件のモジュールを再構築しました。`)
    })
    orca.commands.register('toggle-safe-mode', async () => {
      const cur = (await orca.settings?.get?.('safeMode')) === true
      await orca.settings?.set?.('safeMode', !cur)
      await rebuild()
      orca.window?.showInformationMessage?.(!cur
        ? 'UI Module Loader: セーフモードを有効にしました（全子モジュール停止）。'
        : 'UI Module Loader: セーフモードを解除しました。')
    })
    orca.commands.register('restore-orca', async () => {
      const status = restoreOrca(orcaDir)
      if (status === 'backup-mismatch') {
        orca.window?.showInformationMessage?.('UI Module Loader: index.html とバックアップが一致しないため復元を中止しました（双方のファイルを保持しています）。')
      } else if (status === 'backup-missing') {
        orca.window?.showInformationMessage?.('UI Module Loader: index.html のバックアップ (.uml-orig) が見つからないため復元を中止しました（ui-module-loader と index.html を保持しています）。')
      } else {
        orca.window?.showInformationMessage?.('UI Module Loader の変更を元に戻しました。Orca を再起動してください。')
      }
    })
  }

  try {
    syncLoaderAssets(orcaDir)
    await rebuild()
    const status = ensurePatched(indexPath(orcaDir))
    if (status === 'patched') {
      orca.window?.showInformationMessage?.('UI Module Loader を適用しました。反映するには Orca を再起動してください。')
    } else if (status === 'cue-active') {
      orca.window?.showInformationMessage?.('Chat UI Enhance の旧 index.html パッチが残っています。CUE の復元コマンド後に Orca を再起動してください。')
    }

    const modsDir = path.join(sharedDir(orcaDir), 'modules')
    let timer = null
    try {
      fs.watch(modsDir, { recursive: true }, () => {
        clearTimeout(timer)
        timer = setTimeout(() => { void rebuild() }, 250)
      })
    } catch {}
  } catch (err) {
    console.error('[ui-module-loader] activate error:', err)
  }
}
