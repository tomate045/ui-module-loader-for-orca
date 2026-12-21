import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import activate, {
  collectInstalled,
  deactivate,
  renderPatchedIndex,
  ensurePatched,
  restoreOrca,
  rebuildRegistry,
  sharedDir,
} from '../main.mjs'

test('rebuild from installed packages without workers, reject stale and malformed entries', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uml-installed-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const root = path.join(dir, 'plugins')
  const plugins = {}
  const lock = () => fs.writeFileSync(path.join(root, 'plugins.lock.json'), JSON.stringify({ plugins }))
  const specs = [
    ['tomate045', 'ui-runtime'],
    ['tomate045', 'gemini-web-mode'],
    ['tomate045', 'chat-prompt-suggest'],
    ['thirdparty', 'custom-widget'],
  ]
  for (const [publisher, id] of specs) {
    const pluginKey = publisher + '.' + id
    const contentHash = 'a'.repeat(64)
    plugins[pluginKey] = { pluginKey, contentHash, version: '1.0.0' }
    const pkg = path.join(root, pluginKey, contentHash)
    fs.mkdirSync(path.join(pkg, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(pkg, 'orca-plugin.json'), JSON.stringify({ id, publisher, version: '1.0.0' }))
    fs.writeFileSync(path.join(pkg, 'assets/ui-module.json'), JSON.stringify({ id, scripts: ['app.js'], styles: [] }))
    fs.writeFileSync(path.join(pkg, 'assets/app.js'), id)
  }
  // Non-UI plugin (no assets/ui-module.json) should be silently ignored without error
  const themeHash = 'b'.repeat(64)
  plugins['other.plain-theme'] = { pluginKey: 'other.plain-theme', contentHash: themeHash, version: '1.0.0' }
  fs.mkdirSync(path.join(root, 'other.plain-theme', themeHash), { recursive: true })
  fs.writeFileSync(path.join(root, 'other.plain-theme', themeHash, 'orca-plugin.json'), JSON.stringify({ id: 'plain-theme', publisher: 'other', version: '1.0.0' }))
  lock()
  const first = collectInstalled(dir, root)
  assert.deepEqual(first.errors, [])
  assert.equal(rebuildRegistry(dir, first).modules.length, 4)
  const pull = () => rebuildRegistry(dir, collectInstalled(dir, root)).modules
  const file = path.join(sharedDir(dir), 'modules/tomate045.ui-runtime/app.js')
  fs.writeFileSync(file, 'broken')
  pull()
  assert.equal(fs.readFileSync(file, 'utf8'), 'ui-runtime')
  fs.utimesSync(file, 1, 1)
  delete plugins['tomate045.gemini-web-mode']
  plugins['tomate045.chat-prompt-suggest'].contentHash = '../invalid'
  lock()
  assert.deepEqual(pull().map(m => m.id).sort(), ['custom-widget', 'ui-runtime'])
  assert.equal(fs.statSync(file).mtimeMs, 1000)
})

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const LOADER_SRC = fs.readFileSync(path.join(__dirname, '..', 'assets', 'loader.js'), 'utf8')

function createLoaderSandbox({ pluginsList, onScript }) {
  const headChildren = []
  const doc = {
    currentScript: { src: 'file:///app/ui-module-loader/loader.js' },
    visibilityState: 'visible',
    body: {},
    head: {
      appendChild(el) {
        headChildren.push(el)
        if (el.tagName === 'SCRIPT') {
          queueMicrotask(() => {
            const ok = onScript ? onScript(el.src, sandbox) : true
            if (ok !== false) el.onload?.()
            else el.onerror?.()
          })
        } else if (el.tagName === 'LINK') {
          queueMicrotask(() => el.href?.includes('broken.css') ? el.onerror?.() : el.onload?.())
        }
        return el
      },
      insertBefore(el, ref) {
        const i = headChildren.indexOf(ref)
        if (i >= 0) headChildren.splice(i, 0, el)
        else headChildren.push(el)
        if (el.tagName === 'LINK') queueMicrotask(() => el.href?.includes('broken.css') ? el.onerror?.() : el.onload?.())
        return el
      },
      querySelectorAll: () => headChildren.filter((el) => el.dataset?.umlStyle),
    },
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        dataset: {},
        remove() {
          const i = headChildren.indexOf(el)
          if (i >= 0) headChildren.splice(i, 1)
        },
      }
      return el
    },
    addEventListener() {},
  }
  const sandbox = {
    window: {
      addEventListener() {},
      api: pluginsList ? { plugins: { list: pluginsList } } : undefined,
    },
    document: doc,
    URL,
    performance: { now: () => Date.now() },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    console: { log() {}, warn() {}, error() {} },
  }
  sandbox.window.window = sandbox.window
  sandbox.window.document = doc
  vm.runInNewContext(LOADER_SRC, sandbox)
  return { sandbox, loader: sandbox.window.UIModuleLoader }
}

