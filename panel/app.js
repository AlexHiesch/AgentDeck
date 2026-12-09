'use strict'

/**
 * OmniView panel — keeps the DOM stable while screens poll so compose never loses focus.
 * Full harness TUIs (slash commands, handoff menus) live in Orca; we open/focus there.
 */

/** @typedef {{ id: string, title: string, borderColor: string, binding: object | null }} Pane */

const state = {
  layout: null,
  store: null,
  catalog: [],
  meta: null,
  attention: {},
  screens: {},
  pollMs: 1500,
  fleetMs: 5000,
  borderPalette: [],
  maxPanes: 16,
  selectedPaneIds: new Set(),
  anchorPaneId: null,
  filter: '',
  kindFilter: 'all',
  hostFilter: 'all',
  liveFleet: true,
  lastFleetAt: null,
  busy: false,
  error: null,
  drag: null,
  /** True when local layout edits are ahead of storage. */
  dirty: false,
  sessionBusy: false,
  wiredGrid: false,
  sessionsWired: false,
  /** Manual text zoom percent (50–160). Combined with auto density for large grids. */
  textZoom: 100,
  /** terminalId → { fingerprint, changedAt, quietAt } for activity signals */
  activity: {},
  /** paneId → prior compose lines (newest last) */
  composeHistory: {},
  /** paneId → index while browsing history (-1 = drafting) */
  composeHistIdx: {},
  /** paneId → draft text saved while browsing history */
  composeDraft: {},
  /** sessionId → last known full layout for instant tab switches */
  sessionLayouts: {}
}

let pollTimer = null
let fleetTimer = null
let persistTimer = null
let persistChain = Promise.resolve()
let sessionOpChain = Promise.resolve()
let unsubs = []
/** @type {null | { resolve: (v: any) => void, reject: (e: any) => void, mode: string }} */
let modalWaiter = null

const el = {
  status: document.getElementById('status'),
  grid: document.getElementById('grid'),
  railList: document.getElementById('rail-list'),
  filter: document.getElementById('filter'),
  sessionTabs: document.getElementById('session-tabs'),
  sessionBusy: document.getElementById('session-busy'),
  colorPop: document.getElementById('color-pop'),
  ctxMenu: document.getElementById('ctx-menu'),
  fleetMeta: document.getElementById('fleet-meta'),
  liveToggle: document.getElementById('live-toggle'),
  modal: document.getElementById('session-modal'),
  modalTitle: document.getElementById('session-modal-title'),
  modalBody: document.getElementById('session-modal-body'),
  modalFieldWrap: document.getElementById('session-modal-field-wrap'),
  modalInput: document.getElementById('session-modal-input'),
  modalOk: document.getElementById('session-modal-ok'),
  modalCancel: document.getElementById('session-modal-cancel')
}

boot()

async function boot() {
  if (!window.orca) {
    el.status.textContent = 'Open this panel inside Orca.'
    el.status.classList.add('warn')
    return
  }

  wireChrome()
  try {
    const snapshot = await request('omni.getState')
    applySnapshot(snapshot)
    render(true)
    startPolling()
    startFleetSync()
  } catch (error) {
    state.error = formatError(error)
    render(true)
  }

  unsubs.push(orca.on('theme', () => updateStatus()))

  if (orca.plugin?.on) {
    unsubs.push(
      orca.plugin.on('omni.catalog', (payload) => {
        state.catalog = payload.catalog || []
        state.meta = payload.meta || state.meta
        state.lastFleetAt = payload.at || Date.now()
        // Never let a fleet broadcast clobber an unsaved bind / layout edit.
        if (!state.dirty) {
          if (payload.layout) state.layout = payload.layout
          if (payload.store) state.store = payload.store
        } else if (payload.store) {
          // Keep session chip metadata fresh, but not the active board.
          state.store = {
            ...payload.store,
            activeSessionId: state.store?.activeSessionId || payload.store.activeSessionId
          }
        }
        syncBindingsFromCatalog()
        renderSessions()
        renderRail()
        patchPaneChrome()
        updateStatus()
      })
    )
    unsubs.push(
      orca.plugin.on('omni.attention', (payload) => {
        if (!payload?.paneKey) return
        state.attention[payload.paneKey] = payload
        if (payload.terminalId) state.attention[`term:${payload.terminalId}`] = payload
        patchPaneChrome()
        updateStatus()
      })
    )
  }

  window.addEventListener('beforeunload', () => {
    for (const u of unsubs) {
      try {
        u?.dispose?.()
      } catch {
        /* ignore */
      }
    }
    stopPolling()
    stopFleetSync()
  })
}

function wireChrome() {
  document.querySelectorAll('[data-grid]').forEach((button) => {
    button.addEventListener('click', async () => {
      const [cols, rows] = button.getAttribute('data-grid').split('x').map(Number)
      await applyGrid(cols, rows)
    })
  })

  document.getElementById('add-pane')?.addEventListener('click', async () => {
    try {
      await flushPersist()
      const result = await request('omni.addPane')
      applySessionResult(result)
      state.dirty = false
      render(true)
      await refreshScreens({ remount: false })
    } catch (error) {
      state.error = formatError(error)
      updateStatus()
    }
  })

  document.getElementById('remove-pane')?.addEventListener('click', async () => {
    const id =
      [...state.selectedPaneIds][0] ||
      state.layout?.panes[state.layout.panes.length - 1]?.id
    try {
      await flushPersist()
      const result = await request('omni.removePane', { id })
      applySessionResult(result)
      state.dirty = false
      state.selectedPaneIds.delete(id)
      render(true)
      await refreshScreens({ remount: false })
    } catch (error) {
      state.error = formatError(error)
      updateStatus()
    }
  })

  document.getElementById('refresh')?.addEventListener('click', () => refreshFleet(true))

  document.getElementById('color-selected')?.addEventListener('click', () => {
    if (state.selectedPaneIds.size === 0) {
      state.error = 'Select panes first (click, shift-click, or checkboxes)'
      updateStatus()
      return
    }
    // Anchor near the selection (not the top toolbar), so row 3 panes don't
    // open a picker that looks like it belongs to row 1.
    const ids = [...state.selectedPaneIds]
    const anchor =
      selectionColorAnchor(ids) || document.getElementById('color-selected')
    showColorPop(ids, anchor)
  })

  wireSessionChrome()
  wireSessionModal()
  wireZoomChrome()

  el.filter?.addEventListener('input', () => {
    state.filter = el.filter.value.trim().toLowerCase()
    renderRail()
  })

  document.querySelectorAll('[data-kind-filter]').forEach((button) => {
    button.addEventListener('click', () => {
      state.kindFilter = button.getAttribute('data-kind-filter') || 'all'
      document.querySelectorAll('[data-kind-filter]').forEach((b) => {
        b.classList.toggle('active', b === button)
      })
      renderRail()
    })
  })

  document.querySelectorAll('[data-host-filter]').forEach((button) => {
    button.addEventListener('click', () => {
      state.hostFilter = button.getAttribute('data-host-filter') || 'all'
      document.querySelectorAll('[data-host-filter]').forEach((b) => {
        b.classList.toggle('active', b === button)
      })
      renderRail()
    })
  })

  el.liveToggle?.addEventListener('change', () => {
    state.liveFleet = Boolean(el.liveToggle.checked)
    if (state.liveFleet) startFleetSync()
    else stopFleetSync()
    updateStatus()
  })

  document.addEventListener('click', (event) => {
    if (!el.colorPop.contains(event.target) && !event.target.closest?.('.swatch, #color-selected')) {
      hideColorPop()
    }
    if (!el.ctxMenu.contains(event.target)) hideCtxMenu()
  })

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (!el.modal?.classList.contains('hidden')) {
        closeSessionModal(null)
        return
      }
      hideColorPop()
      hideCtxMenu()
    }
  })

  el.ctxMenu?.addEventListener('click', onCtxMenuClick)
}

function wireSessionChrome() {
  document.getElementById('session-new')?.addEventListener('click', () => {
    void runSessionOp(async () => {
      const name = await askSessionName({
        title: 'New session',
        body: 'Creates a fresh empty board. Your other sessions keep their bindings.',
        initial: suggestSessionName(),
        okLabel: 'Create'
      })
      if (name == null) return
      const result = await request('omni.createSession', {
        name: name.trim() || undefined
      })
      applySessionResult(result)
      state.dirty = false
      state.selectedPaneIds.clear()
      pruneScreensToLayout()
      render(true)
      void refreshScreens({ remount: false })
    })
  })

  document.getElementById('session-dup')?.addEventListener('click', () => {
    void runSessionOp(async () => {
      const result = await request('omni.duplicateSession', {
        id: activeSessionId()
      })
      applySessionResult(result)
      state.dirty = false
      state.selectedPaneIds.clear()
      pruneScreensToLayout()
      render(true)
      void refreshScreens({ remount: false })
    })
  })

  document.getElementById('session-rename')?.addEventListener('click', () => {
    void runSessionOp(async () => {
      const current = activeSessionName()
      const name = await askSessionName({
        title: 'Rename session',
        body: 'Only renames this board — panes and bindings stay as they are.',
        initial: current,
        okLabel: 'Rename'
      })
      if (name == null) return
      const trimmed = name.trim()
      if (!trimmed || trimmed === current) return
      const result = await request('omni.renameSession', {
        id: activeSessionId(),
        name: trimmed
      })
      applySessionResult(result)
      state.dirty = false
      renderSessions()
      updateStatus()
    })
  })

  document.getElementById('session-delete')?.addEventListener('click', () => {
    void runSessionOp(async () => {
      const id = activeSessionId()
      if (!id) return
      if ((state.store?.sessions || state.layout?.sessions || []).length <= 1) {
        state.error = 'Keep at least one session'
        updateStatus()
        return
      }
      const ok = await askSessionConfirm({
        title: 'Delete session?',
        body: `Delete “${activeSessionName()}”? Bindings in other sessions are untouched.`,
        okLabel: 'Delete'
      })
      if (!ok) return
      const result = await request('omni.deleteSession', { id })
      applySessionResult(result)
      state.dirty = false
      state.selectedPaneIds.clear()
      pruneScreensToLayout()
      render(true)
      void refreshScreens({ remount: false })
    })
  })
}

