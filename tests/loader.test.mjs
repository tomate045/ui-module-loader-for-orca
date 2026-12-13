import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import {
  parseSemver,
  satisfiesSemver,
  resolveLoadOrder,
  renderPatchedIndex,
  ensurePatched,
  restoreOrca,
  rebuildRegistry,
  sharedDir,
} from '../main.mjs'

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

test('resolveLoadOrder orders dependencies & layers and skips unmet deps', () => {
  const mods = [
    { id: 'gemini-web-mode', version: '0.2.0', layer: 'feature', priority: 50, requires: { 'ui-runtime': '^1.0.0' } },
    { id: 'broken-mod', version: '0.1.0', layer: 'feature', priority: 10, requires: { 'ui-runtime': '^2.0.0' } },
    { id: 'ui-runtime', version: '1.0.0', layer: 'runtime', priority: 0, requires: {} },
    { id: 'missing-dep', version: '0.1.0', layer: 'theme', priority: 20, requires: { nonexistent: '^1.0.0' } },
  ]
  const { ordered, skipped } = resolveLoadOrder(mods)
  assert.deepEqual(ordered.map((m) => m.id), ['ui-runtime', 'gemini-web-mode'])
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
      id: 'ui-runtime', pluginKey: 'tomate045.ui-runtime', version: '1.0.0',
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
      { id: 'base-rt', pluginKey: 'p.base', dir: 'p.base', version: '1.0.0', layer: 'runtime', priority: 0, requires: {}, scripts: ['base.js'], styles: [], rev: 'r1' },
      { id: 'child-feat', pluginKey: 'p.child', dir: 'p.child', version: '1.0.0', layer: 'feature', priority: 50, requires: { 'base-rt': '^1.0.0' }, scripts: ['child.js'], styles: [], rev: 'r1' },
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
            { id: 'demo', pluginKey: 'p.demo', dir: 'p.demo', version: '1.0.0', layer: 'feature', priority: 50, requires: {}, scripts: ['demo.js'], styles: [], rev },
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
      { id: 'demo', pluginKey: 'p.demo', dir: 'p.demo', version: '1.0.0', layer: 'feature', priority: 50, requires: {}, scripts: ['demo.js'], styles: [], rev: 'r1' },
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

test('reloads changed origin and rolls back partial styling and mount failures', async () => {
  const mod = { id: 'demo', pluginKey: 'a.demo', dir: 'a.demo', version: '1.0.0', layer: 'feature', priority: 10, requires: {}, scripts: ['demo.js'], styles: ['demo.css'], rev: 'same' }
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