test('satisfiesSemver handles caret (including 0.0.x), compound ranges, gte, exact, and rejects non-strict SemVer', () => {
  const { loader: { parseSemver, satisfiesSemver } } = createLoaderSandbox({})
  assert.equal(satisfiesSemver('1.0.0', '^1.0.0'), true)
  assert.equal(satisfiesSemver('1.4.2', '^1.0.0'), true)
  assert.equal(satisfiesSemver('2.0.0', '^1.0.0'), false)
  assert.equal(satisfiesSemver('0.9.9', '^1.0.0'), false)
  assert.equal(satisfiesSemver('0.2.5', '^0.2.0'), true)
  assert.equal(satisfiesSemver('0.3.0', '^0.2.0'), false)
  assert.equal(satisfiesSemver('0.0.3', '^0.0.3'), true)
  assert.equal(satisfiesSemver('0.0.4', '^0.0.3'), false)
  assert.equal(satisfiesSemver('1.2.0', '>=1.1.0'), true)
  assert.equal(satisfiesSemver('1.5.0', '>=1.0.0 <2.0.0'), true)
  assert.equal(satisfiesSemver('2.0.0', '>=1.0.0 <2.0.0'), false)
  assert.equal(satisfiesSemver('0.9.9', '>=1.0.0 <2.0.0'), false)

  assert.equal(parseSemver('1.0.0junk'), null)
  assert.equal(parseSemver('1.0.0-rc.1'), null)
  assert.equal(satisfiesSemver('1.0.0junk', '^1.0.0'), false)
  assert.equal(satisfiesSemver('1.0.0-rc.1', '^1.0.0'), false)
  assert.equal(satisfiesSemver('1.0.0', '^1.0.0junk'), false)
  assert.equal(satisfiesSemver('1.0.0', '>=1.0.0-rc.1'), false)
})

test('resolveOrder orders dependencies & layers and skips unmet deps', () => {
  const { loader: { resolveOrder } } = createLoaderSandbox({})
  const mods = [
    { id: 'gemini-web-mode', version: '0.2.0', layer: 'feature', priority: 50, requires: { 'ui-runtime': '^1.0.0' } },
    { id: 'broken-mod', version: '0.1.0', layer: 'feature', priority: 10, requires: { 'ui-runtime': '^2.0.0' } },
    { id: 'ui-runtime', version: '1.0.0', layer: 'runtime', priority: 0, requires: {} },
    { id: 'missing-dep', version: '0.1.0', layer: 'theme', priority: 20, requires: { nonexistent: '^1.0.0' } },
  ]
  const { ordered, skipped } = resolveOrder(mods)
  assert.deepEqual(Array.from(ordered, (m) => m.id), ['ui-runtime', 'gemini-web-mode'])
  assert.equal(skipped.length, 2)
  assert.equal(skipped.find((s) => s.id === 'broken-mod')?.reason, 'version-mismatch')
  assert.equal(skipped.find((s) => s.id === 'missing-dep')?.reason, 'missing-dependency')
})