function wireSessionModal() {
  el.modalCancel?.addEventListener('click', () => closeSessionModal(null))
  el.modalOk?.addEventListener('click', () => submitSessionModal())
  el.modalInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      submitSessionModal()
    }
  })
  el.modal?.addEventListener('click', (event) => {
    if (event.target === el.modal) closeSessionModal(null)
  })
}

function activeSessionId() {
  return state.store?.activeSessionId || state.layout?.activeSessionId || null
}

function activeSessionName() {
  const id = activeSessionId()
  const sessions = state.store?.sessions || state.layout?.sessions || []
  return sessions.find((s) => s.id === id)?.name || 'Session'
}

function setSessionBusy(busy) {
  state.sessionBusy = busy
  if (el.sessionBusy) el.sessionBusy.classList.toggle('hidden', !busy)
  document.querySelectorAll('.session-actions .btn').forEach((button) => {
    button.disabled = busy
  })
}

async function runSessionOp(fn) {
  const run = sessionOpChain.then(async () => {
    setSessionBusy(true)
    try {
      await flushPersist()
      await fn()
      state.error = null
    } catch (error) {
      state.error = formatError(error)
      updateStatus()
    } finally {
      setSessionBusy(false)
    }
  })
  sessionOpChain = run.catch(() => {})
  await run
}

function askSessionName({ title, body, initial, okLabel }) {
  return openSessionModal({
    mode: 'prompt',
    title,
    body,
    initial: initial || '',
    okLabel: okLabel || 'OK',
    showInput: true
  })
}

function askSessionConfirm({ title, body, okLabel }) {
  return openSessionModal({
    mode: 'confirm',
    title,
    body,
    okLabel: okLabel || 'OK',
    showInput: false
  }).then((value) => value === true)
}

function openSessionModal({ mode, title, body, initial = '', okLabel = 'OK', showInput }) {
  // Orca plugin iframes throw on window.prompt/confirm — never call those APIs.
  return new Promise((resolve, reject) => {
    if (!el.modal) {
      if (mode === 'confirm') {
        resolve(true)
        return
      }
      resolve(initial || suggestSessionName())
      return
    }
    if (modalWaiter) {
      modalWaiter.resolve(null)
      modalWaiter = null
    }
    modalWaiter = { resolve, reject, mode }
    if (el.modalTitle) el.modalTitle.textContent = title
    if (el.modalBody) {
      el.modalBody.textContent = body || ''
      el.modalBody.classList.toggle('hidden', !body)
    }
    if (el.modalFieldWrap) el.modalFieldWrap.classList.toggle('hidden', !showInput)
    if (el.modalOk) el.modalOk.textContent = okLabel
    if (el.modalInput) {
      el.modalInput.value = initial
    }
    el.modal.classList.remove('hidden')
    if (showInput) {
      queueMicrotask(() => {
        el.modalInput?.focus()
        el.modalInput?.select()
      })
    } else {
      queueMicrotask(() => el.modalOk?.focus())
    }
  })
}

function submitSessionModal() {
  if (!modalWaiter) return
  if (modalWaiter.mode === 'confirm') {
    closeSessionModal(true)
    return
  }
  closeSessionModal(el.modalInput?.value ?? '')
}

function closeSessionModal(value) {
  el.modal?.classList.add('hidden')
  const waiter = modalWaiter
  modalWaiter = null
  waiter?.resolve(value)
}

function applySnapshot(snapshot) {
  state.layout = snapshot.layout
  state.store = snapshot.store || null
  rememberActiveLayout()
  state.catalog = snapshot.catalog || []
  state.meta = snapshot.meta || null
  state.attention = snapshot.attention || {}
  state.pollMs = snapshot.pollMs || 1500
  state.fleetMs = snapshot.fleetMs || 5000
  state.borderPalette = snapshot.borderPalette || []
  state.maxPanes = snapshot.maxPanes || 16
  if (snapshot.ui?.textZoom != null) {
    state.textZoom = clampZoom(snapshot.ui.textZoom)
  }
  state.error = null
  if (el.liveToggle) el.liveToggle.checked = state.liveFleet
  setPluginVersion(snapshot.version)
  applyTextZoom()
}

function setPluginVersion(version) {
  const versionEl = document.getElementById('plugin-version')
  if (!versionEl) return
  const fallback = String(versionEl.textContent || '').replace(/^v/, '').trim()
  const v = String(version || fallback || '').trim()
  if (!v || v === '…' || v === '...') return
  versionEl.textContent = v.startsWith('v') ? v : `v${v}`
  versionEl.title = `OmniView plugin ${versionEl.textContent}`
}

function rememberActiveLayout() {
  const id = activeSessionId()
  if (!id || !state.layout) return
  state.sessionLayouts[id] = cloneLayout(state.layout)
}

function cloneLayout(layout) {
  return JSON.parse(JSON.stringify(layout))
}

function pruneScreensToLayout() {
  const keep = new Set(
    (state.layout?.panes || []).map((p) => p.binding?.terminalId).filter(Boolean)
  )
  const next = {}
  for (const [id, screen] of Object.entries(state.screens || {})) {
    if (keep.has(id)) next[id] = screen
  }
  state.screens = next
}

function wireZoomChrome() {
  document.getElementById('zoom-out')?.addEventListener('click', () => bumpTextZoom(-10))
  document.getElementById('zoom-in')?.addEventListener('click', () => bumpTextZoom(10))
  document.getElementById('zoom-reset')?.addEventListener('click', () => {
    state.textZoom = 100
    applyTextZoom()
    void persistUiPrefs()
  })
  document.addEventListener('keydown', (event) => {
    if (!(event.metaKey || event.ctrlKey)) return
    if (event.key === '=' || event.key === '+') {
      event.preventDefault()
      bumpTextZoom(10)
    } else if (event.key === '-') {
      event.preventDefault()
      bumpTextZoom(-10)
    } else if (event.key === '0') {
      event.preventDefault()
      state.textZoom = 100
      applyTextZoom()
      void persistUiPrefs()
    }
  })
}

function clampZoom(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 100
  return Math.min(160, Math.max(50, Math.round(n)))
}

function bumpTextZoom(delta) {
  state.textZoom = clampZoom(state.textZoom + delta)
  applyTextZoom()
  void persistUiPrefs()
}

function autoDensityFactor() {
  const n = state.layout?.panes?.length || 1
  if (n >= 13) return 0.78
  if (n >= 9) return 0.84
  if (n >= 5) return 0.92
  return 1
}

function applyTextZoom() {
  const zoom = (clampZoom(state.textZoom) / 100) * autoDensityFactor()
  const root = document.documentElement
  root.style.setProperty('--omni-zoom', String(zoom))
  // Keep spacing tokens in sync for any inline consumers / future chrome.
  root.style.setProperty('--omni-gap', `calc(8px * ${zoom})`)
  root.style.setProperty('--omni-pad', `calc(8px * ${zoom})`)
  root.style.setProperty('--omni-pad-sm', `calc(5px * ${zoom})`)
  root.style.setProperty('--omni-pad-xs', `calc(4px * ${zoom})`)
  document.body.classList.toggle('dense', (state.layout?.panes?.length || 0) >= 9)
  const reset = document.getElementById('zoom-reset')
  if (reset) {
    reset.title = `Layout + text ${state.textZoom}% (density ×${autoDensityFactor().toFixed(2)})`
  }
}

async function persistUiPrefs() {
  try {
    await request('omni.setUi', { textZoom: state.textZoom })
  } catch {
    /* non-fatal */
  }
}

function applySessionResult(result) {
  if (result?.layout) state.layout = result.layout
  if (result?.store) state.store = result.store
  rememberActiveLayout()
}

function render(remountGrid) {
  renderSessions()
  renderRail()
  if (remountGrid || !state.wiredGrid) remountGridDom()
  else {
    patchPaneChrome()
    patchScreens()
  }
  markGridButtons()
  applyTextZoom()
  updateStatus()
}

