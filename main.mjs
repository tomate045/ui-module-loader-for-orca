import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { publishAssets, readManifest } from './ui-module-publisher.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ASSETS_SRC = path.join(__dirname, 'assets')
const pluginsRoot = /^[a-f0-9]{64}$/i.test(path.basename(__dirname)) &&
  path.basename(path.resolve(__dirname, '../..')) === 'plugins'
  ? path.resolve(__dirname, '../..') : null
const managed = ['ui-runtime', 'chat-prompt-suggest', 'gemini-web-mode']
  .map(id => 'tomate045.' + id)

// Only stage data from known installed packages. The renderer checks live
// enablement and consent before executing any of these scripts.
export function collectInstalled(orcaDir, root) {
  const { plugins } = JSON.parse(fs.readFileSync(path.join(root, 'plugins.lock.json'), 'utf8'))
  if (!plugins || typeof plugins !== 'object' || Array.isArray(plugins)) throw Error('Invalid plugins.lock.json')
  const staged = new Set()
  const errors = []
  for (const key of managed) {
    const entry = plugins[key]
    if (!entry) continue
    try {
      if (entry.pluginKey !== key || !/^[a-f0-9]{64}$/i.test(entry.contentHash)) throw Error('Invalid lock entry')
      const dir = path.join(root, key, entry.contentHash)
      const pkg = readManifest(dir)
      const assets = path.join(dir, 'assets')
      const spec = JSON.parse(fs.readFileSync(path.join(assets, 'ui-module.json'), 'utf8'))
      if (pkg.publisher + '.' + pkg.id !== key || pkg.id !== spec.id || pkg.version !== entry.version ||
          !Array.isArray(spec.scripts) || !spec.scripts.length || !Array.isArray(spec.styles) ||
          !spec.scripts.every(s => typeof s === 'string' && /^[\w-]+\.js$/.test(s)) ||
          !spec.styles.every(s => typeof s === 'string' && /^[\w-]+\.css$/.test(s))) {
        throw Error('Invalid UI module')
      }
      publishAssets(orcaDir, assets, { ...spec, pluginKey: key, version: pkg.version }, { installed: true })
      staged.add(key)
    } catch (err) { errors.push(key + ': ' + err.message) }
  }
  return { staged, errors }
}
export const LOADER_API = 1
export const LOADER_VERSION = '0.1.2'
const SCRIPT_TAG = '<script data-uml="1" src="../../../../ui-module-loader/loader.js"></script>'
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
  try {
    fs.writeFileSync(tmp, data)
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch {}
    throw err
  }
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
  const cur = fs.readFileSync(idxFile)

  if (isPatched(cur)) {
    if (!fs.existsSync(bakFile)) return 'already-patched'
    const orig = fs.readFileSync(bakFile)
    const expected = renderPatchedIndex(orig)
    if (expected && expected.equals(cur)) return 'already-patched'
    return 'backup-mismatch'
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
        loaderApi: meta.loaderApi,
        layer: LAYER_ORDER[meta.layer] !== undefined ? meta.layer : 'feature',
        priority: Number.isFinite(meta.priority) ? meta.priority : 50,
        requires: meta.requires && typeof meta.requires === 'object' ? meta.requires : {},
        scripts: Array.isArray(meta.scripts) ? meta.scripts.filter((s) => typeof s === 'string') : [],
        styles: Array.isArray(meta.styles) ? meta.styles.filter((s) => typeof s === 'string') : [],
        rev: typeof meta.rev === 'string' ? meta.rev : '',
      })
    } catch (err) {
      console.warn('[ui-module-loader] scanModules skip:', entry, err?.message || err)
    }
  }
  return list
}