test('renderPatchedIndex preserves exact byte length and ensurePatched/restoreOrca roundtrip', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oul-test-'))
  try {
    const rendererDir = path.join(tmp, 'resources', 'app.asar.unpacked', 'out', 'renderer')
    fs.mkdirSync(rendererDir, { recursive: true })
    const idx = path.join(rendererDir, 'index.html')
    const sample = [
      '<!doctype html>', '<html>', '  <head>',
      ...Array.from({ length: 25 }, (_, i) => `    <link rel="modulepreload" href="./assets/c${i}.js">`),
      '  </head>', '  <body><div id="root"></div></body>', '</html>',
    ].join('\n')
    const origBuf = Buffer.from(sample, 'utf8')
    fs.writeFileSync(idx, origBuf)

    const patched = renderPatchedIndex(origBuf)
    assert.ok(patched)
    assert.equal(patched.length, origBuf.length)
    assert.equal(ensurePatched(idx), 'patched')
    assert.equal(ensurePatched(idx), 'already-patched')
    assert.equal(restoreOrca(tmp), 'restored')
    assert.deepEqual(fs.readFileSync(idx), origBuf)
    assert.equal(fs.existsSync(idx + '.uml-orig'), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('restoreOrca refuses to overwrite index.html and preserves files on backup-mismatch', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oul-mismatch-'))
  try {
    const rendererDir = path.join(tmp, 'resources', 'app.asar.unpacked', 'out', 'renderer')
    fs.mkdirSync(rendererDir, { recursive: true })
    fs.mkdirSync(sharedDir(tmp), { recursive: true })
    const idx = path.join(rendererDir, 'index.html')
    const sample = [
      '<!doctype html>', '<html>', '  <head>',
      ...Array.from({ length: 25 }, (_, i) => `    <link rel="modulepreload" href="./assets/c${i}.js">`),
      '  </head>', '  <body><div id="root"></div></body>', '</html>',
    ].join('\n')
    const origBuf = Buffer.from(sample, 'utf8')
    fs.writeFileSync(idx, origBuf)

    assert.equal(ensurePatched(idx), 'patched')
    const drifted = fs.readFileSync(idx, 'utf8').replace('id="root"', 'id="app2"')
    fs.writeFileSync(idx, drifted, 'utf8')

    assert.equal(ensurePatched(idx), 'backup-mismatch')
    assert.equal(restoreOrca(tmp), 'backup-mismatch')
    assert.equal(fs.readFileSync(idx, 'utf8'), drifted)
    assert.equal(fs.existsSync(idx + '.uml-orig'), true)
    assert.equal(fs.existsSync(sharedDir(tmp)), true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('restoreOrca returns backup-missing and preserves index.html and ui-module-loader when .uml-orig is missing', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oul-missing-'))
  try {
    const rendererDir = path.join(tmp, 'resources', 'app.asar.unpacked', 'out', 'renderer')
    fs.mkdirSync(rendererDir, { recursive: true })
    fs.mkdirSync(sharedDir(tmp), { recursive: true })
    const idx = path.join(rendererDir, 'index.html')
    const sample = [
      '<!doctype html>', '<html>', '  <head>',
      ...Array.from({ length: 25 }, (_, i) => `    <link rel="modulepreload" href="./assets/c${i}.js">`),
      '  </head>', '  <body><div id="root"></div></body>', '</html>',
    ].join('\n')
    fs.writeFileSync(idx, Buffer.from(sample, 'utf8'))

    assert.equal(ensurePatched(idx), 'patched')
    const patchedHtml = fs.readFileSync(idx, 'utf8')
    fs.unlinkSync(idx + '.uml-orig')

    assert.equal(restoreOrca(tmp), 'backup-missing')
    assert.equal(fs.readFileSync(idx, 'utf8'), patchedHtml)
    assert.equal(fs.existsSync(sharedDir(tmp)), true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('rebuildRegistry scans modules/*/module.json and emits registry.js', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oul-reg-'))
  try {
    const modDir = path.join(tmp, 'ui-module-loader', 'modules', 'tomate045.ui-runtime')
    fs.mkdirSync(modDir, { recursive: true })
    fs.writeFileSync(path.join(modDir, 'module.json'), JSON.stringify({
      id: 'ui-runtime', pluginKey: 'tomate045.ui-runtime', version: '1.0.0', loaderApi: 1,
      layer: 'runtime', priority: 0, scripts: ['core.js'], styles: ['core.css'], rev: '1234567890abcdef',
    }))
    const reg = rebuildRegistry(tmp, { safeMode: false, disabledModules: [] })
    assert.equal(reg.modules.length, 1)
    assert.equal(reg.modules[0].id, 'ui-runtime')
    assert.ok(fs.readFileSync(path.join(tmp, 'ui-module-loader', 'registry.js'), 'utf8').includes('__uiModuleLoaderReceiveRegistry'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('loader.js skips dependent when required dependency fails to mount', async () => {
  let depMounted = false
  let childMounted = false
  const registry = {
    loaderApi: 1,
    safeMode: false,
    disabledModules: [],
    modules: [
      { id: 'base-rt', pluginKey: 'p.base', dir: 'p.base', version: '1.0.0', loaderApi: 1, layer: 'runtime', priority: 0, requires: {}, scripts: ['base.js'], styles: [], rev: 'r1' },
      { id: 'child-feat', pluginKey: 'p.child', dir: 'p.child', version: '1.0.0', loaderApi: 1, layer: 'feature', priority: 50, requires: { 'base-rt': '^1.0.0' }, scripts: ['child.js'], styles: [], rev: 'r1' },
    ],
  }
  const { loader } = createLoaderSandbox({
    pluginsList: async () => [{ pluginKey: 'p.base', enabled: true }, { pluginKey: 'p.child', enabled: true }],
    onScript(src, sb) {
      if (src.includes('registry.js')) {
        sb.window.__uiModuleLoaderReceiveRegistry(registry)
      } else if (src.includes('base.js')) {
        sb.window.UIModuleLoader.register({
          id: 'base-rt',
          mount() { depMounted = true; throw new Error('boom') },
        })
      } else if (src.includes('child.js')) {
        sb.window.UIModuleLoader.register({
          id: 'child-feat',
          mount() { childMounted = true },
        })
      }
      return true
    },
  })

  await new Promise((r) => setTimeout(r, 20))
  await loader.sync()
  const info = loader.inspect()
  assert.equal(depMounted, true)
  assert.equal(childMounted, false)
  assert.equal(info.active.length, 0)
  assert.equal(info.skipped.find((s) => s.id === 'child-feat')?.reason, 'dependency-not-active')
  assert.equal(info.errors.find((e) => e.id === 'child-feat')?.phase, 'dependency')
})

test('loader.js clears stale definition before reload so failed register() does not reuse old definition', async () => {
  let rev = 'r1'
  let oldMountCount = 0
  let shouldRegister = true
  const { loader } = createLoaderSandbox({
    pluginsList: async () => [{ pluginKey: 'p.demo', enabled: true }],
    onScript(src, sb) {
      if (src.includes('registry.js')) {
        sb.window.__uiModuleLoaderReceiveRegistry({
          loaderApi: 1,
          safeMode: false,
          disabledModules: [],
          modules: [
            { id: 'demo', pluginKey: 'p.demo', dir: 'p.demo', version: '1.0.0', loaderApi: 1, layer: 'feature', priority: 50, requires: {}, scripts: ['demo.js'], styles: [], rev },
          ],
        })
      } else if (src.includes('demo.js')) {
        if (shouldRegister) {
          sb.window.UIModuleLoader.register({
            id: 'demo',
            mount() { oldMountCount++ },
          })
        }
      }
      return true
    },
  })

  await new Promise((r) => setTimeout(r, 20))
  await loader.sync()
  assert.equal(oldMountCount, 1)
  assert.equal(loader.inspect().active.length, 1)

  rev = 'r2'
  shouldRegister = false
  await loader.sync()
  assert.equal(oldMountCount, 1)
  assert.equal(loader.inspect().active.length, 0)
  assert.equal(loader.inspect().errors.find((e) => e.id === 'demo')?.phase, 'register')
})

test('loader.js distinguishes empty enabled-plugins list ([]) from fetch failure (null)', async () => {
  let mode = 'empty'
  const registry = {
    loaderApi: 1,
    safeMode: false,
    disabledModules: [],
    modules: [
      { id: 'demo', pluginKey: 'p.demo', dir: 'p.demo', version: '1.0.0', loaderApi: 1, layer: 'feature', priority: 50, requires: {}, scripts: ['demo.js'], styles: [], rev: 'r1' },
    ],
  }
  const { loader } = createLoaderSandbox({
    pluginsList: async () => {
      if (mode === 'empty') return []
      throw new Error('ipc unavailable')
    },
    onScript(src, sb) {
      if (src.includes('registry.js')) {
        sb.window.__uiModuleLoaderReceiveRegistry(registry)
      } else if (src.includes('demo.js')) {
        sb.window.UIModuleLoader.register({ id: 'demo', mount() { return { ok: true } } })
      }
      return true
    },
  })

  await new Promise((r) => setTimeout(r, 20))
  await loader.sync()
  assert.equal(loader.inspect().active.length, 0)
  assert.equal(loader.inspect().skipped.find((s) => s.id === 'demo')?.reason, 'plugin-disabled')

  mode = 'throw'
  await loader.sync()
  assert.equal(loader.inspect().active.length, 0)
  assert.equal(loader.inspect().skipped[0].reason, 'plugin-state-unavailable')
})

test('reloading one module preserves same-layer stylesheet order', async () => {
  const modules = ['a','b'].map(id => ({ id, dir: id, pluginKey: id, version: '1.0.0', loaderApi: 1, layer: 'feature', priority: 50, requires: {}, scripts: [], styles: ['main.css'], rev: '1' }))
  const { loader, sandbox } = createLoaderSandbox({
    pluginsList: async () => modules.map(({pluginKey}) => ({ pluginKey, enabled: true })),
    onScript(src, sb) {
      sb.window.__uiModuleLoaderReceiveRegistry({ modules: modules.map(m => ({ ...m })) })
      return true
    },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  const order = () => sandbox.document.head.querySelectorAll().map(el => el.dataset.umlStyle)
  assert.deepEqual(order(), ['a', 'b'])
  modules[0].rev = '2'
  await loader.sync()
  assert.deepEqual(order(), ['a', 'b'])
})

test('reloads changed origin and rolls back partial styling and mount failures', async () => {
  const mod = { id: 'demo', pluginKey: 'a.demo', dir: 'a.demo', version: '1.0.0', loaderApi: 1, layer: 'feature', priority: 10, requires: {}, scripts: ['demo.js'], styles: ['demo.css'], rev: 'same' }
  let mounts = 0, cleaned = 0
  const { loader, sandbox } = createLoaderSandbox({
    pluginsList: async () => [{ pluginKey: mod.pluginKey, enabled: true }],
    onScript(src, sb) {
      if (src.includes('registry.js')) sb.window.__uiModuleLoaderReceiveRegistry({ modules: [{ ...mod }] })
      else sb.window.UIModuleLoader.register({ id: mod.id, mount() {
        mounts++
        if (mounts === 3) throw new Error('test')
      }, unmount() { cleaned++ } })
      return true
    }
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  mod.pluginKey = mod.dir = 'b.demo'
  await loader.sync()
  assert.equal(loader.inspect().active[0].pluginKey, 'b.demo')
  assert.equal(cleaned, 1)
  mod.styles = ['demo.css', 'broken.css']
  await loader.sync()
  assert.equal(loader.inspect().active.length, 0)
  assert.equal(sandbox.document.head.querySelectorAll().length, 0)
  mod.styles = ['demo.css']
  await loader.sync()
  assert.equal(cleaned, 3)
  assert.equal(loader.inspect().active.length, 0)
  assert.equal(sandbox.document.head.querySelectorAll().length, 0)
})

test('activate/deactivate closes fs.watch, clears pending timer, and disposes subscriptions without duplication', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oul-lifecycle-'))
  const origOrcaDir = process.env.ORCA_APP_DIR
  const origWatch = fs.watch
  t.after(() => {
    deactivate()
    fs.watch = origWatch
    if (origOrcaDir === undefined) delete process.env.ORCA_APP_DIR
    else process.env.ORCA_APP_DIR = origOrcaDir
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const rendererDir = path.join(tmp, 'resources', 'app.asar.unpacked', 'out', 'renderer')
  fs.mkdirSync(rendererDir, { recursive: true })
  const idx = path.join(rendererDir, 'index.html')
  const sample = [
    '<!doctype html>', '<html>', '  <head>',
    ...Array.from({ length: 25 }, (_, i) => `    <link rel="modulepreload" href="./assets/c${i}.js">`),
    '  </head>', '  <body><div id="root"></div></body>', '</html>',
  ].join('\n')
  fs.writeFileSync(idx, Buffer.from(sample, 'utf8'))
  process.env.ORCA_APP_DIR = tmp

  const watchers = []
  fs.watch = (_dir, _opts, listener) => {
    const entry = { closed: 0, listener, close() { this.closed++ } }
    watchers.push(entry)
    return entry
  }

  let settingsReadCount = 0
  let unsubSettings = 0
  let unsubEvents = 0
  let unsubCommands = 0
  const mockOrca = {
    settings: {
      async get() { settingsReadCount++; return undefined },
      onDidChange() { return () => { unsubSettings++ } },
    },
    events: {
      on() { return { dispose() { unsubEvents++ } } },
    },
    commands: {
      register() { return { dispose() { unsubCommands++ } } },
    },
    window: { showInformationMessage() {} },
  }

  await activate(mockOrca)
  assert.equal(watchers.length, 1)
  const beforeWatchEvent = settingsReadCount
  watchers[0].listener('change', 'mod/module.json')
  deactivate()
  deactivate()
  assert.equal(watchers[0].closed, 1)
  assert.equal(unsubSettings, 1)
  assert.equal(unsubEvents, 1)
  assert.equal(unsubCommands, 3)

  await new Promise((r) => setTimeout(r, 320))
  assert.equal(settingsReadCount, beforeWatchEvent, 'pending debounce timer must not fire after deactivate')

  // Re-activating closes any prior watcher automatically
  await activate(mockOrca)
  assert.equal(watchers.length, 2)
  await activate(mockOrca)
  assert.equal(watchers.length, 3)
  assert.equal(watchers[1].closed, 1)
  deactivate()
  assert.equal(watchers[2].closed, 1)
})

test('resolveOrder records circular dependency once without overwriting reason, and sync queues re-entrant calls', async () => {
  const { loader: { resolveOrder } } = createLoaderSandbox({})
  const { ordered, skipped } = resolveOrder([
    { id: 'mod-a', version: '1.0.0', layer: 'feature', priority: 10, requires: { 'mod-b': '^1.0.0' } },
    { id: 'mod-b', version: '1.0.0', layer: 'feature', priority: 20, requires: { 'mod-a': '^1.0.0' } },
  ])
  assert.equal(ordered.length, 0)
  assert.equal(skipped.length, 2)
  assert.equal(skipped.find((s) => s.id === 'mod-a')?.reason, 'circular-dependency')
  assert.equal(skipped.find((s) => s.id === 'mod-b')?.reason, 'dependency-skipped')

  let listCalls = 0
  let releaseFirstList = null
  const { loader } = createLoaderSandbox({
    pluginsList: () => {
      listCalls++
      if (listCalls === 1) {
        return new Promise((resolve) => { releaseFirstList = () => resolve([]) })
      }
      return Promise.resolve([])
    },
    onScript: (src, sb) => {
      if (src.includes('registry.js')) {
        sb.window.__uiModuleLoaderReceiveRegistry({
          loaderApi: 1, safeMode: false, disabledModules: [], modules: [],
        })
      }
      return true
    },
  })
  // Wait for initial start() sync to enter pluginsList
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(listCalls, 1)
  // Trigger a re-entrant sync while the first is in flight
  const second = loader.sync()
  releaseFirstList()
  await second
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(listCalls, 2)
})

test('commands return user-facing strings and restore-orca closes watcher before removing sharedDir', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oul-cmd-'))
  const origOrcaDir = process.env.ORCA_APP_DIR
  const origWatch = fs.watch
  t.after(() => {
    deactivate()
    fs.watch = origWatch
    if (origOrcaDir === undefined) delete process.env.ORCA_APP_DIR
    else process.env.ORCA_APP_DIR = origOrcaDir
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const rendererDir = path.join(tmp, 'resources', 'app.asar.unpacked', 'out', 'renderer')
  fs.mkdirSync(rendererDir, { recursive: true })
  const idx = path.join(rendererDir, 'index.html')
  const sample = [
    '<!doctype html>', '<html>', '  <head>',
    ...Array.from({ length: 25 }, (_, i) => `    <link rel="modulepreload" href="./assets/c${i}.js">`),
    '  </head>', '  <body><div id="root"></div></body>', '</html>',
  ].join('\n')
  fs.writeFileSync(idx, Buffer.from(sample, 'utf8'))
  process.env.ORCA_APP_DIR = tmp

  const watchers = []
  fs.watch = (_dir, _opts, listener) => {
    const entry = { closed: 0, listener, close() { this.closed++ } }
    watchers.push(entry)
    return entry
  }

  let safeModeVal = false
  const handlers = new Map()
  const mockOrca = {
    log() {},
    settings: {
      async get(key) { return key === 'safeMode' ? safeModeVal : undefined },
      async set(key, val) { if (key === 'safeMode') safeModeVal = val },
      onDidChange() { return () => {} },
    },
    events: { on() { return { dispose() {} } } },
    commands: {
      register(id, fn) { handlers.set(id, fn); return { dispose() {} } },
    },
  }

  await activate(mockOrca)
  const rebuildMsg = await handlers.get('rebuild-registry')()
  assert.equal(typeof rebuildMsg, 'string')
  assert.match(rebuildMsg, /再構築/)

  const toggleMsg = await handlers.get('toggle-safe-mode')()
  assert.equal(typeof toggleMsg, 'string')
  assert.match(toggleMsg, /セーフモードを有効/)

  // Queue a watcher debounce timer right before restore-orca
  watchers[0].listener('change', 'mod/module.json')
  const restoreMsg = await handlers.get('restore-orca')()
  assert.equal(typeof restoreMsg, 'string')
  assert.match(restoreMsg, /元に戻しました/)
  assert.equal(watchers[0].closed, 1)
  assert.equal(fs.existsSync(sharedDir(tmp)), false)

  await new Promise((r) => setTimeout(r, 320))
  assert.equal(fs.existsSync(sharedDir(tmp)), false, 'watcher must not recreate ui-module-loader after restore-orca')
})

test('regression: fs.watch error stops watcher safely and failed multi-script load does not call unmount before mount', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oul-err-'))
  const origOrcaDir = process.env.ORCA_APP_DIR
  const origWatch = fs.watch
  t.after(() => {
    deactivate()
    fs.watch = origWatch
    if (origOrcaDir === undefined) delete process.env.ORCA_APP_DIR
    else process.env.ORCA_APP_DIR = origOrcaDir
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const rendererDir = path.join(tmp, 'resources', 'app.asar.unpacked', 'out', 'renderer')
  fs.mkdirSync(rendererDir, { recursive: true })
  const idx = path.join(rendererDir, 'index.html')
  const sample = [
    '<!doctype html>', '<html>', '  <head>',
    ...Array.from({ length: 25 }, (_, i) => `    <link rel="modulepreload" href="./assets/c${i}.js">`),
    '  </head>', '  <body><div id="root"></div></body>', '</html>',
  ].join('\n')
  fs.writeFileSync(idx, Buffer.from(sample, 'utf8'))
  process.env.ORCA_APP_DIR = tmp

  let watcherErrHandler = null
  let watcherClosed = 0
  fs.watch = () => ({
    on(ev, fn) { if (ev === 'error') watcherErrHandler = fn },
    close() { watcherClosed++ },
  })
  const origConsoleError = console.error
  console.error = () => {}
  t.after(() => { console.error = origConsoleError })

  await activate({
    settings: { async get() { return undefined }, onDidChange() { return () => {} } },
    events: { on() { return { dispose() {} } } },
    commands: { register() { return { dispose() {} } } },
    log() {},
  })
  assert.equal(typeof watcherErrHandler, 'function')
  watcherErrHandler(new Error('ENOENT'))
  assert.equal(watcherClosed, 1)

  let unmountCalls = 0
  const { loader, sandbox } = createLoaderSandbox({
    pluginsList: async () => [{ pluginKey: 'p.multi', enabled: true }],
    onScript(src, sb) {
      if (src.includes('registry.js')) {
        sb.window.__uiModuleLoaderReceiveRegistry({
          loaderApi: 1,
          safeMode: false,
          disabledModules: [],
          modules: [
            { id: 'multi', pluginKey: 'p.multi', dir: 'p.multi', version: '1.0.0', loaderApi: 1, layer: 'feature', priority: 50, requires: {}, scripts: ['a.js', 'b.js'], styles: ['a.css'], rev: 'r1' },
          ],
        })
        return true
      }
      if (src.includes('a.js')) {
        sb.window.UIModuleLoader.register({ id: 'multi', mount() {}, unmount() { unmountCalls++ } })
        return true
      }
      if (src.includes('b.js')) return false
      return true
    },
  })
  await new Promise((r) => setTimeout(r, 20))
  await loader.sync()
  assert.equal(unmountCalls, 0, 'unmount must not be called when mount was never invoked')
  assert.equal(loader.inspect().active.length, 0)
  assert.equal(loader.inspect().errors.find((e) => e.id === 'multi')?.phase, 'load-script')
  assert.equal(sandbox.document.head.querySelectorAll().length, 0)
})

test('regression: skips unsupported or non-numeric/missing loaderApi and needsReconsent plugins while keeping valid modules', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oul-api-'))
  try {
    const cases = [
      ['p.zero', { id: 'zero', pluginKey: 'p.zero', version: '1.0.0', loaderApi: 0 }],
      ['p.missing', { id: 'missing', pluginKey: 'p.missing', version: '1.0.0' }],
      ['p.str', { id: 'str', pluginKey: 'p.str', version: '1.0.0', loaderApi: '1' }],
      ['p.null', { id: 'nullapi', pluginKey: 'p.null', version: '1.0.0', loaderApi: null }],
    ]
    for (const [dirName, meta] of cases) {
      const modDir = path.join(tmp, 'ui-module-loader', 'modules', dirName)
      fs.mkdirSync(modDir, { recursive: true })
      fs.writeFileSync(path.join(modDir, 'module.json'), JSON.stringify({
        ...meta, layer: 'feature', priority: 50, scripts: [], styles: [], rev: 'r1',
      }))
    }
    const reg = rebuildRegistry(tmp)
    assert.strictEqual(reg.modules.find((m) => m.id === 'zero')?.loaderApi, 0)
    assert.strictEqual(reg.modules.find((m) => m.id === 'missing')?.loaderApi, undefined)
    assert.strictEqual(reg.modules.find((m) => m.id === 'str')?.loaderApi, '1')
    assert.strictEqual(reg.modules.find((m) => m.id === 'nullapi')?.loaderApi, null)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  const mounted = []
  const { loader } = createLoaderSandbox({
    pluginsList: async () => [
      { pluginKey: 'p.ok', enabled: true, status: 'running', needsReconsent: false },
      { pluginKey: 'p.reconsent', enabled: true, status: 'running', needsReconsent: true },
      { pluginKey: 'p.future', enabled: true, status: 'running' },
      { pluginKey: 'p.zero', enabled: true, status: 'running' },
      { pluginKey: 'p.missing', enabled: true, status: 'running' },
      { pluginKey: 'p.str', enabled: true, status: 'running' },
      { pluginKey: 'p.null', enabled: true, status: 'running' },
    ],
    onScript(src, sb) {
      if (src.includes('registry.js')) {
        sb.window.__uiModuleLoaderReceiveRegistry({
          loaderApi: 1,
          safeMode: false,
          disabledModules: [],
          modules: [
            { id: 'ok', pluginKey: 'p.ok', dir: 'p.ok', version: '1.0.0', loaderApi: 1, layer: 'feature', priority: 10, requires: {}, scripts: ['ok.js'], styles: [], rev: 'r1' },
            { id: 'reconsent', pluginKey: 'p.reconsent', dir: 'p.reconsent', version: '1.0.0', loaderApi: 1, layer: 'feature', priority: 20, requires: {}, scripts: ['reconsent.js'], styles: [], rev: 'r1' },
            { id: 'future', pluginKey: 'p.future', dir: 'p.future', version: '1.0.0', loaderApi: 2, layer: 'feature', priority: 30, requires: {}, scripts: ['future.js'], styles: [], rev: 'r1' },
            { id: 'zero', pluginKey: 'p.zero', dir: 'p.zero', version: '1.0.0', loaderApi: 0, layer: 'feature', priority: 40, requires: {}, scripts: ['zero.js'], styles: [], rev: 'r1' },
            { id: 'missing', pluginKey: 'p.missing', dir: 'p.missing', version: '1.0.0', layer: 'feature', priority: 50, requires: {}, scripts: ['missing.js'], styles: [], rev: 'r1' },
            { id: 'str', pluginKey: 'p.str', dir: 'p.str', version: '1.0.0', loaderApi: '1', layer: 'feature', priority: 60, requires: {}, scripts: ['str.js'], styles: [], rev: 'r1' },
            { id: 'nullapi', pluginKey: 'p.null', dir: 'p.null', version: '1.0.0', loaderApi: null, layer: 'feature', priority: 70, requires: {}, scripts: ['nullapi.js'], styles: [], rev: 'r1' },
          ],
        })
        return true
      }
      const m = src.match(/\/([^/]+)\.js/)
      if (m) {
        sb.window.UIModuleLoader.register({ id: m[1], mount() { mounted.push(m[1]) } })
      }
      return true
    },
  })

  await new Promise((r) => setTimeout(r, 20))
  await loader.sync()
  const info = loader.inspect()
  assert.deepEqual(mounted, ['ok'])
  assert.deepEqual(Array.from(info.active, (m) => m.id), ['ok'])
  assert.equal(info.skipped.find((s) => s.id === 'reconsent')?.reason, 'plugin-needs-reconsent')
  for (const id of ['future', 'zero', 'missing', 'str', 'nullapi']) {
    assert.equal(info.skipped.find((s) => s.id === id)?.reason, 'loader-api-mismatch', `${id} must be rejected`)
  }
})

test('publishAssets rejects invalid asset names and removes stale assets on update', async () => {
  const { publishAssets } = await import('../ui-module-publisher.mjs')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uml-pub-'))
  try {
    const src = path.join(tmp, 'src')
    const orcaDir = path.join(tmp, 'orca')
    fs.mkdirSync(src, { recursive: true })
    fs.writeFileSync(path.join(src, 'old.js'), 'console.log(1)\n')
    fs.writeFileSync(path.join(src, 'new.js'), 'console.log(2)\n')
    assert.throws(() => publishAssets(orcaDir, src, {
      id: 'demo', pluginKey: 'tomate045.demo', version: '1.0.0', scripts: ['../evil.js'], styles: [],
    }), /Invalid asset file name/)

    publishAssets(orcaDir, src, {
      id: 'demo', pluginKey: 'tomate045.demo', version: '1.0.0', scripts: ['old.js'], styles: [],
    })
    const modDir = path.join(orcaDir, 'ui-module-loader', 'modules', 'tomate045.demo')
    assert.ok(fs.existsSync(path.join(modDir, 'old.js')))

    publishAssets(orcaDir, src, {
      id: 'demo', pluginKey: 'tomate045.demo', version: '1.1.0', scripts: ['new.js'], styles: [],
    })
    assert.ok(fs.existsSync(path.join(modDir, 'new.js')))
    assert.equal(fs.existsSync(path.join(modDir, 'old.js')), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('audit regressions: backup-missing detection, duplicate-id skip, and empty semver range rejection', async () => {
  const { ensurePatched } = await import('../main.mjs')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uml-audit-'))
  try {
    const html = path.join(tmp, 'index.html')
    fs.writeFileSync(html, '<html><head></head><body><script data-uml="1" src="../../../../ui-module-loader/loader.js"></script></body></html>')
    assert.equal(ensurePatched(html), 'backup-missing')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  const mounted = []
  const { loader } = createLoaderSandbox({
    pluginsList: async () => [
      { pluginKey: 'p1', enabled: true, status: 'running' },
      { pluginKey: 'p2', enabled: true, status: 'running' },
      { pluginKey: 'p3', enabled: true, status: 'running' },
    ],
    onScript(src, sb) {
      if (src.includes('registry.js')) {
        sb.window.__uiModuleLoaderReceiveRegistry({
          loaderApi: 1,
          safeMode: false,
          disabledModules: [],
          modules: [
            { id: 'dup', pluginKey: 'p1', dir: 'p1', version: '1.0.0', loaderApi: 1, layer: 'feature', priority: 10, requires: {}, scripts: ['a.js'], styles: [], rev: 'r1' },
            { id: 'dup', pluginKey: 'p2', dir: 'p2', version: '1.0.0', loaderApi: 1, layer: 'feature', priority: 20, requires: {}, scripts: ['b.js'], styles: [], rev: 'r1' },
            { id: 'bad-req', pluginKey: 'p3', dir: 'p3', version: '1.0.0', loaderApi: 1, layer: 'feature', priority: 30, requires: { dup: ' || ' }, scripts: ['c.js'], styles: [], rev: 'r1' },
          ],
        })
        return true
      }
      if (src.includes('a.js')) sb.window.UIModuleLoader.register({ id: 'dup', mount() { mounted.push('dup') } })
      if (src.includes('c.js')) sb.window.UIModuleLoader.register({ id: 'bad-req', mount() { mounted.push('bad-req') } })
      return true
    },
  })
  await new Promise((r) => setTimeout(r, 20))
  await loader.sync()
  const info = loader.inspect()
  assert.deepEqual(mounted, ['dup'])
  assert.equal(info.skipped.find((s) => s.id === 'dup')?.reason, 'duplicate-id')
  assert.equal(info.skipped.find((s) => s.id === 'bad-req')?.reason, 'version-mismatch')
})