function renderSessions() {
  if (!el.sessionTabs) return
  const sessions = state.store?.sessions || state.layout?.sessions || []
  const active = state.store?.activeSessionId || state.layout?.activeSessionId
  if (!sessions.length) {
    el.sessionTabs.innerHTML = `<span class="hint">No sessions</span>`
    return
  }
  el.sessionTabs.innerHTML = sessions
    .map((s) => {
      const bound = s.hasBindings ? '' : ' · empty'
      const stale = s.staleCount ? ` · ${s.staleCount} stale` : ''
      return `<button type="button" class="session-tab ${
        s.id === active ? 'active' : ''
      } ${s.hasBindings ? '' : 'empty'}" data-session-id="${escapeAttr(s.id)}" title="${escapeAttr(
        `${s.name} · ${s.paneCount || s.panes?.length || 0} panes${bound}${stale}`
      )}">${escapeHtml(s.name)}${
        s.staleCount ? `<span class="stale-dot" title="${s.staleCount} stale panes"></span>` : ''
      }</button>`
    })
    .join('')
  if (!state.sessionsWired && el.sessionTabs) {
    state.sessionsWired = true
    el.sessionTabs.addEventListener('click', (event) => {
      const button = event.target.closest?.('[data-session-id]')
      if (!button || !el.sessionTabs.contains(button)) return
      const id = button.getAttribute('data-session-id')
      const current = activeSessionId()
      if (!id || id === current) return
      void runSessionOp(async () => {
        rememberActiveLayout()
        // Paint cached board immediately so the tab feels instant.
        if (state.sessionLayouts[id]) {
          state.layout = cloneLayout(state.sessionLayouts[id])
          if (state.store) state.store = { ...state.store, activeSessionId: id }
          state.selectedPaneIds.clear()
          pruneScreensToLayout()
          render(true)
          applyTextZoom()
        }
        const result = await request('omni.switchSession', { id })
        applySessionResult(result)
        state.dirty = false
        state.selectedPaneIds.clear()
        pruneScreensToLayout()
        render(true)
        applyTextZoom()
        // Screen reads are slow — never hold the session busy spinner for them.
        void refreshScreens({ remount: false })
      })
    })
  }
}

function markGridButtons() {
  const layout = state.layout
  document.querySelectorAll('[data-grid]').forEach((button) => {
    const key = `${layout?.cols || 0}x${layout?.rows || 0}`
    const fixed = layout?.mode === 'fixed'
    button.classList.toggle('active', fixed && button.getAttribute('data-grid') === key)
  })
}

