// UI Module Loader — minimal, resilient renderer module host
(() => {
  if (window.UIModuleLoader?.__initialized) return

  const LOADER_API = 1
  const LAYER_ORDER = { runtime: 0, theme: 20, feature: 50, override: 80 }
  const SCRIPT_SRC = document.currentScript?.src || ''
  const BASE_URL = SCRIPT_SRC ? new URL('./', SCRIPT_SRC).href : ''

  const definitions = new Map()
  const active = new Map()
  const errors = new Map()
  const errorHistory = []
  const notifiedIssues = new Set()
  const clearModuleIssues = (id) => {
    errors.delete(id)
    for (const key of [...notifiedIssues]) {
      if (key.startsWith(`uml-err:${id}:`) || key.startsWith(`uml-skip:${id}:`)) notifiedIssues.delete(key)
    }
  }
  const notifyLoaderIssue = (key, title, body) => {
    if (!key || notifiedIssues.has(key) || typeof document === 'undefined' || !document.body) return
    notifiedIssues.add(key)
    const runtimeToast = active.get('ui-runtime')?.exports?.ui?.toast
    if (typeof runtimeToast === 'function') {
      try { runtimeToast({ key, title, body, kind: 'warning', autoCloseMs: 8000 }); return } catch {}
    }
    if (typeof document.createElement !== 'function' || typeof document.body.appendChild !== 'function') return
    const escapedKey = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(key)
      : String(key).replace(/["\\]/g, (ch) => '\\' + ch)
    const existing = document.querySelector?.(`[data-uml-toast="${escapedKey}"]`)
    if (existing) return
    let host = document.querySelector?.('[data-uml-toasts]')
    if (!host) {
      host = document.createElement('div')
      host.dataset.umlToasts = ''
      host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483646;display:flex;flex-direction:column;gap:8px;max-width:360px;pointer-events:none;'
      document.body.appendChild(host)
    }
    const el = document.createElement('div')
    el.dataset.umlToast = key
    el.setAttribute('role', 'status')
    el.style.cssText = 'pointer-events:auto;padding:10px 12px;border-radius:8px;background:#1e1e22;color:#f4f4f5;border:1px solid rgba(245,158,11,.55);box-shadow:0 8px 24px rgba(0,0,0,.35);font:12px/1.45 system-ui,sans-serif;'
    const t = document.createElement('div')
    t.style.cssText = 'font-weight:600;margin-bottom:4px;color:#fbbf24;'
    t.textContent = title
    const b = document.createElement('div')
    b.style.cssText = 'opacity:.9;word-break:break-word;'
    b.textContent = body
    el.appendChild(t)
    el.appendChild(b)
    const removeToast = () => {
      try { el.remove() } catch {}
      try { if (host && host.childElementCount === 0) host.remove() } catch {}
    }
    el.addEventListener('click', removeToast)
    host.appendChild(el)
    setTimeout(removeToast, 8000)
  }
  const recordError = (id, entry) => {
    errors.set(id, entry)
    errorHistory.push({ id, ...entry })
    if (errorHistory.length > 50) errorHistory.shift()
    notifyLoaderIssue(`uml-err:${id}:${entry.phase}`, `UI Module Loader: ${id} (${entry.phase})`, entry.message || 'Module failed')
  }
  const skippedMap = new Map()

  let pendingRegistry = null
  let syncing = false
  let syncQueued = false
  let lastSafeMode = false

  window.__uiModuleLoaderReceiveRegistry = (data) => {
    pendingRegistry = data
  }

  function parseSemver(v) {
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

  function satisfiesSemver(actual, range) {
    const a = parseSemver(actual)
    if (!a) return false
    if (range === undefined || range === null) return true
    const trimmed = String(range).trim()
    if (!trimmed) return false
    if (trimmed === '*') return true
    const branches = trimmed.split(/\s*\|\|\s*/).filter(Boolean)
    if (branches.length === 0) return false
    return branches.some((branch) => {
      const parts = branch.trim().split(/\s+/).filter(Boolean)
      return parts.length > 0 && parts.every((token) => satisfiesComparator(a, token))
    })
  }

  function resolveOrder(modules) {
    const byId = new Map(modules.map((m) => [m.id, m]))
    const ordered = []
    const skipped = []
    const visiting = new Set()
    const visited = new Set()
    const failed = new Set()

    const sorted = [...byId.values()].sort((a, b) => {
      const la = LAYER_ORDER[a.layer] ?? 50
      const lb = LAYER_ORDER[b.layer] ?? 50
      if (la !== lb) return la - lb
      const pa = Number.isFinite(a.priority) ? a.priority : 50
      const pb = Number.isFinite(b.priority) ? b.priority : 50
      if (pa !== pb) return pa - pb
      return a.id.localeCompare(b.id)
    })

    function markSkipped(entry) {
      if (failed.has(entry.id)) return
      failed.add(entry.id)
      skipped.push(entry)
    }

    function visit(mod) {
      if (visited.has(mod.id)) return true
      if (failed.has(mod.id)) return false
      if (visiting.has(mod.id)) {
        markSkipped({ id: mod.id, reason: 'circular-dependency' })
        return false
      }
      visiting.add(mod.id)
      const reqs = mod.requires && typeof mod.requires === 'object' ? Object.entries(mod.requires) : []
      for (const [depId, range] of reqs) {
        const dep = byId.get(depId)
        if (!dep) {
          visiting.delete(mod.id)
          markSkipped({ id: mod.id, reason: 'missing-dependency', dependency: depId, range })
          return false
        }
        if (!satisfiesSemver(dep.version, range)) {
          visiting.delete(mod.id)
          markSkipped({ id: mod.id, reason: 'version-mismatch', dependency: depId, range, actual: dep.version })
          return false
        }
        if (!visit(dep)) {
          visiting.delete(mod.id)
          markSkipped({ id: mod.id, reason: 'dependency-skipped', dependency: depId })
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

  function loadScript(url) {
    return new Promise((resolve) => {
      const el = document.createElement('script')
      el.src = url
      const done = (ok) => {
        clearTimeout(timer)
        el.onload = el.onerror = null
        el.remove()
        resolve(ok)
      }
      const timer = setTimeout(() => done(false), 8000)
      el.onload = () => done(true)
      el.onerror = () => done(false)
      document.head.appendChild(el)
    })
  }

  function insertStyleInLayerOrder(link, layer, order) {
    const rank = LAYER_ORDER[layer] ?? 50
    const existing = [...document.head.querySelectorAll('[data-uml-style]')]
    const before = existing.find((el) => {
      const otherRank = LAYER_ORDER[el.dataset.umlLayer] ?? 50
      if (otherRank > rank) return true
      if (otherRank !== rank) return false
      const myOrder = order.get(link.dataset.umlStyle)
      const otherOrder = order.get(el.dataset.umlStyle)
      return myOrder !== undefined && otherOrder !== undefined && otherOrder > myOrder
    })
    if (before) document.head.insertBefore(link, before)
    else document.head.appendChild(link)
  }

  function loadStyle(url, modId, layer, order) {
    return new Promise((resolve) => {
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.href = url
      link.dataset.umlStyle = modId
      link.dataset.umlLayer = layer || 'feature'
      const done = (ok) => {
        clearTimeout(timer)
        link.onload = link.onerror = null
        if (!ok) link.remove()
        resolve(ok ? link : null)
      }
      const timer = setTimeout(() => done(false), 8000)
      link.onload = () => done(true)
      link.onerror = () => done(false)
      insertStyleInLayerOrder(link, layer, order)
    })
  }

  async function getPluginKeyStates() {
    const listFn = window.api?.plugins?.list
    if (typeof listFn !== 'function') return null
    try {
      const res = await listFn()
      const items = Array.isArray(res) ? res : null
      if (!items) return null
      const enabled = new Set()
      const reconsent = new Set()
      for (const p of items) {
        if (typeof p?.pluginKey !== 'string') continue
        if (p.needsReconsent === true) {
          reconsent.add(p.pluginKey)
          continue
        }
        if (p.enabled !== false && !['disabled', 'invalid', 'errored', 'pending'].includes(p.status)) {
          enabled.add(p.pluginKey)
        }
      }
      return { enabled, reconsent }
    } catch {
      return null
    }
  }

  const sameModule = (a, b) => a && ['id', 'pluginKey', 'dir', 'version', 'rev', 'layer', 'priority', 'loaderApi', 'requires', 'scripts', 'styles']
    .every(key => JSON.stringify(a[key]) === JSON.stringify(b[key]))

  async function dispose(id, def, styles) {
    try { await def?.unmount?.() } catch (err) { console.error('[UIModuleLoader] cleanup failed', id, err) }
    for (const el of styles) { try { el.remove() } catch {} }
    definitions.delete(id)
  }

  async function unmountModule(id) {
    const rec = active.get(id)
    if (!rec) return
    active.delete(id)
    await dispose(id, rec.def, rec.styleEls)
  }

  function collectDependents(changedIds, ordered) {
    const affected = new Set(changedIds)
    let added = true
    while (added) {
      added = false
      for (const mod of ordered) {
        if (affected.has(mod.id)) continue
        const reqs = mod.requires ? Object.keys(mod.requires) : []
        if (reqs.some((dep) => affected.has(dep))) {
          affected.add(mod.id)
          added = true
        }
      }
    }
    return affected
  }

  async function mountModule(meta, order) {
    const reqIds = Object.keys(meta.requires || {})
    const missingActiveDep = reqIds.find((depId) => !active.has(depId))
    if (missingActiveDep) {
      skippedMap.set(meta.id, { id: meta.id, reason: 'dependency-not-active', dependency: missingActiveDep })
      recordError(meta.id, { phase: 'dependency', message: `Required dependency ${missingActiveDep} is not active`, at: Date.now() })
      return
    }

    const modBase = `${BASE_URL}modules/${encodeURIComponent(meta.dir)}/`
    const revQ = meta.rev ? `?rev=${encodeURIComponent(meta.rev)}` : `?t=${Date.now()}`
    const styleEls = []

    for (const css of meta.styles || []) {
      const el = await loadStyle(modBase + css + revQ, meta.id, meta.layer, order)
      if (!el) {
        await dispose(meta.id, null, styleEls)
        recordError(meta.id, { phase: 'load-style', message: 'Failed to load ' + css, at: Date.now() })
        return
      }
      styleEls.push(el)
    }

    const scripts = meta.scripts || []
    if (scripts.length > 0) definitions.delete(meta.id)
    for (const js of scripts) {
      const ok = await loadScript(modBase + js + revQ)
      if (!ok) {
        await dispose(meta.id, null, styleEls)
        recordError(meta.id, { phase: 'load-script', message: `Failed to load ${js}`, at: Date.now() })
        return
      }
    }

    const def = definitions.get(meta.id)
    if (scripts.length > 0 && !def) {
      await dispose(meta.id, null, styleEls)
      recordError(meta.id, { phase: 'register', message: `Module ${meta.id} did not register`, at: Date.now() })
      return
    }

    const deps = {}
    for (const depId of reqIds) deps[depId] = active.get(depId)?.exports
    const ctx = {
      id: meta.id,
      pluginKey: meta.pluginKey,
      version: meta.version,
      baseUrl: modBase,
      deps,
      runtime: deps['ui-runtime'] || active.get('ui-runtime')?.exports || null,
      loader: window.UIModuleLoader,
    }

    const t0 = performance.now()
    let exportsVal = undefined
    try {
      if (def?.mount) exportsVal = await def.mount(ctx)
      clearModuleIssues(meta.id)
    } catch (err) {
      console.error(`[UIModuleLoader] mount failed (${meta.id}):`, err)
      recordError(meta.id, { phase: 'mount', message: err?.message || String(err), at: Date.now() })
      await dispose(meta.id, definitions.get(meta.id), styleEls)
      return
    }
    active.set(meta.id, {
      meta, def,
      exports: exportsVal,
      mountedAt: Date.now(),
      mountMs: Math.round((performance.now() - t0) * 10) / 10,
      styleEls,
    })
  }

  async function runSyncOnce() {
    pendingRegistry = null
    const ok = await loadScript(BASE_URL + 'registry.js?t=' + Date.now())
    if (!ok || !pendingRegistry) return
    const reg = pendingRegistry
    lastSafeMode = Boolean(reg.safeMode)

    if (reg.safeMode) {
      for (const id of [...active.keys()].reverse()) await unmountModule(id)
      skippedMap.clear()
      errors.clear()
      notifiedIssues.clear()
      return
    }

    const disabled = new Set(Array.isArray(reg.disabledModules) ? reg.disabledModules : [])
    const pluginStates = await getPluginKeyStates()

    skippedMap.clear()
    const seenIds = new Set()
    const candidates = (reg.modules || []).filter((m) => {
      if (seenIds.has(m.id)) {
        skippedMap.set(`${m.id}:${m.dir}`, { id: m.id, dir: m.dir, reason: 'duplicate-id' })
        return false
      }
      seenIds.add(m.id)
      if (disabled.has(m.id)) {
        clearModuleIssues(m.id)
        skippedMap.set(m.id, { id: m.id, reason: 'disabled-by-loader' })
        return false
      }
      if (m.loaderApi !== LOADER_API) {
        skippedMap.set(m.id, { id: m.id, reason: 'loader-api-mismatch', expected: LOADER_API, actual: m.loaderApi })
        notifyLoaderIssue(
          `uml-skip:${m.id}:loader-api-mismatch`,
          `UI Module Loader: ${m.id} skipped`,
          `loader-api-mismatch (expected ${LOADER_API}, got ${String(m.loaderApi)})`
        )
        return false
      }
      if (!pluginStates && !sameModule(active.get(m.id)?.meta, m)) {
        skippedMap.set(m.id, { id: m.id, reason: 'plugin-state-unavailable' })
        return false
      }
      if (pluginStates?.reconsent.has(m.pluginKey)) {
        clearModuleIssues(m.id)
        skippedMap.set(m.id, { id: m.id, reason: 'plugin-needs-reconsent' })
        return false
      }
      if (pluginStates && !pluginStates.enabled.has(m.pluginKey)) {
        clearModuleIssues(m.id)
        skippedMap.set(m.id, { id: m.id, reason: 'plugin-disabled' })
        return false
      }
      return true
    })

    const { ordered, skipped } = resolveOrder(candidates)
    for (const s of skipped) {
      skippedMap.set(s.id, s)
      if (s.reason === 'missing-dependency' || s.reason === 'version-mismatch' || s.reason === 'circular-dependency') {
        notifyLoaderIssue(
          `uml-skip:${s.id}:${s.reason}`,
          `UI Module Loader: ${s.id} skipped`,
          `${s.reason}${s.dependency ? ` (${s.dependency}${s.range ? ' ' + s.range : ''}${s.actual ? ' vs ' + s.actual : ''})` : ''}`
        )
      }
    }

    const desiredIds = new Set(ordered.map((m) => m.id))
    for (const id of [...active.keys()].reverse()) {
      if (!desiredIds.has(id)) await unmountModule(id)
    }

    const directlyChanged = []
    for (const mod of ordered) {
      const cur = active.get(mod.id)
      if (!sameModule(cur?.meta, mod)) directlyChanged.push(mod.id)
    }
    if (directlyChanged.length === 0) return

    const toReload = collectDependents(directlyChanged, ordered)
    for (const id of [...active.keys()].reverse()) {
      if (toReload.has(id)) await unmountModule(id)
    }
    const order = new Map(ordered.map((mod, i) => [mod.id, i]))
    for (const mod of ordered) {
      if (toReload.has(mod.id) && !active.has(mod.id)) await mountModule(mod, order)
    }
  }

  async function syncRegistry() {
    if (!BASE_URL) return
    if (syncing) {
      syncQueued = true
      return
    }
    syncing = true
    try {
      do {
        syncQueued = false
        await runSyncOnce()
      } while (syncQueued)
    } finally {
      syncing = false
    }
  }

  window.UIModuleLoader = {
    __initialized: true,
    apiVersion: LOADER_API,
    register(def) {
      if (!def || typeof def.id !== 'string') throw new Error('UIModuleLoader.register requires { id }')
      definitions.set(def.id, def)
    },
    getModule(id) { return active.get(id)?.exports ?? null },
    parseSemver,
    satisfiesSemver,
    resolveOrder,
    sync: syncRegistry,
    inspect() {
      return {
        apiVersion: LOADER_API,
        safeMode: lastSafeMode,
        active: [...active.entries()].map(([id, rec]) => ({
          id, pluginKey: rec.meta.pluginKey, version: rec.meta.version, layer: rec.meta.layer, rev: rec.meta.rev, mountMs: rec.mountMs,
        })),
        skipped: [...skippedMap.values()],
        errors: [...errors.entries()].map(([id, e]) => ({ id, ...e })),
        errorHistory: [...errorHistory],
        runtime: active.get('ui-runtime')?.exports?.debug?.inspect?.() || null,
      }
    },
  }

  let lastFocusSyncAt = 0
  const runSyncSafe = () => { void syncRegistry().catch((err) => console.error('[UIModuleLoader] sync failed:', err)) }
  const runFocusSync = () => {
    const now = Date.now()
    if (now - lastFocusSyncAt < 500) return
    lastFocusSyncAt = now
    runSyncSafe()
  }
  const start = () => {
    runSyncSafe()
    setInterval(() => { if (document.visibilityState === 'visible') runSyncSafe() }, 30000)
    window.addEventListener('focus', runFocusSync)
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') runFocusSync() })
    try { window.api?.plugins?.onChanged?.(() => runSyncSafe()) } catch {}
  }

  if (document.body) start()
  else document.addEventListener('DOMContentLoaded', start, { once: true })
})()