export function rebuildRegistry(orcaDir, options = {}) {
  const safeMode = Boolean(options.safeMode)
  const disabledModules = Array.isArray(options.disabledModules) ? options.disabledModules : []
  const modules = scanModules(orcaDir).filter(m => !options.staged ||
    (!managed.includes(m.dir) && !managed.includes(m.pluginKey)) ||
    (m.dir === m.pluginKey && options.staged.has(m.dir)))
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

let activeCleanup = null

export function deactivate() {
  activeCleanup?.()
}

export default async function activate(orca) {
  activeCleanup?.()
  const orcaDir = findOrcaDir()
  const report = async (text, tooltip) => {
    if (text) orca.log?.(text + ' ' + tooltip)
    try {
      await orca.host?.call?.('statusBar.update', text
        ? { id: 'setup', text, tooltip, visible: true }
        : { id: 'setup', visible: false })
    } catch (err) { console.error('[ui-module-loader] status', err) }
  }
  if (!orcaDir) return report('UI Module Loader: 配置失敗', 'Orca の index.html が見つかりません。')

  let stopped = false
  let setupError = ''
  let patchStatus = ''
  const notifySetup = () => {
    if (patchStatus === 'patched') {
      return report(
        setupError ? 'UI Module Loader: Orca の再起動が必要です（配置失敗あり）' : 'UI Module Loader: Orca の再起動が必要です',
        setupError || 'UI モジュールの読み込みを有効にします。',
      )
    }
    if (patchStatus !== 'already-patched') return report('UI Module Loader: 適用失敗', patchStatus)
    return setupError ? report('UI Module Loader: 配置失敗', setupError) : report()
  }
  let generation = 0
  let watcher = null
  let lockWatcher = null
  let timer = null
  let suppressWatch = false
  let lastStaged = null
  const disposables = []
  const track = (d) => { if (d) disposables.push(d) }

  const stopWatcher = () => {
    if (lockWatcher) {
      try { lockWatcher.close() } catch {}
      lockWatcher = null
    }
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (watcher) {
      try { watcher.close() } catch {}
      watcher = null
    }
  }

  const startWatcher = () => {
    if (stopped || watcher) return
    const modsDir = path.join(sharedDir(orcaDir), 'modules')
    const schedule = () => {
      if (stopped || suppressWatch) return
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        if (!stopped) void rebuild().catch(err => console.error('[ui-module-loader] watch rebuild', err))
      }, 250)
    }
    try {
      watcher = fs.watch(modsDir, { recursive: true }, schedule)
      watcher.on?.('error', (err) => {
        console.error('[ui-module-loader] watch error:', err)
        stopWatcher()
      })
    } catch (err) { console.error('[ui-module-loader] watch setup', err) }
    if (pluginsRoot && !lockWatcher) {
      try {
        lockWatcher = fs.watch(pluginsRoot, (_event, name) => {
          if (!name || name === 'plugins.lock.json') schedule()
        })
        lockWatcher.on?.('error', (err) => {
          console.error('[ui-module-loader] lock watch', err)
          try { lockWatcher?.close() } catch {}
          lockWatcher = null
        })
      } catch (err) { console.error('[ui-module-loader] lock watch setup', err) }
    }
  }

  const cleanup = () => {
    if (stopped) return
    stopped = true
    stopWatcher()
    while (disposables.length) {
      const d = disposables.pop()
      try {
        if (typeof d === 'function') d()
        else d?.dispose?.()
      } catch {}
    }
    if (activeCleanup === cleanup) activeCleanup = null
  }
  activeCleanup = cleanup

  const rebuild = async () => {
    if (stopped) return { modules: scanModules(orcaDir) }
    const request = ++generation
    const options = await readOptions(orca)
    if (stopped) return { modules: scanModules(orcaDir) }
    if (request !== generation) return { modules: scanModules(orcaDir) }
    if (pluginsRoot) {
      const previous = setupError
      let collectFailed = false
      suppressWatch = true
      try {
        const { staged, errors } = collectInstalled(orcaDir, pluginsRoot)
        lastStaged = staged
        options.staged = staged
        setupError = errors.join('\n')
      } catch (err) {
        collectFailed = true
        setupError = String(err)
        if (lastStaged) options.staged = lastStaged
      } finally {
        suppressWatch = false
      }
      if (patchStatus && previous !== setupError) void notifySetup()
      if (collectFailed && !lastStaged) return { modules: scanModules(orcaDir) }
    }
    return rebuildRegistry(orcaDir, options)
  }
  track(orca.settings?.onDidChange?.(() => {
    if (!stopped) void rebuild().catch(err => console.error('[ui-module-loader] settings', err))
  }))

  track(orca.events?.on?.('workspace.changed', () => {}))

  if (orca.commands?.register) {
    track(orca.commands.register('rebuild-registry', async () => {
      const reg = await rebuild()
      return `UI Module Loader: ${reg.modules.length} 件のモジュールを再構築しました。`
    }))
    track(orca.commands.register('toggle-safe-mode', async () => {
      const cur = (await orca.settings?.get?.('safeMode')) === true
      await orca.settings?.set?.('safeMode', !cur)
      await rebuild()
      return !cur
        ? 'UI Module Loader: セーフモードを有効にしました（全子モジュール停止）。'
        : 'UI Module Loader: セーフモードを解除しました。'
    }))
    track(orca.commands.register('restore-orca', async () => {
      stopWatcher()
      const status = restoreOrca(orcaDir)
      if (status === 'backup-mismatch') {
        startWatcher()
        return 'UI Module Loader: index.html とバックアップが一致しないため復元を中止しました（双方のファイルを保持しています）。'
      } else if (status === 'backup-missing') {
        startWatcher()
        return 'UI Module Loader: index.html のバックアップ (.uml-orig) が見つからないため復元を中止しました（ui-module-loader と index.html を保持しています）。'
      }
      return 'UI Module Loader の変更を元に戻しました。Orca を再起動してください。'
    }))
  }

  try {
    syncLoaderAssets(orcaDir)
    // Observe modules before the first scan, including concurrent worker launches.
    startWatcher()
    await rebuild()
    if (stopped) return cleanup
    patchStatus = ensurePatched(indexPath(orcaDir))
    await notifySetup()
  } catch (err) {
    console.error('[ui-module-loader] activate error:', err)
    if (!stopped) await report('UI Module Loader: 配置失敗', String(err))
  }
  return cleanup
}