function renderRail() {
  const q = state.filter
  const items = (state.catalog || []).filter((item) => {
    if (state.kindFilter !== 'all' && item.kind !== state.kindFilter) return false
    if (state.hostFilter === 'local' && item.hostKind && item.hostKind !== 'local') return false
    if (state.hostFilter === 'remote' && (!item.hostKind || item.hostKind === 'local')) return false
    if (!q) return true
    const hay = [
      item.label,
      item.projectName,
      item.workspaceName,
      item.agent,
      item.kind,
      item.branch,
      item.hostId,
      item.hostLabel,
      item.taskTitle
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return hay.includes(q)
  })

  /** @type {Map<string, object[]>} */
  const groups = new Map()
  for (const item of items) {
    const host = item.hostLabel || item.hostId || 'Local'
    const project = item.projectName || 'No project'
    const key = `${host} · ${project}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(item)
  }

  if (el.fleetMeta) {
    const m = state.meta
    el.fleetMeta.textContent = m
      ? `${m.agents || 0} agents · ${m.bots || 0} bots · ${m.terminals || 0} terms · ${m.localWorkspaces || 0} local · ${m.remoteWorkspaces || 0} remote`
      : 'Fleet'
  }

  if (groups.size === 0) {
    const remoteEmpty = state.hostFilter === 'remote'
    const botEmpty = state.kindFilter === 'bot'
    const hints = []
    if (remoteEmpty) {
      hints.push(
        'No remote surfaces yet. OmniView scans each host from <code>orca host list</code> with <code>worktree ps</code> / <code>agent list</code> (paired servers need their own route — not <code>--environment local</code>). Try Refresh fleet, or clear the Remote filter.'
      )
    }
    if (botEmpty) {
      hints.push(
        'No bots in the fleet yet. OmniView reads <code>orca bot list</code>, <code>orchestration worker-list</code>, and bot workers. If the fleet meta shows CLI errors, the plugin worker cannot see the <code>orca</code> binary — restart Orca after install, then Refresh fleet.'
      )
    }
    if (!hints.length) hints.push('No surfaces match. Refresh fleet or clear filters.')
    if (state.meta?.warnings?.length) {
      hints.push(state.meta.warnings[0])
    }
    el.railList.innerHTML = `<div class="hint empty-hint">${hints.join('<br/><br/>')}</div>`
    return
  }

  el.railList.innerHTML = [...groups.entries()]
    .map(
      ([name, surfaces]) => `<div class="group">
        <div class="group-title">${escapeHtml(name)}</div>
        ${surfaces.map(renderSurfaceCard).join('')}
      </div>`
    )
    .join('')

  el.railList.querySelectorAll('.surface').forEach((node) => {
    node.addEventListener('dragstart', onCatalogDragStart)
    node.addEventListener('dragend', onDragEnd)
    node.addEventListener('dblclick', onCatalogDoubleClick)
  })
}

function renderSurfaceCard(item) {
  const needs = item.agentState === 'blocked' || item.agentState === 'waiting'
  const agent = agentShortName(item.agent)
  const sub = [agent, item.workspaceName, item.branch, item.taskTitle]
    .filter(Boolean)
    .filter((part, i, arr) => arr.indexOf(part) === i)
    .join(' · ')
  const bindable = Boolean(item.terminalId) || (item.kind === 'bot' && Boolean(item.botAddress || item.sessionId))
  if (!bindable) return ''
  const badge = surfaceBadge(item)
  const modeHint = !item.terminalId && item.kind === 'bot' ? ' · chat bot' : ''
  return `<button class="surface" draggable="true" data-id="${escapeAttr(item.id)}" type="button" title="${escapeAttr(
    `${item.label} · ${badge.title}${modeHint}`
  )}">
    <span class="kind ${escapeAttr(badge.className)}" title="${escapeAttr(badge.title)}">${escapeHtml(
      badge.glyph
    )}</span>
    <span class="surface-meta">
      <span class="surface-label">${escapeHtml(item.label)}</span>
      <span class="surface-sub">${escapeHtml(sub || (item.kind === 'bot' ? 'bot chat' : ''))}</span>
    </span>
    ${
      needs
        ? '<span class="badge needs">needs you</span>'
        : `<span class="badge">${escapeHtml(agent || item.kind)}</span>`
    }
  </button>`
}

/** Normalize harness id for badges / identity (claude, codex, …). */
function agentShortName(agent) {
  const raw = String(agent || '').trim()
  if (!raw) return null
  const a = raw.toLowerCase()
  const known = [
    'claude',
    'codex',
    'copilot',
    'gemini',
    'cursor',
    'composer',
    'codebuddy',
    'qoder-cn',
    'qoder',
    'qwen-code',
    'opencode2',
    'opencode',
    'antigravity',
    'mimo-code',
    'prime-agent',
    'hermes',
    'devin',
    'grok',
    'kimi',
    'muse',
    'kiro',
    'droid',
    'ollama',
    'gpt'
  ]
  for (const id of known) {
    if (a === id || a.includes(id)) return id
  }
  if (a.includes('github')) return 'copilot'
  if (a.includes('openai')) return 'codex'
  return raw.split(/[\s/_-]+/)[0].slice(0, 12)
}

function agentGlyph(agent) {
  const short = agentShortName(agent)
  if (!short) return null
  const map = {
    claude: 'Cl',
    codex: 'Cx',
    copilot: 'Cp',
    gemini: 'Ge',
    cursor: 'Cu',
    gpt: 'G',
    ollama: 'Ol',
    composer: 'Co',
    codebuddy: 'Cb',
    qoder: 'Qd',
    'qoder-cn': 'Qd',
    'qwen-code': 'Qw',
    opencode: 'Oc',
    opencode2: 'Oc',
    antigravity: 'Ag',
    'mimo-code': 'Mm',
    'prime-agent': 'Pr',
    hermes: 'He',
    devin: 'Dv',
    grok: 'Gk',
    kimi: 'Km',
    muse: 'Mu',
    kiro: 'Ki',
    droid: 'Dr'
  }
  return map[short] || short.slice(0, 2).replace(/^./, (c) => c.toUpperCase())
}

function surfaceBadge(item) {
  if (item?.kind === 'bot') {
    return { glyph: 'B', className: 'bot', title: item.botAddress || item.label || 'Bot' }
  }
  // Prefer harness badge even if kind was still "terminal" before reclassify.
  const short = agentShortName(item?.agent)
  if (short || item?.kind === 'agent') {
    const glyph = agentGlyph(item?.agent) || 'A'
    return {
      glyph,
      className: short ? `agent agent-${short}` : 'agent',
      title: item?.agent || 'Agent'
    }
  }
  return { glyph: 'T', className: 'terminal', title: 'Terminal' }
}

/** Live source line — survives nickname renames. */
function paneIdentityText(binding) {
  if (!binding) return ''
  const parts = [
    agentShortName(binding.agent) ||
      (binding.kind === 'bot' ? 'bot' : binding.kind === 'terminal' ? 'term' : binding.kind),
    binding.label && binding.label !== binding.workspaceName ? binding.label : null,
    binding.workspaceName,
    binding.branch,
    binding.hostKind && binding.hostKind !== 'local'
      ? shortHost(binding.hostLabel || binding.hostId)
      : null
  ].filter(Boolean)
  // De-dupe adjacent repeats (label often equals workspaceName).
  const out = []
  for (const part of parts) {
    if (out[out.length - 1] !== part) out.push(part)
  }
  return out.join(' · ')
}

function paneDisplayTitle(pane) {
  const binding = pane?.binding
  return (
    (pane?.title && String(pane.title).trim()) ||
    binding?.label ||
    (binding ? `${binding.kind} · ${binding.workspaceName || binding.workspaceId}` : 'Pane')
  )
}

function remountGridDom() {
  const layout = state.layout
  if (!layout) {
    el.grid.innerHTML = ''
    state.wiredGrid = false
    return
  }

  const active = document.activeElement
  const activePane = active?.closest?.('[data-pane-id]')?.getAttribute('data-pane-id')
  const activeIsCompose = active?.classList?.contains('compose-input')
  const activeComposeValue = activeIsCompose ? active.value : null
  const activeTitle = active?.classList?.contains('pane-title')
  const activeTitleValue = activeTitle ? active.value : null

  el.grid.style.gridTemplateColumns = `repeat(${layout.cols}, minmax(0, 1fr))`
  el.grid.style.gridTemplateRows = `repeat(${layout.rows}, minmax(0, 1fr))`
  el.grid.innerHTML = layout.panes.map((pane) => renderPaneShell(pane)).join('')
  state.wiredGrid = true

  el.grid.querySelectorAll('.pane').forEach((node) => wirePaneNode(node))
  patchScreens()

  if (activePane) {
    const pane = el.grid.querySelector(`[data-pane-id="${cssEscape(activePane)}"]`)
    if (activeIsCompose) {
      const input = pane?.querySelector('.compose-input')
      if (input) {
        input.value = activeComposeValue ?? ''
        input.focus()
        const len = input.value.length
        input.setSelectionRange(len, len)
      }
    } else if (activeTitle) {
      const input = pane?.querySelector('.pane-title')
      if (input) {
        input.value = activeTitleValue ?? input.value
        input.focus()
      }
    }
  }
}

function renderPaneShell(pane) {
  const binding = pane.binding
  const selected = state.selectedPaneIds.has(pane.id)
  const status = paneRunStatus(pane)
  const stale = binding?.stale?.status && binding.stale.status !== 'ok' ? binding.stale : null
  const title = paneDisplayTitle(pane)
  const identity = paneIdentityText(binding)
  const badge = binding ? surfaceBadge(binding) : null
  const harness = binding?.agent || ''
  const host = binding?.hostLabel || binding?.hostId || ''
  const liveTerminal = Boolean(binding?.terminalId) && !stale
  const botChat = Boolean(binding && !binding.terminalId && binding.kind === 'bot' && binding.botAddress)
  const nicknamed =
    Boolean(pane.title && String(pane.title).trim()) &&
    pane.title.trim() !== (binding?.label || '').trim()

  return `<section class="pane ${selected ? 'selected' : ''} status-${status.key} ${
    stale ? 'stale' : ''
  }" data-pane-id="${escapeAttr(pane.id)}" style="--pane-border:${escapeAttr(pane.borderColor)}">
    <header class="pane-head" draggable="true" data-pane-id="${escapeAttr(pane.id)}">
      <input class="pane-check" type="checkbox" ${selected ? 'checked' : ''} title="Multi-select" />
      <button class="swatch" type="button" title="Border color" style="background:${escapeAttr(
        pane.borderColor
      )}"></button>
      ${
        badge
          ? `<span class="pane-badge kind ${escapeAttr(badge.className)}" title="${escapeAttr(
              badge.title
            )}">${escapeHtml(badge.glyph)}</span>`
          : ''
      }
      <div class="pane-titles">
        <input class="pane-title" value="${escapeAttr(title)}" placeholder="Nickname (source stays below)" title="${escapeAttr(
          nicknamed
            ? `Nickname “${title}” — source: ${identity || binding?.label || 'bound surface'}`
            : identity
              ? `Follows source · ${identity}`
              : 'Custom pane nickname'
        )}" />
        ${
          identity
            ? `<div class="pane-identity" title="${escapeAttr(
                `Live binding · ${identity}`
              )}">${escapeHtml(identity)}</div>`
            : ''
        }
      </div>
      <div class="pane-actions">
        ${
          binding
            ? `<span class="run-status" title="${escapeAttr(status.title)}" aria-label="${escapeAttr(
                status.title
              )}"><span class="run-dot" aria-hidden="true"></span><span class="run-text">${escapeHtml(
                status.label
              )}</span></span>`
            : ''
        }
        ${host ? `<span class="host-chip dense-hide" title="Host">${escapeHtml(shortHost(host))}</span>` : ''}
        <button class="icon-btn" type="button" data-action="focus" title="Focus terminal (keep OmniView)" ${
          liveTerminal ? '' : 'disabled'
        }>↗</button>
        <button class="icon-btn" type="button" data-action="clear" title="Clear pane">×</button>
      </div>
    </header>
    <div class="pane-body">
      ${
        stale
          ? renderStaleBody(pane, stale)
          : liveTerminal
            ? `<div class="term">
               <div class="term-bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="term-label">${escapeHtml(
                 agentShortName(harness) || binding.kind
               )}${identity ? ` · ${escapeHtml(binding.workspaceName || binding.label || '')}` : ''}</span></div>
               <pre class="screen" data-terminal-id="${escapeAttr(
                 binding.terminalId
               )}">… waiting for output</pre>
               <div class="pane-compose prompt-line">
                 <span class="prompt-glyph" aria-hidden="true">❯</span>
                 <input class="compose-input" placeholder="prompt or /command — Enter sends into the live session" />
                 <button type="button" class="btn send-btn" data-action="send">Send</button>
               </div>
               <div class="harness-hint">Typed prompts and slash commands go to the real session. Native handoff / copy-context: ↗ or right-click.</div>
             </div>`
            : botChat
              ? `<div class="term">
               <div class="term-bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="term-label">bot · ${escapeHtml(
                 binding.botAddress || binding.label || 'chat'
               )}</span></div>
               <pre class="screen" data-bot-address="${escapeAttr(
                 binding.botAddress || ''
               )}">Chat bot — no live terminal screen.
Mail goes via orchestration send to bot:${escapeHtml(binding.botAddress || '')}.
${escapeHtml(binding.taskTitle || '')}</pre>
               <div class="pane-compose prompt-line">
                 <span class="prompt-glyph" aria-hidden="true">❯</span>
                 <input class="compose-input" placeholder="message the bot (orchestration send)" />
                 <button type="button" class="btn send-btn" data-action="send">Send</button>
               </div>
               <div class="harness-hint">Chat bots have no term_ screen in OmniView; Send mails the bot. Open the bot tab in Orca for the full TUI.</div>
             </div>`
              : binding
                ? `<div class="empty">
                   <strong>Bound, waiting for a terminal</strong>
                   <span>${escapeHtml(identity || binding.label || binding.workspaceName || 'Surface')}</span>
                 </div>`
                : `<div class="empty">
               <strong>Drop a surface here</strong>
               <span>Drag an agent, bot, or terminal from the rail. Use + to add panes one by one.</span>
             </div>`
      }
    </div>
  </section>`
}

function renderStaleBody(pane, stale) {
  const candidates = Array.isArray(stale.candidates) ? stale.candidates : []
  const headline =
    stale.status === 'missing-terminal'
      ? 'Terminal closed'
      : 'Worktree / workspace closed'
  return `<div class="stale-body">
    <strong>${escapeHtml(headline)}</strong>
    <p>${escapeHtml(stale.reason || 'Binding kept in this session for reconnect.')}</p>
    <div class="stale-actions">
      <button type="button" class="btn" data-action="clear">Clear pane</button>
      ${
        candidates.length
          ? `<label class="rebind-label">Rebind
              <select data-action="rebind">
                <option value="">Choose surface…</option>
                ${candidates
                  .map(
                    (c) =>
                      `<option value="${escapeAttr(c.id)}">${escapeHtml(
                        `${c.label || c.terminalId} (${c.kind})`
                      )}</option>`
                  )
                  .join('')}
              </select>
            </label>`
          : '<span class="hint">No obvious replacement on the fleet right now.</span>'
      }
    </div>
  </div>`
}

function wirePaneNode(node) {
  const paneId = node.getAttribute('data-pane-id')

  node.addEventListener('click', (event) => {
    if (event.target.closest('button, input, .swatch, .pane-check')) return
    selectPanes(paneId, event)
  })

  node.addEventListener('contextmenu', (event) => {
    event.preventDefault()
    if (!state.selectedPaneIds.has(paneId)) {
      state.selectedPaneIds = new Set([paneId])
      state.anchorPaneId = paneId
      patchPaneChrome()
    }
    showCtxMenu(event.clientX, event.clientY, paneId)
  })

  node.addEventListener('dragover', onPaneDragOver)
  node.addEventListener('dragleave', onPaneDragLeave)
  node.addEventListener('drop', onPaneDrop)

  const head = node.querySelector('.pane-head')
  head?.addEventListener('dragstart', onPaneReorderDragStart)
  head?.addEventListener('dragend', onDragEnd)

  node.querySelector('.pane-check')?.addEventListener('click', (event) => {
    event.stopPropagation()
    togglePaneSelected(paneId)
  })

  node.querySelector('.pane-title')?.addEventListener('change', (event) => {
    // Empty / whitespace nickname → follow live binding label again.
    const next = String(event.target.value || '').trim()
    updatePane(paneId, { title: next }, { remount: false })
    // Reflect resolved display title immediately (may fall back to binding.label).
    const pane = state.layout?.panes.find((p) => p.id === paneId)
    if (pane && document.activeElement !== event.target) {
      event.target.value = paneDisplayTitle(pane)
    } else if (pane && !next) {
      event.target.value = paneDisplayTitle(pane)
    }
  })

  node.querySelector('.swatch')?.addEventListener('click', (event) => {
    event.stopPropagation()
    const ids = state.selectedPaneIds.has(paneId) ? [...state.selectedPaneIds] : [paneId]
    showColorPop(ids, event.currentTarget)
  })

    node.querySelector('[data-action="focus"]')?.addEventListener('click', (event) => {
      event.stopPropagation()
      void openInOrca(paneId, { openWorkspace: false })
    })

  node.querySelectorAll('[data-action="clear"]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation()
      event.preventDefault()
      clearPane(paneId)
    })
  })

  node.querySelector('[data-action="rebind"]')?.addEventListener('change', async (event) => {
    const surfaceId = event.target.value
    if (!surfaceId) return
    try {
      const result = await request('omni.rebindPane', { paneId, surfaceId })
      applySessionResult(result)
      remountGridDom()
      await refreshScreens({ remount: false })
    } catch (error) {
      state.error = formatError(error)
      updateStatus()
    }
  })

  const compose = node.querySelector('.compose-input')
  compose?.addEventListener('keydown', async (event) => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      if (navigateComposeHistory(paneId, compose, event.key === 'ArrowUp' ? -1 : 1)) {
        event.preventDefault()
      }
      return
    }
    if (event.key !== 'Enter' || event.shiftKey) return
    event.preventDefault()
    await sendFromCompose(paneId, compose)
  })
  // Keep focus — don't let parent click handlers steal it.
  compose?.addEventListener('mousedown', (event) => event.stopPropagation())
  compose?.addEventListener('focus', () => {
    if (!state.selectedPaneIds.has(paneId)) {
      state.selectedPaneIds = new Set([paneId])
      state.anchorPaneId = paneId
      patchPaneChrome()
    }
  })
  compose?.addEventListener('input', () => {
    // Typing while browsing history exits history mode and keeps the draft.
    if ((state.composeHistIdx[paneId] ?? -1) >= 0) {
      state.composeHistIdx[paneId] = -1
      state.composeDraft[paneId] = compose.value
    }
  })

  node.querySelector('[data-action="send"]')?.addEventListener('click', async (event) => {
    event.stopPropagation()
    const input = node.querySelector('.compose-input')
    if (input) await sendFromCompose(paneId, input)
  })
}

function pushComposeHistory(paneId, text) {
  const line = String(text || '')
  if (!line.trim()) return
  const hist = state.composeHistory[paneId] || []
  if (hist[hist.length - 1] === line) {
    state.composeHistIdx[paneId] = -1
    state.composeDraft[paneId] = ''
    return
  }
  hist.push(line)
  if (hist.length > 80) hist.splice(0, hist.length - 80)
  state.composeHistory[paneId] = hist
  state.composeHistIdx[paneId] = -1
  state.composeDraft[paneId] = ''
}

/** @returns {boolean} true when the key should be consumed */
function navigateComposeHistory(paneId, compose, direction) {
  const hist = state.composeHistory[paneId] || []
  if (!hist.length) return false
  let idx = state.composeHistIdx[paneId] ?? -1
  // Only steal Up when caret is at start (or empty), so mid-line edits still work.
  if (direction < 0 && idx < 0) {
    const atStart = compose.selectionStart === 0 && compose.selectionEnd === 0
    if (!atStart && compose.value) return false
    state.composeDraft[paneId] = compose.value
  }
  if (direction < 0) {
    if (idx < 0) idx = hist.length - 1
    else if (idx > 0) idx -= 1
    else return true
  } else {
    if (idx < 0) return false
    if (idx >= hist.length - 1) {
      state.composeHistIdx[paneId] = -1
      compose.value = state.composeDraft[paneId] || ''
      const len = compose.value.length
      compose.setSelectionRange(len, len)
      return true
    }
    idx += 1
  }
  state.composeHistIdx[paneId] = idx
  compose.value = hist[idx] || ''
  const len = compose.value.length
  compose.setSelectionRange(len, len)
  return true
}

async function sendFromCompose(paneId, compose) {
  const pane = state.layout?.panes.find((p) => p.id === paneId)
  const terminalId = pane?.binding?.terminalId
  const botAddress = pane?.binding?.botAddress
  if (!terminalId && !botAddress) return
  const text = compose.value
  if (!text) return
  pushComposeHistory(paneId, text)
  compose.value = ''
  try {
    const result = await request('omni.send', {
      terminalId: terminalId || undefined,
      botAddress: botAddress || undefined,
      hostId: pane?.binding?.hostId || undefined,
      text,
      enter: true
    })
    // Prefer the post-send screen from the worker (already coerced, no JSON envelopes).
    if (terminalId && result?.screen?.text != null) {
      state.screens[terminalId] = {
        text: normalizeScreenText(result.screen),
        source: result.screen.source || 'stream'
      }
      patchScreens()
    } else if (botAddress && result?.accepted) {
      const node = el.grid.querySelector(
        `[data-pane-id="${cssEscape(paneId)}"] .screen[data-bot-address]`
      )
      if (node) {
        node.textContent = `Sent to bot:${botAddress}\n\n${text}\n\n(chat bots have no live screen in OmniView — check the bot tab in Orca)`
      }
    }
    // Soft refresh without remounting — keep caret in this input.
    if (terminalId) setTimeout(() => refreshScreens({ remount: false }), 400)
    compose.focus()
  } catch (error) {
    state.error = formatError(error)
    updateStatus()
    compose.focus()
  }
}

function patchScreens() {
  let activityChanged = false
  for (const pane of state.layout?.panes || []) {
    const terminalId = pane.binding?.terminalId
    if (!terminalId) continue
    const node = el.grid.querySelector(
      `.screen[data-terminal-id="${cssEscape(terminalId)}"]`
    )
    if (!node) continue
    const entry = state.screens[terminalId]
    const text = normalizeScreenText(entry)
    const next = text || '… waiting for output'
    const before = state.activity[terminalId]?.fingerprint
    noteScreenActivity(terminalId, next)
    if (state.activity[terminalId]?.fingerprint !== before) activityChanged = true
    if (node.dataset.raw !== next) {
      const stick = node.scrollTop + node.clientHeight >= node.scrollHeight - 24
      node.textContent = next
      node.dataset.raw = next
      node.title = entry?.source || 'stream'
      if (stick) node.scrollTop = node.scrollHeight
    }
  }
  if (activityChanged) patchPaneChrome()
}

function patchPaneChrome() {
  for (const pane of state.layout?.panes || []) {
    const node = el.grid.querySelector(`[data-pane-id="${cssEscape(pane.id)}"]`)
    if (!node) continue
    const status = paneRunStatus(pane)
    const stale = pane.binding?.stale?.status && pane.binding.stale.status !== 'ok'
    node.classList.toggle('selected', state.selectedPaneIds.has(pane.id))
    node.classList.toggle('stale', Boolean(stale))
    for (const key of ['idle', 'ready', 'run', 'you', 'gone']) {
      node.classList.toggle(`status-${key}`, status.key === key)
    }
    // Back-compat class used by older CSS.
    node.classList.toggle('needs-you', status.key === 'you')
    node.style.setProperty('--pane-border', pane.borderColor)
    const swatch = node.querySelector('.swatch')
    if (swatch) {
      swatch.style.background = pane.borderColor
      swatch.title = `Border color ${pane.borderColor}`
    }
    const runStatus = node.querySelector('.run-status')
    if (runStatus) {
      runStatus.title = status.title
      runStatus.setAttribute('aria-label', status.title)
      const text = runStatus.querySelector('.run-text')
      if (text) text.textContent = status.label
    }
    const check = node.querySelector('.pane-check')
    if (check) check.checked = state.selectedPaneIds.has(pane.id)
    const badge = node.querySelector('.pane-badge')
    if (badge && pane.binding) {
      const next = surfaceBadge(pane.binding)
      badge.className = `pane-badge kind ${next.className}`
      badge.title = next.title
      badge.textContent = next.glyph
    }
    const identity = node.querySelector('.pane-identity')
    const identityText = paneIdentityText(pane.binding)
    if (identity) {
      identity.textContent = identityText
      identity.title = identityText ? `Live binding · ${identityText}` : ''
      identity.hidden = !identityText
    }
    const title = node.querySelector('.pane-title')
    if (title && document.activeElement !== title) {
      const expected = paneDisplayTitle(pane)
      if (title.value !== expected) title.value = expected
      const nicknamed =
        Boolean(pane.title && String(pane.title).trim()) &&
        pane.title.trim() !== (pane.binding?.label || '').trim()
      title.title = nicknamed
        ? `Nickname “${expected}” — source: ${identityText || pane.binding?.label || 'bound surface'}`
        : identityText
          ? `Follows source · ${identityText}`
          : 'Custom pane nickname'
    }
  }
}

function normalizeScreenText(entry) {
  if (!entry) return ''
  let text = entry.text
  if (text == null) return ''
  // Never pretty-print objects into the pane — unwrap instead.
  if (typeof text !== 'string') {
    text = extractReadable(text)
  }
  text = String(text || '')
  const trimmed = text.trim()
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const extracted = extractReadable(JSON.parse(trimmed))
      // Drop CLI/host envelopes entirely when unwrap yields nothing.
      text = extracted || ''
    } catch {
      if (/"ok"\s*:|"result"\s*:|"accepted"\s*:|"terminal"\s*:/.test(trimmed)) {
        text = ''
      }
    }
  }
  text = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
  return text
}

function extractReadable(value, depth = 0) {
  if (value == null || depth > 6) return ''
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        return extractReadable(JSON.parse(trimmed), depth + 1)
      } catch {
        return /"ok"\s*:|"result"\s*:|"accepted"\s*:/.test(trimmed) ? '' : value
      }
    }
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v === 'string' || typeof v === 'number')) {
      return value.map(String).join('\n')
    }
    return value.map((v) => extractReadable(v, depth + 1)).filter(Boolean).join('\n')
  }
  if (typeof value === 'object') {
    if (value.result != null) {
      const fromResult = extractReadable(value.result, depth + 1)
      if (fromResult) return fromResult
    }
    if (value.terminal != null) {
      const fromTerm = extractReadable(value.terminal, depth + 1)
      if (fromTerm) return fromTerm
    }
    if (Array.isArray(value.tail)) {
      return value.tail
        .map((line) => (typeof line === 'string' ? line : extractReadable(line, depth + 1)))
        .join('\n')
    }
    if (typeof value.tail === 'string') return value.tail
    if (Array.isArray(value.lines)) {
      return value.lines
        .map((line) => (typeof line === 'string' ? line : extractReadable(line, depth + 1)))
        .join('\n')
    }
    for (const key of ['screen', 'text', 'output', 'content', 'data', 'draft', 'preview']) {
      if (value[key] == null) continue
      if (typeof value[key] === 'string' && value[key].trim()) return value[key]
      const nested = extractReadable(value[key], depth + 1)
      if (nested) return nested
    }
    if ('accepted' in value && Object.keys(value).length <= 3) return ''
    if (value.error || value.message) return String(value.error || value.message)
  }
  return ''
}

function surfaceNeedsYou(binding) {
  if (!binding) return false
  const byTerm = state.attention[`term:${binding.terminalId}`]
  if (byTerm?.needsYou) return true
  for (const value of Object.values(state.attention)) {
    if (value?.terminalId === binding.terminalId && value.needsYou) return true
  }
  return binding.agentState === 'blocked' || binding.agentState === 'waiting'
}

/**
 * Pane run signal — combines agent.state, attention events, and screen activity.
 * ready  = idle / done / quiet terminal
 * run    = working / streaming output
 * you    = blocked / waiting for human
 * gone   = stale binding (killed / closed)
 * idle   = unbound empty pane
 */
function paneRunStatus(pane) {
  const binding = pane?.binding
  if (!binding) {
    return { key: 'idle', label: 'empty', title: 'Drop a surface here' }
  }
  if (binding.stale?.status && binding.stale.status !== 'ok') {
    return {
      key: 'gone',
      label: 'gone',
      title: binding.stale.reason || 'Session closed or missing from fleet'
    }
  }
  if (surfaceNeedsYou(binding)) {
    return { key: 'you', label: 'needs you', title: 'Agent is waiting for input' }
  }
  const agentState = String(
    attentionStateFor(binding) || binding.agentState || ''
  ).toLowerCase()
  if (
    agentState === 'working' ||
    agentState === 'running' ||
    agentState === 'active' ||
    agentState === 'busy'
  ) {
    return { key: 'run', label: 'running', title: `Agent ${agentState}` }
  }
  const activity = binding.terminalId ? state.activity[binding.terminalId] : null
  if (activity?.changedAt && Date.now() - activity.changedAt < 2500) {
    return { key: 'run', label: 'streaming', title: 'Terminal output changing' }
  }
  if (
    agentState === 'idle' ||
    agentState === 'ready' ||
    agentState === 'completed' ||
    agentState === 'done' ||
    agentState === 'success'
  ) {
    return { key: 'ready', label: 'ready', title: `Agent ${agentState}` }
  }
  if (binding.kind === 'agent' || binding.kind === 'bot') {
    return { key: 'ready', label: 'ready', title: 'No attention signal — treating as ready' }
  }
  return { key: 'ready', label: 'live', title: 'Terminal bound and quiet' }
}

function attentionStateFor(binding) {
  if (!binding?.terminalId) return null
  const byTerm = state.attention[`term:${binding.terminalId}`]
  if (byTerm?.state) return byTerm.state
  for (const value of Object.values(state.attention)) {
    if (value?.terminalId === binding.terminalId && value.state) return value.state
  }
  return null
}

function noteScreenActivity(terminalId, text) {
  if (!terminalId) return
  const fingerprint = String(text || '').slice(-800)
  const prev = state.activity[terminalId]
  if (!prev || prev.fingerprint !== fingerprint) {
    state.activity[terminalId] = {
      fingerprint,
      changedAt: Date.now()
    }
  }
}

function selectPanes(paneId, event) {
  if (event.shiftKey && state.anchorPaneId && state.layout) {
    const ids = state.layout.panes.map((p) => p.id)
    const a = ids.indexOf(state.anchorPaneId)
    const b = ids.indexOf(paneId)
    if (a >= 0 && b >= 0) {
      const [lo, hi] = a < b ? [a, b] : [b, a]
      state.selectedPaneIds = new Set(ids.slice(lo, hi + 1))
    }
  } else if (event.metaKey || event.ctrlKey) {
    const next = new Set(state.selectedPaneIds)
    if (next.has(paneId)) next.delete(paneId)
    else next.add(paneId)
    state.selectedPaneIds = next
    state.anchorPaneId = paneId
  } else {
    state.selectedPaneIds = new Set([paneId])
    state.anchorPaneId = paneId
  }
  patchPaneChrome()
}

function togglePaneSelected(paneId) {
  const next = new Set(state.selectedPaneIds)
  if (next.has(paneId)) next.delete(paneId)
  else next.add(paneId)
  state.selectedPaneIds = next
  state.anchorPaneId = paneId
  patchPaneChrome()
}

function updatePane(paneId, patch, { remount = false, persist = 'debounce' } = {}) {
  if (!state.layout) return
  state.layout = {
    ...state.layout,
    panes: state.layout.panes.map((pane) => (pane.id === paneId ? { ...pane, ...patch } : pane)),
    activePresetId: null
  }
  state.dirty = true
  if (remount || ('binding' in patch && (patch.binding === null || patch.binding))) {
    remountGridDom()
  } else {
    patchPaneChrome()
  }
  if (persist === 'flush') void flushPersist()
  else schedulePersist()
}

/** Instant clear — replace one pane DOM, persist in background, keep dirty until saved. */
function clearPane(paneId) {
  if (!state.layout) return
  const terminalId = state.layout.panes.find((p) => p.id === paneId)?.binding?.terminalId
  state.layout = {
    ...state.layout,
    panes: state.layout.panes.map((pane) =>
      pane.id === paneId ? { ...pane, binding: null, title: '' } : pane
    ),
    activePresetId: null
  }
  state.dirty = true
  if (terminalId && state.screens[terminalId]) {
    const nextScreens = { ...state.screens }
    delete nextScreens[terminalId]
    state.screens = nextScreens
  }
  if (terminalId && state.activity[terminalId]) {
    delete state.activity[terminalId]
  }
  const pane = state.layout.panes.find((p) => p.id === paneId)
  const node = el.grid.querySelector(`[data-pane-id="${cssEscape(paneId)}"]`)
  if (pane && node) {
    const wrap = document.createElement('div')
    wrap.innerHTML = renderPaneShell(pane)
    const next = wrap.firstElementChild
    node.replaceWith(next)
    wirePaneNode(next)
  } else {
    remountGridDom()
  }
  patchPaneChrome()
  updateStatus()
  // Persist ASAP; do not await — UI already cleared.
  void flushPersist()
}

function colorPanes(paneIds, color) {
  if (!state.layout || !color) return
  const set = new Set(paneIds)
  state.layout = {
    ...state.layout,
    panes: state.layout.panes.map((pane) =>
      set.has(pane.id) ? { ...pane, borderColor: color } : pane
    ),
    activePresetId: null
  }
  state.dirty = true
  // Always sync border CSS var + dedicated swatch icons for every colored pane.
  patchPaneChrome()
  schedulePersist()
}

function selectionColorAnchor(paneIds) {
  // Prefer the last selected pane that still exists in the grid (usually row 3 etc.).
  for (let i = paneIds.length - 1; i >= 0; i -= 1) {
    const swatch = el.grid.querySelector(
      `[data-pane-id="${cssEscape(paneIds[i])}"] .swatch`
    )
    if (swatch) return swatch
  }
  return null
}

async function applyGrid(cols, rows) {
  try {
    // Flush first so reshape uses the board you just bound — never a stale empty store.
    await flushPersist()
    const result = await request('omni.applyGrid', { cols, rows })
    applySessionResult(result)
    state.dirty = false
    render(true)
    await refreshScreens({ remount: false })
  } catch (error) {
    state.error = formatError(error)
    updateStatus()
  }
}

function schedulePersist() {
  clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    void flushPersist()
  }, 200)
}

async function flushPersist() {
  clearTimeout(persistTimer)
  persistTimer = null
  if (!state.layout || !state.dirty) return
  const snapshot = {
    mode: state.layout.mode,
    cols: state.layout.cols,
    rows: state.layout.rows,
    panes: state.layout.panes
  }
  const run = persistChain.then(async () => {
    try {
      const result = await request('omni.setLayout', { layout: snapshot })
      // Only apply server echo if we haven't edited again meanwhile.
      if (!state.dirty || layoutSignature(state.layout) === layoutSignature(snapshot)) {
        applySessionResult(result)
        state.dirty = false
      }
      renderSessions()
    } catch (error) {
      state.error = formatError(error)
      updateStatus()
    }
  })
  persistChain = run.catch(() => {})
  await run
}

function layoutSignature(layout) {
  if (!layout) return ''
  return JSON.stringify({
    mode: layout.mode,
    cols: layout.cols,
    rows: layout.rows,
    panes: (layout.panes || []).map((p) => ({
      id: p.id,
      title: p.title,
      borderColor: p.borderColor,
      binding: p.binding
        ? {
            terminalId: p.binding.terminalId,
            workspaceId: p.binding.workspaceId,
            kind: p.binding.kind,
            label: p.binding.label
          }
        : null
    }))
  })
}

function isBindableSurface(item) {
  if (!item) return false
  if (item.terminalId) return true
  return item.kind === 'bot' && Boolean(item.botAddress || item.sessionId)
}

function onCatalogDragStart(event) {
  const id = event.currentTarget.getAttribute('data-id')
  const item = state.catalog.find((c) => c.id === id)
  if (!isBindableSurface(item)) {
    event.preventDefault()
    return
  }
  state.drag = { type: 'catalog', item }
  event.currentTarget.classList.add('dragging')
  event.dataTransfer.effectAllowed = 'copy'
  // dataTransfer is the source of truth — dragend can clear state.drag before drop.
  event.dataTransfer.setData('text/omni-surface', id)
  event.dataTransfer.setData('text/plain', item.label || id)
}

function onPaneReorderDragStart(event) {
  const paneId = event.currentTarget.getAttribute('data-pane-id')
  state.drag = { type: 'pane', paneId }
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('text/omni-pane', paneId)
  event.dataTransfer.setData('text/plain', paneId)
}

function onDragEnd(event) {
  event.currentTarget.classList.remove('dragging')
  // Delay clear so drop (which can race after dragend in iframes) still sees state.drag.
  const ending = state.drag
  setTimeout(() => {
    if (state.drag === ending) state.drag = null
  }, 0)
  el.grid.querySelectorAll('.pane.drop-target').forEach((n) => n.classList.remove('drop-target'))
}

function onPaneDragOver(event) {
  const types = [...(event.dataTransfer?.types || [])]
  const canDrop =
    Boolean(state.drag) ||
    types.includes('text/omni-surface') ||
    types.includes('text/omni-pane') ||
    types.includes('text/plain')
  if (!canDrop) return
  event.preventDefault()
  event.currentTarget.classList.add('drop-target')
  event.dataTransfer.dropEffect =
    state.drag?.type === 'pane' || types.includes('text/omni-pane') ? 'move' : 'copy'
}

function onPaneDragLeave(event) {
  if (event.currentTarget.contains(event.relatedTarget)) return
  event.currentTarget.classList.remove('drop-target')
}

function onPaneDrop(event) {
  event.preventDefault()
  event.stopPropagation()
  event.currentTarget.classList.remove('drop-target')
  const targetId = event.currentTarget.getAttribute('data-pane-id')
  if (!targetId || !state.layout) return

  const surfaceId =
    event.dataTransfer.getData('text/omni-surface') ||
    (state.drag?.type === 'catalog' ? state.drag.item?.id : '') ||
    ''
  if (surfaceId) {
    const item =
      state.catalog.find((c) => c.id === surfaceId) ||
      (state.drag?.type === 'catalog' ? state.drag.item : null)
    if (isBindableSurface(item)) {
      bindSurfaceToPane(targetId, item)
      state.drag = null
      return
    }
  }

  const sourceId =
    event.dataTransfer.getData('text/omni-pane') ||
    (state.drag?.type === 'pane' ? state.drag.paneId : '') ||
    ''
  if (sourceId && sourceId !== targetId) shufflePanes(sourceId, targetId)
  state.drag = null
}

function onCatalogDoubleClick(event) {
  const id = event.currentTarget.getAttribute('data-id')
  const item = state.catalog.find((c) => c.id === id)
  if (!isBindableSurface(item)) {
    if (item?.workspaceId) void request('omni.openWorkspace', { workspaceId: item.workspaceId })
    return
  }
  const targetId =
    [...state.selectedPaneIds][0] ||
    state.layout?.panes.find((p) => !p.binding)?.id ||
    state.layout?.panes[0]?.id
  if (!targetId) return
  bindSurfaceToPane(targetId, item)
}

function bindSurfaceToPane(paneId, item) {
  updatePane(
    paneId,
    {
      binding: {
        workspaceId: item.workspaceId,
        terminalId: item.terminalId,
        kind: item.kind === 'workspace' ? 'terminal' : item.kind,
        label: item.label,
        projectName: item.projectName,
        workspaceName: item.workspaceName,
        hostId: item.hostId,
        hostLabel: item.hostLabel,
        hostKind: item.hostKind,
        agent: item.agent,
        agentState: item.agentState,
        branch: item.branch,
        sessionId: item.sessionId,
        taskTitle: item.taskTitle,
        botAddress: item.botAddress || null,
        stale: null
      },
      // Empty nickname → title follows live binding.label; identity line keeps agent/workspace.
      title: ''
    },
    { remount: true, persist: 'flush' }
  )
  state.selectedPaneIds = new Set([paneId])
  state.anchorPaneId = paneId
  // Visual confirmation the drop landed.
  const node = el.grid.querySelector(`[data-pane-id="${cssEscape(paneId)}"]`)
  node?.classList.add('just-bound')
  setTimeout(() => node?.classList.remove('just-bound'), 450)
  void refreshScreens({ remount: false })
}

function shufflePanes(sourceId, targetId) {
  const panes = [...state.layout.panes]
  const si = panes.findIndex((p) => p.id === sourceId)
  const ti = panes.findIndex((p) => p.id === targetId)
  if (si < 0 || ti < 0) return
  ;[panes[si], panes[ti]] = [panes[ti], panes[si]]
  state.layout = { ...state.layout, panes, activePresetId: null }
  state.dirty = true
  remountGridDom()
  void flushPersist()
}

function showColorPop(paneIds, anchor) {
  const palette = state.borderPalette.length
    ? state.borderPalette
    : ['#3d9cf0', '#2ec4b6', '#f4a261', '#e76f51', '#a78bfa', '#84cc16', '#f472b6', '#38bdf8']
  const currentColors = new Set(
    (state.layout?.panes || [])
      .filter((p) => paneIds.includes(p.id))
      .map((p) => (p.borderColor || '').toLowerCase())
  )
  const count = paneIds.length
  el.colorPop.innerHTML = `
    <div class="color-pop-label">${count === 1 ? 'Color this pane' : `Color ${count} selected panes`}</div>
    <div class="color-pop-grid">
      ${palette
        .map((color) => {
          const active = currentColors.has(String(color).toLowerCase()) ? 'active' : ''
          return `<button type="button" class="${active}" data-color="${escapeAttr(
            color
          )}" style="background:${escapeAttr(color)}" title="${escapeAttr(color)}"></button>`
        })
        .join('')}
    </div>`
  el.colorPop.classList.remove('hidden')
  placeFixedPopover(el.colorPop, anchor)
  el.colorPop.querySelectorAll('button[data-color]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      colorPanes(paneIds, button.getAttribute('data-color'))
      hideColorPop()
    })
  })
}

function placeFixedPopover(pop, anchor) {
  // Use viewport coordinates with position:fixed (absolute + client rect was
  // pinning the picker to the top/"first row" of the panel).
  const rect = anchor.getBoundingClientRect()
  pop.style.left = '0px'
  pop.style.top = '0px'
  const popRect = pop.getBoundingClientRect()
  const gap = 8
  let left = rect.left
  let top = rect.bottom + gap
  if (left + popRect.width > window.innerWidth - 8) {
    left = Math.max(8, window.innerWidth - popRect.width - 8)
  }
  if (top + popRect.height > window.innerHeight - 8) {
    top = Math.max(8, rect.top - popRect.height - gap)
  }
  if (left < 8) left = 8
  pop.style.left = `${Math.round(left)}px`
  pop.style.top = `${Math.round(top)}px`
}

function hideColorPop() {
  el.colorPop.classList.add('hidden')
  el.colorPop.innerHTML = ''
}

function showCtxMenu(x, y, paneId) {
  const pane = state.layout?.panes.find((p) => p.id === paneId)
  el.ctxMenu.dataset.paneId = paneId
  el.ctxMenu.innerHTML = `
    <button type="button" data-ctx="focus">Focus terminal (keep OmniView)</button>
    <button type="button" data-ctx="focus-open">Open workspace in Orca</button>
    <button type="button" data-ctx="copy-context" ${pane?.binding ? '' : 'disabled'}>Copy context</button>
    <button type="button" data-ctx="copy-ids" ${pane?.binding ? '' : 'disabled'}>Copy terminal / workspace ids</button>
    <hr />
    <button type="button" data-ctx="color">Color selected…</button>
    <button type="button" data-ctx="clear" ${pane?.binding ? '' : 'disabled'}>Clear binding</button>
    <button type="button" data-ctx="remove">Remove pane</button>
  `
  el.ctxMenu.classList.remove('hidden')
  el.ctxMenu.style.left = `${Math.min(x, window.innerWidth - 280)}px`
  el.ctxMenu.style.top = `${Math.min(y, window.innerHeight - 220)}px`
}

function hideCtxMenu() {
  el.ctxMenu.classList.add('hidden')
  el.ctxMenu.innerHTML = ''
}

async function onCtxMenuClick(event) {
  const action = event.target?.getAttribute?.('data-ctx')
  if (!action) return
  const paneId = el.ctxMenu.dataset.paneId
  hideCtxMenu()
  const pane = state.layout?.panes.find((p) => p.id === paneId)
  if (action === 'focus') {
    await openInOrca(paneId, { openWorkspace: false })
    return
  }
  if (action === 'focus-open') {
    await openInOrca(paneId, { openWorkspace: true })
    return
  }
  if (action === 'copy-context' && pane?.binding) {
    try {
      const { text } = await request('omni.copyContext', {
        terminalId: pane.binding.terminalId,
        workspaceId: pane.binding.workspaceId,
        hostId: pane.binding.hostId,
        label: pane.binding.label,
        kind: pane.binding.kind,
        branch: pane.binding.branch,
        projectName: pane.binding.projectName,
        workspaceName: pane.binding.workspaceName
      })
      await copyText(text)
      state.error = null
      el.status.textContent = 'Context copied'
    } catch (error) {
      state.error = formatError(error)
      updateStatus()
    }
    return
  }
  if (action === 'copy-ids' && pane?.binding) {
    await copyText(
      `terminalId: ${pane.binding.terminalId}\nworkspaceId: ${pane.binding.workspaceId}`
    )
    el.status.textContent = 'Ids copied'
    return
  }
  if (action === 'color') {
    const ids =
      state.selectedPaneIds.size > 0 ? [...state.selectedPaneIds] : paneId ? [paneId] : []
    const anchor = el.grid.querySelector(`[data-pane-id="${cssEscape(paneId)}"] .swatch`)
    if (anchor) showColorPop(ids, anchor)
    return
  }
  if (action === 'clear') {
    clearPane(paneId)
    return
  }
  if (action === 'remove') {
    try {
      const { layout } = await request('omni.removePane', { id: paneId })
      state.layout = layout
      state.selectedPaneIds.delete(paneId)
      render(true)
    } catch (error) {
      state.error = formatError(error)
      updateStatus()
    }
  }
}

async function openInOrca(paneId, { openWorkspace = false } = {}) {
  const pane = state.layout?.panes.find((p) => p.id === paneId)
  if (!pane?.binding) return
  try {
    // Soft focus keeps OmniView mounted; hard openWorkspace can hide the panel
    // for some harnesses (noticed with Copilot).
    await request('omni.focus', {
      terminalId: pane.binding.terminalId,
      workspaceId: pane.binding.workspaceId,
      openWorkspace
    })
  } catch (error) {
    state.error = formatError(error)
    updateStatus()
  }
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const ta = document.createElement('textarea')
  ta.value = text
  document.body.appendChild(ta)
  ta.select()
  document.execCommand('copy')
  ta.remove()
}

function startPolling() {
  stopPolling()
  const tick = async () => {
    await refreshScreens({ remount: false })
    pollTimer = setTimeout(tick, state.pollMs)
  }
  pollTimer = setTimeout(tick, 400)
}

function stopPolling() {
  clearTimeout(pollTimer)
  pollTimer = null
}

function startFleetSync() {
  stopFleetSync()
  if (!state.liveFleet) return
  const tick = async () => {
    await refreshFleet(false)
    fleetTimer = setTimeout(tick, Math.max(state.fleetMs || 5000, 2000))
  }
  fleetTimer = setTimeout(tick, 2000)
}

function stopFleetSync() {
  clearTimeout(fleetTimer)
  fleetTimer = null
}

async function refreshFleet(manual) {
  try {
    if (manual) await flushPersist()
    const result = await request('omni.refreshCatalog')
    state.catalog = result.catalog || []
    state.meta = result.meta || state.meta
    state.lastFleetAt = result.at || Date.now()
    if (!state.dirty) {
      applySessionResult(result)
      syncBindingsFromCatalog()
      // Remount only when stale status flipped — avoid wiping a just-bound pane.
      const before = layoutSignature(state.layout)
      remountGridDom()
      // If remount was for stale UI, signature still matches panes/bindings.
      void before
    } else {
      syncBindingsFromCatalog()
      patchPaneChrome()
    }
    renderSessions()
    renderRail()
    if (manual) state.error = null
    updateStatus()
  } catch (error) {
    state.error = formatError(error)
    updateStatus()
  }
}

async function refreshScreens({ remount = false } = {}) {
  const ids = (state.layout?.panes || []).map((p) => p.binding?.terminalId).filter(Boolean)
  if (ids.length === 0) {
    state.screens = {}
    if (remount) remountGridDom()
    else patchScreens()
    return
  }
  try {
    const result = await request('omni.readScreens', { terminalIds: ids }, 20000)
    const screens = result?.screens || result || {}
    /** @type {Record<string, { text: string, source?: string }>} */
    const normalized = {}
    for (const [id, value] of Object.entries(screens)) {
      if (value && typeof value === 'object' && 'text' in value) {
        normalized[id] = {
          text: normalizeScreenText(value),
          source: value.source
        }
      } else {
        normalized[id] = { text: normalizeScreenText({ text: value }), source: 'unknown' }
      }
    }
    state.screens = normalized
    if (remount) remountGridDom()
    else patchScreens()
    updateStatus()
  } catch (error) {
    state.error = formatError(error)
    updateStatus()
  }
}

function updateStatus() {
  const bound = (state.layout?.panes || []).filter((p) => p.binding).length
  const needs = (state.layout?.panes || []).filter(
    (p) => p.binding && surfaceNeedsYou(p.binding)
  ).length
  const sync = state.lastFleetAt
    ? `synced ${Math.max(0, Math.round((Date.now() - state.lastFleetAt) / 1000))}s ago`
    : 'not synced'
  const parts = [
    `${state.catalog.length} fleet`,
    `${bound}/${state.layout?.panes.length || 0} panes`,
    state.layout?.mode === 'flexible' ? 'flexible' : `${state.layout?.cols}×${state.layout?.rows}`,
    state.liveFleet ? `live · ${sync}` : `manual · ${sync}`
  ]
  if (state.selectedPaneIds.size > 1) parts.push(`${state.selectedPaneIds.size} selected`)
  if (needs > 0) parts.push(`${needs} need you`)
  if (state.meta?.bots != null) parts.push(`${state.meta.bots} bots`)
  if (state.meta?.remoteWorkspaces) parts.push(`${state.meta.remoteWorkspaces} remote`)
  if (state.meta?.cliOk === false) parts.push('CLI offline')
  if (state.error) parts.push(state.error)
  else if (state.meta?.warnings?.length) parts.push(state.meta.warnings[0])
  el.status.textContent = parts.join(' · ')
  el.status.classList.toggle(
    'warn',
    needs > 0 || Boolean(state.error) || state.meta?.cliOk === false || Boolean(state.meta?.warnings?.length)
  )
}

function suggestSessionName() {
  return `Session ${(state.store?.sessions || state.layout?.sessions || []).length + 1}`
}

function syncBindingsFromCatalog() {
  if (!state.layout) return
  let changed = false
  const panes = state.layout.panes.map((pane) => {
    if (!pane.binding?.terminalId) return pane
    const match = state.catalog.find((c) => c.terminalId === pane.binding.terminalId)
    if (!match) return pane
    const matchedKind = match.kind === 'workspace' ? pane.binding.kind : match.kind
    const nextKind =
      matchedKind &&
      (pane.binding.kind === 'terminal' ||
        matchedKind === 'bot' ||
        matchedKind === pane.binding.kind ||
        (pane.binding.kind === 'agent' && matchedKind === 'agent'))
        ? matchedKind
        : pane.binding.kind
    const nextBinding = {
      ...pane.binding,
      kind: nextKind,
      label: match.label || pane.binding.label,
      agent: match.agent || pane.binding.agent,
      agentState: match.agentState,
      projectName: match.projectName,
      workspaceName: match.workspaceName,
      hostId: match.hostId,
      hostLabel: match.hostLabel,
      hostKind: match.hostKind,
      branch: match.branch,
      sessionId: match.sessionId,
      taskTitle: match.taskTitle,
      // Live match clears stale — keep title/color/binding otherwise.
      stale: { status: 'ok', reason: null, candidates: [] }
    }
    if (
      nextBinding.label === pane.binding.label &&
      nextBinding.agent === pane.binding.agent &&
      nextBinding.agentState === pane.binding.agentState &&
      nextBinding.hostLabel === pane.binding.hostLabel &&
      nextBinding.kind === pane.binding.kind &&
      pane.binding.stale?.status === 'ok'
    ) {
      return pane
    }
    changed = true
    return { ...pane, binding: nextBinding }
  })
  if (changed) state.layout = { ...state.layout, panes }
}

function shortHost(host) {
  const s = String(host)
  if (s.length <= 18) return s
  return `${s.slice(0, 8)}…${s.slice(-6)}`
}

async function request(name, input, timeoutMs = 30000) {
  state.busy = true
  try {
    if (orca.plugin?.request) {
      return await orca.plugin.request(name, input || {}, { timeoutMs })
    }
    const result = await orca.host.call('plugin.request', {
      name,
      input: input || {},
      timeoutMs
    })
    return result?.output ?? result
  } finally {
    state.busy = false
  }
}

function formatError(error) {
  if (!error) return 'Unknown error'
  const code = error.code ? `${error.code}: ` : ''
  return `${code}${error.message || String(error)}`
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/'/g, '&#39;')
}

function cssEscape(value) {
  if (window.CSS?.escape) return CSS.escape(value)
  return String(value).replace(/"/g, '\\"')
}
