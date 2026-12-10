import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { satisfiesSemver, resolveLoadOrder, renderPatchedIndex, ensurePatched, restoreOrca, rebuildRegistry } from '../main.mjs'

test('satisfiesSemver handles caret, gte, exact', () => {
  assert.equal(satisfiesSemver('1.0.0', '^1.0.0'), true)
  assert.equal(satisfiesSemver('1.4.2', '^1.0.0'), true)
  assert.equal(satisfiesSemver('2.0.0', '^1.0.0'), false)
  assert.equal(satisfiesSemver('0.9.9', '^1.0.0'), false)
  assert.equal(satisfiesSemver('0.2.5', '^0.2.0'), true)
  assert.equal(satisfiesSemver('0.3.0', '^0.2.0'), false)
  assert.equal(satisfiesSemver('1.2.0', '>=1.1.0'), true)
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

test('rebuildRegistry scans modules/*/module.json and emits registry.js', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oul-reg-'))
  try {
    const modDir = path.join(tmp, 'ui-module-loader', 'modules', 'tomathinn.ui-runtime')
    fs.mkdirSync(modDir, { recursive: true })
    fs.writeFileSync(path.join(modDir, 'module.json'), JSON.stringify({
      id: 'ui-runtime', pluginKey: 'tomathinn.ui-runtime', version: '1.0.0',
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
