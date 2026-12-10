'use strict'

/**
 * AgentDeck panel — keeps the DOM stable while screens poll so compose never loses focus.
 * Full harness TUIs (slash commands, handoff menus) live in Orca; we open/focus there.
 */

/** @typedef {{ id: string, title: string, borderColor: string, binding: object | null }} Pane */

const COMPOSE_HISTORY_KEY = 'deck.composeHistory'
const COMPOSE_UNSENT_KEY = 'deck.composeUnsent'
const CREATE_PREFS_KEY = 'deck.createPrefs'
const SCREEN_CACHE_MAX = 64

function loadLocal(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null')
    return value && typeof value === 'object' ? value : fallback
  } catch {
    return fallback
  }
}

const saveTimers = {}
function saveLocal(key, value) {
  clearTimeout(saveTimers[key])
  saveTimers[key] = setTimeout(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value))
    } catch {
      /* storage is best effort */
    }
  }, 300)
}

const state = {
  layout: null,
  store: null,
  catalog: [],
  meta: null,
  attention: {},
  /** screenKey → { text, source, state, rev, at }; kept across session switches. */
  screens: {},
  pollMs: 1500,
  fleetMs: 15000,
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
  /** screenKey → { fingerprint, changedAt } for activity signals */
  activity: {},
  /** paneId → prior compose lines (newest last) */
  composeHistory: loadLocal(COMPOSE_HISTORY_KEY, {}),
  /** paneId → index while browsing history (-1 = drafting) */
  composeHistIdx: {},
  /** paneId → draft text saved while browsing history */
  composeDraft: {},
  /** paneId → text typed but not sent, restored when the panel is shown again */
  composeUnsent: loadLocal(COMPOSE_UNSENT_KEY, {}),
  /** sessionId → last known full layout for instant tab switches */
  sessionLayouts: {}
}

let pollTimer = null
let pollFrame = null
let fleetTimer = null
let screensInflight = false
let lastRailHtml = null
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
  fleetRoutes: document.getElementById('fleet-routes'),
  liveToggle: document.getElementById('live-toggle'),
  modal: document.getElementById('session-modal'),
  modalTitle: document.getElementById('session-modal-title'),
  modalBody: document.getElementById('session-modal-body'),
  modalFieldWrap: document.getElementById('session-modal-field-wrap'),
  modalInput: document.getElementById('session-modal-input'),
  modalOk: document.getElementById('session-modal-ok'),
  modalCancel: document.getElementById('session-modal-cancel'),
  createModal: document.getElementById('create-modal'),
  createTitle: document.getElementById('create-modal-title'),
  createBody: document.getElementById('create-modal-body'),
  createWorkspace: document.getElementById('create-workspace'),
  createAgentWrap: document.getElementById('create-agent-wrap'),
  createAgent: document.getElementById('create-agent'),
  createTitleWrap: document.getElementById('create-title-wrap'),
  createTitleInput: document.getElementById('create-title-input'),
  createPromptWrap: document.getElementById('create-prompt-wrap'),
  createPrompt: document.getElementById('create-prompt'),
  createError: document.getElementById('create-error'),
  createOk: document.getElementById('create-ok'),
  createCancel: document.getElementById('create-cancel')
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
    const snapshot = await request('deck.getState')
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
      orca.plugin.on('deck.catalog', (payload) => {
        const before = layoutSignature(state.layout)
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
        applyFleetToGrid(before)
        renderSessions()
        renderRail()
        updateStatus()
      })
    )
    unsubs.push(
      orca.plugin.on('deck.screens', (payload) => {
        ingestScreens(payload?.screens)
      })
    )
    unsubs.push(
      orca.plugin.on('deck.attention', (payload) => {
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
      const result = await request('deck.addPane')
      applySessionResult(result)
      state.dirty = false
      render(true)
      await refreshScreens()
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
      const result = await request('deck.removePane', { id })
      applySessionResult(result)
      state.dirty = false
      state.selectedPaneIds.delete(id)
      render(true)
      await refreshScreens()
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
  wireCreateModal()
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
      if (el.createModal && !el.createModal.classList.contains('hidden')) {
        closeCreateModal()
        return
      }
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
      const result = await request('deck.createSession', {
        name: name.trim() || undefined
      })
      applySessionResult(result)
      state.dirty = false
      state.selectedPaneIds.clear()
      render(true)
      void refreshScreens()
    })
  })

  document.getElementById('session-dup')?.addEventListener('click', () => {
    void runSessionOp(async () => {
      const result = await request('deck.duplicateSession', {
        id: activeSessionId()
      })
      applySessionResult(result)
      state.dirty = false
      state.selectedPaneIds.clear()
      render(true)
      void refreshScreens()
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
      const result = await request('deck.renameSession', {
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
      const result = await request('deck.deleteSession', { id })
      applySessionResult(result)
      state.dirty = false
      state.selectedPaneIds.clear()
      render(true)
      void refreshScreens()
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

let createState = { paneId: null, kind: 'terminal', workspaces: [], agents: [], busy: false }

function wireCreateModal() {
  el.createCancel?.addEventListener('click', () => closeCreateModal())
  el.createOk?.addEventListener('click', () => void submitCreateModal())
  el.createModal?.addEventListener('click', (event) => {
    if (event.target === el.createModal) closeCreateModal()
  })
  el.createWorkspace?.addEventListener('change', () => void loadCreateAgents())
  el.createPrompt?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      void submitCreateModal()
    }
  })
  el.createTitleInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void submitCreateModal()
    }
  })
}

function closeCreateModal() {
  el.createModal?.classList.add('hidden')
}

function showCreateError(message) {
  if (!el.createError) return
  el.createError.textContent = message || ''
  el.createError.classList.toggle('hidden', !message)
}

function setCreateBusy(busy) {
  createState.busy = busy
  for (const node of [el.createOk, el.createCancel, el.createWorkspace, el.createAgent, el.createTitleInput, el.createPrompt]) {
    if (node) node.disabled = busy
  }
  if (el.createOk) el.createOk.textContent = busy ? 'Working…' : createState.kind === 'agent' ? 'Start agent' : 'Create terminal'
}

function workspaceOptionLabel(workspace) {
  return [workspace.name, workspace.branch, workspace.hostKind && workspace.hostKind !== 'local' ? workspace.hostLabel : null]
    .filter(Boolean)
    .join(' · ')
}

function fillWorkspaceSelect(workspaces) {
  const prefs = loadLocal(CREATE_PREFS_KEY, {})
  const neighbor = [...(state.layout?.panes || [])]
    .reverse()
    .find((pane) => pane.binding?.workspaceId)?.binding.workspaceId
  const preferred =
    prefs.workspaceId && workspaces.some((workspace) => workspace.id === prefs.workspaceId)
      ? prefs.workspaceId
      : neighbor && workspaces.some((workspace) => workspace.id === neighbor)
        ? neighbor
        : (workspaces.find((workspace) => workspace.hostKind === 'local') || workspaces[0])?.id
  if (!el.createWorkspace) return
  el.createWorkspace.innerHTML = workspaces.length
    ? workspaces
        .map(
          (workspace) =>
            `<option value="${escapeAttr(workspace.id)}">${escapeHtml(workspaceOptionLabel(workspace))}</option>`
        )
        .join('')
    : '<option value="">No workspaces</option>'
  if (preferred) el.createWorkspace.value = preferred
}

async function openCreateModal(paneId, kind) {
  if (!el.createModal || createState.busy) return
  createState = { paneId, kind, workspaces: [], agents: [], busy: false }
  if (el.createTitle) el.createTitle.textContent = kind === 'agent' ? 'New agent' : 'New terminal'
  if (el.createBody) {
    el.createBody.textContent =
      kind === 'agent'
        ? 'Starts a harness in a workspace you already have, then binds this pane to the chat or terminal Orca opens.'
        : 'Opens a terminal in a workspace you already have and binds it to this pane.'
  }
  el.createAgentWrap?.classList.toggle('hidden', kind !== 'agent')
  el.createPromptWrap?.classList.toggle('hidden', kind !== 'agent')
  el.createTitleWrap?.classList.toggle('hidden', kind !== 'terminal')
  showCreateError('')
  if (el.createPrompt) el.createPrompt.value = ''
  if (el.createTitleInput) el.createTitleInput.value = ''
  setCreateBusy(false)
  el.createModal.classList.remove('hidden')
  setCreateBusy(true)
  try {
    const result = await request('deck.creationOptions', {})
    createState.workspaces = result?.workspaces || []
    fillWorkspaceSelect(createState.workspaces)
    if (!createState.workspaces.length) {
      showCreateError('Orca has no workspaces to put this in.')
      return
    }
    if (kind === 'agent') await loadCreateAgents()
  } catch (error) {
    showCreateError(formatError(error))
  } finally {
    setCreateBusy(false)
  }
}

async function loadCreateAgents() {
  if (createState.kind !== 'agent' || !el.createAgent) return
  const workspaceId = el.createWorkspace?.value
  if (!workspaceId) return
  setCreateBusy(true)
  try {
    const result = await request('deck.creationOptions', { workspaceId })
    createState.agents = result?.agents || []
    const prefs = loadLocal(CREATE_PREFS_KEY, {})
    const preferred =
      createState.agents.find((agent) => agent.id === prefs.agent)?.id ||
      createState.agents.find((agent) => agent.default)?.id ||
      createState.agents[0]?.id
    el.createAgent.innerHTML = createState.agents.length
      ? createState.agents
          .map(
            (agent) =>
              `<option value="${escapeAttr(agent.id)}">${escapeHtml(agent.name || agent.id)}${
                agent.default ? ' · default' : ''
              }</option>`
          )
          .join('')
      : '<option value="">No harnesses reported</option>'
    if (preferred) el.createAgent.value = preferred
    showCreateError(
      !createState.agents.length && result?.agentsError ? result.agentsError : ''
    )
  } catch (error) {
    showCreateError(formatError(error))
  } finally {
    setCreateBusy(false)
  }
}

async function submitCreateModal() {
  if (createState.busy) return
  const workspaceId = el.createWorkspace?.value || ''
  if (!workspaceId) {
    showCreateError('Choose a workspace.')
    return
  }
  const kind = createState.kind
  const agent = kind === 'agent' ? el.createAgent?.value || '' : ''
  if (kind === 'agent' && !agent) {
    showCreateError('Choose a harness.')
    return
  }
  setCreateBusy(true)
  showCreateError('')
  try {
    await flushPersist()
    const result = await request(
      'deck.createInPane',
      {
        paneId: createState.paneId,
        kind,
        workspaceId,
        ...(agent ? { agent } : {}),
        ...(kind === 'agent' && el.createPrompt?.value ? { prompt: el.createPrompt.value } : {}),
        ...(kind === 'terminal' && el.createTitleInput?.value ? { title: el.createTitleInput.value } : {})
      },
      70000
    )
    const prefs = loadLocal(CREATE_PREFS_KEY, {})
    prefs.workspaceId = workspaceId
    if (agent) prefs.agent = agent
    saveLocal(CREATE_PREFS_KEY, prefs)
    state.dirty = false
    applySessionResult(result)
    createState.busy = false
    closeCreateModal()
    render(true)
    const key = screenKey(result?.surface)
    void refreshScreens({ priority: key ? [key] : [] })
    void refreshFleet(false)
  } catch (error) {
    const message = formatError(error)
    if (el.createModal?.classList.contains('hidden')) {
      state.error = message
      updateStatus()
    } else {
      showCreateError(message)
    }
    setCreateBusy(false)
  }
}

function applySnapshot(snapshot) {
  state.layout = snapshot.layout
  state.store = snapshot.store || null
  rememberActiveLayout()
  state.catalog = snapshot.catalog || []
  state.meta = snapshot.meta || null
  state.attention = snapshot.attention || {}
  state.pollMs = snapshot.pollMs || 1500
  state.fleetMs = snapshot.fleetMs || 0
  state.lastFleetAt = snapshot.at || null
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
  versionEl.title = `AgentDeck plugin ${versionEl.textContent}`
}

function rememberActiveLayout() {
  const id = activeSessionId()
  if (!id || !state.layout) return
  state.sessionLayouts[id] = cloneLayout(state.layout)
}

function cloneLayout(layout) {
  return JSON.parse(JSON.stringify(layout))
}

/** What a pane reads: a terminal, a chat, a bot, or a bot group. Matches the worker's key. */
function screenKey(binding) {
  if (!binding) return null
  // Prefer the enriched target so a late sessionId remounts the pane onto the transcript key.
  const target = screenTarget(binding)
  if (target.groupId) return `group:${target.botOn || 'local'}:${target.groupId}`
  if (target.chatId) return `chat:${target.chatId}`
  if (target.sessionId) return `chat:${target.sessionId}`
  if (target.terminalId) return String(target.terminalId)
  if (binding.kind === 'bot' && target.botAddress) {
    return `bot:${target.botOn || 'local'}:${target.botAddress}`
  }
  return null
}

function screenTarget(binding) {
  let sessionId = binding.sessionId || undefined
  let chatId = binding.chatId || undefined
  // Catalog may learn the session id after the pane was bound to a bare terminal.
  if (!sessionId && !chatId && binding.terminalId) {
    const row = state.catalog.find((c) => c.terminalId === binding.terminalId && c.sessionId)
    if (row?.sessionId) sessionId = row.sessionId
  }
  if (!chatId && binding.kind === 'bot' && binding.botAddress) {
    const row = state.catalog.find(
      (c) =>
        c.kind === 'bot' &&
        c.botAddress === binding.botAddress &&
        (c.botOn || null) === (binding.botOn || null) &&
        c.chatId
    )
    if (row?.chatId) chatId = row.chatId
  }
  const target = {}
  if (binding.terminalId) target.terminalId = String(binding.terminalId)
  if (chatId) target.chatId = String(chatId)
  if (sessionId) target.sessionId = String(sessionId)
  if (binding.botAddress) target.botAddress = String(binding.botAddress)
  if (binding.botOn) target.botOn = String(binding.botOn)
  if (binding.groupId) target.groupId = String(binding.groupId)
  if (binding.groupRevision) target.groupRevision = Number(binding.groupRevision)
  if (binding.groupId && binding.workspaceId) target.workspaceId = String(binding.workspaceId)
  if (binding.hostId) target.hostId = String(binding.hostId)
  if (binding.kind) target.kind = String(binding.kind)
  if (binding.agent) target.agent = String(binding.agent)
  return target
}

/** Harnesses whose transcripts `agent read` can parse. Pi and the rest stay on the terminal. */
const TRANSCRIPT_AGENTS = new Set([
  'claude',
  'openclaude',
  'codex',
  'copilot',
  'grok',
  'omp',
  'opencode',
  'opencode2',
  'zcode'
])

/** A conversation rather than a terminal: chat agent, transcript-backed session, or bot. */
function isChatBinding(binding) {
  if (!binding) return false
  if (binding.kind === 'group' && binding.groupId) return true
  if (binding.kind === 'bot' && binding.botAddress) return true
  if (binding.chatId && !binding.terminalId) return true
  if (binding.terminalId && binding.agent && !TRANSCRIPT_AGENTS.has(binding.agent)) return false
  const target = screenTarget(binding)
  return Boolean(target.chatId || target.sessionId)
}

function isRemoteSurface(item) {
  return Boolean(item?.hostKind && item.hostKind !== 'local')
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
  root.style.setProperty('--deck-zoom', String(zoom))
  // Keep spacing tokens in sync for any inline consumers / future chrome.
  root.style.setProperty('--deck-gap', `calc(8px * ${zoom})`)
  root.style.setProperty('--deck-pad', `calc(8px * ${zoom})`)
  root.style.setProperty('--deck-pad-sm', `calc(5px * ${zoom})`)
  root.style.setProperty('--deck-pad-xs', `calc(4px * ${zoom})`)
  document.body.classList.toggle('dense', (state.layout?.panes?.length || 0) >= 9)
  const reset = document.getElementById('zoom-reset')
  if (reset) {
    reset.title = `Layout + text ${state.textZoom}% (density ×${autoDensityFactor().toFixed(2)})`
  }
}

async function persistUiPrefs() {
  try {
    await request('deck.setUi', { textZoom: state.textZoom })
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
        await flushPersist()
        rememberActiveLayout()
        // Paint the cached board (and its cached screens) before the worker answers.
        const painted = Boolean(state.sessionLayouts[id])
        if (painted) {
          state.layout = cloneLayout(state.sessionLayouts[id])
          if (state.store) state.store = { ...state.store, activeSessionId: id }
          state.selectedPaneIds.clear()
          render(true)
          void refreshScreens()
        }
        const before = layoutSignature(state.layout)
        const result = await request('deck.switchSession', { id })
        applySessionResult(result)
        state.dirty = false
        state.selectedPaneIds.clear()
        // Only rebuild the grid when the stored board differs from what is already shown.
        const same = painted && layoutSignature(state.layout) === before
        render(!same)
        if (!same) void refreshScreens()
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
    if (state.kindFilter === 'bot') {
      if (item.kind !== 'bot' && item.kind !== 'group') return false
    } else if (state.kindFilter !== 'all' && item.kind !== state.kindFilter) return false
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

  renderFleetMeta()

  let html
  if (groups.size === 0) {
    const hints = []
    if (state.hostFilter === 'remote') {
      hints.push(
        'No surfaces on a paired server. AgentDeck asks each server from <code>orca host list</code> for its terminals, chats and bots; the line above shows which ones answered.'
      )
    }
    if (state.kindFilter === 'bot') {
      hints.push(
        'No bots or bot groups listed. Bots come from <code>orca bot list</code>. Groups on this computer are read from Orca’s database; groups on a paired server need <code>orca bot group list</code>.'
      )
    }
    if (!hints.length) {
      hints.push(
        state.meta?.partial
          ? 'Scanning paired servers and bots…'
          : 'No surfaces match. Refresh fleet or clear the filters.'
      )
    }
    for (const warning of (state.meta?.warnings || []).slice(0, 3)) hints.push(escapeHtml(warning))
    html = `<div class="hint empty-hint">${hints.join('<br/><br/>')}</div>`
  } else {
    html = [...groups.entries()]
      .map(
        ([name, surfaces]) => `<div class="group">
        <div class="group-title">${escapeHtml(name)}</div>
        ${surfaces.map(renderSurfaceCard).join('')}
      </div>`
      )
      .join('')
  }
  // The rail re-renders on every fleet message; skip the DOM work when nothing changed.
  if (html === lastRailHtml) return
  lastRailHtml = html
  el.railList.innerHTML = html
  el.railList.querySelectorAll('.surface').forEach((node) => {
    node.addEventListener('dragstart', onCatalogDragStart)
    node.addEventListener('dragend', onDragEnd)
    node.addEventListener('dblclick', onCatalogDoubleClick)
  })
}

function renderFleetMeta() {
  const m = state.meta
  if (el.fleetMeta) {
    if (!m) {
      el.fleetMeta.innerHTML = '<p class="legend">Loading what you can drop on a pane…</p>'
    } else {
      const counts = [
        `<strong>${m.agents || 0}</strong> agents`,
        `<strong>${m.bots || 0}</strong> bots`,
        m.groups ? `<strong>${m.groups}</strong> groups` : '',
        `<strong>${m.terminals || 0}</strong> terminals`
      ].filter(Boolean)
      el.fleetMeta.innerHTML = `
        <p class="legend">You can drop these on a pane</p>
        <p class="legend-counts">${counts.join('<span class="legend-dot">·</span>')}</p>
        ${
          m.stale
            ? '<p class="legend">Showing the previous list while this one refreshes.</p>'
            : '<p class="legend">Each computer below is how many sessions that Orca returned. Bots are in the counts above, not in those session numbers.</p>'
        }`
    }
  }
  if (!el.fleetRoutes) return
  const cli = m?.cli
  const parts = []
  for (const route of cli?.routes || []) {
    const who = route.key === 'local' ? 'This computer' : route.label
    const title = route.ok
      ? `${who} returned ${route.surfaces} agents, chats, and terminals in ${route.ms} ms. Bots are counted above, not in this number.`
      : `${who}: ${route.error || 'did not answer'}`
    const body = route.ok ? `${who} · ${route.surfaces} sessions` : `${who} · no answer`
    parts.push(
      `<span class="route ${route.ok ? 'ok' : 'bad'}" title="${escapeAttr(title)}">${escapeHtml(body)}</span>`
    )
  }
  if (cli?.groups?.note) {
    parts.push(
      `<span class="route bad" title="${escapeAttr(cli.groups.note)}">bot groups · ${cli.groups.count || 0}</span>`
    )
  } else if (cli?.groups && cli.groups.ok) {
    parts.push(
      `<span class="route ok" title="Bot groups on this computer and on paired servers. They are also included in the bot count above.">bot groups · ${cli.groups.count || 0}</span>`
    )
  } else if (cli?.groups && !cli.groups.ok) {
    parts.push(
      `<span class="route bad" title="${escapeAttr(cli.groups.error || 'bot groups failed')}">bot groups · no answer</span>`
    )
  }
  if (cli?.bots && !cli.bots.ok) {
    parts.push(
      `<span class="route bad" title="${escapeAttr(cli.bots.error || 'bot list failed')}">bots · no answer</span>`
    )
  }
  for (const name of cli?.bots?.unreachable || []) {
    parts.push(
      `<span class="route bad" title="Orca could not reach this server's bots">${escapeHtml(name)} bots · no answer</span>`
    )
  }
  if (cli?.ok === false && !parts.length) {
    parts.push(
      `<span class="route bad" title="${escapeAttr(cli.error || '')}">orca command unavailable</span>`
    )
  } else if (m?.partial || cli?.scanning) {
    parts.push('<span class="route" title="Still asking a computer for its sessions">scanning…</span>')
  }
  if (cli?.callsPerMinute != null) {
    parts.push(
      `<span class="route" title="How many orca processes AgentDeck started in the last minute to read paired servers, chats, bots, and rendered screens. Open terminals on this computer are read without that.">${cli.callsPerMinute} Orca commands in the last minute</span>`
    )
  }
  el.fleetRoutes.innerHTML = parts.join('')
}

function renderSurfaceCard(item) {
  if (!isBindableSurface(item)) return ''
  const agent = agentShortName(item.agent)
  const sub = [agent, item.kind === 'group' ? null : item.workspaceName, item.branch, item.taskTitle]
    .filter(Boolean)
    .filter((part, i, arr) => arr.indexOf(part) === i)
    .join(' · ')
  const badge = surfaceBadge(item)
  const tags = []
  if (item.kind === 'group') tags.push('<span class="tag chat">group</span>')
  else if (!item.terminalId) tags.push('<span class="tag chat">chat</span>')
  if (isRemoteSurface(item)) {
    tags.push(
      `<span class="tag remote" title="${escapeAttr(item.hostLabel || item.hostId)}">${escapeHtml(
        shortHost(item.hostLabel || item.hostId)
      )}</span>`
    )
  }
  const stateBadge = item.agentState
    ? `<span class="badge state-${escapeAttr(item.agentState)}">${escapeHtml(item.agentState)}</span>`
    : ''
  return `<button class="surface" draggable="true" data-id="${escapeAttr(item.id)}" type="button" title="${escapeAttr(
    `${item.label} · ${badge.title} · ${item.hostLabel || 'Local'}${
      item.kind === 'group' ? ' · group' : item.terminalId ? '' : ' · chat'
    }`
  )}">
    ${badgeHtml(badge)}
    <span class="surface-meta">
      <span class="surface-label">${escapeHtml(item.label)}</span>
      <span class="surface-sub">${tags.join('')}${escapeHtml(sub || item.hostLabel || '')}</span>
    </span>
    <span class="surface-tags">${stateBadge}</span>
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

/** The id Orca's own icon set uses for an agent, or null when it ships none. */
function agentIconId(agent) {
  const raw = String(agent || '').trim().toLowerCase()
  if (!raw) return null
  const svgs = window.DECK_AGENT_SVG || {}
  const pngs = window.DECK_AGENT_PNG || []
  const has = (id) => Boolean(svgs[id]) || pngs.includes(id)
  const alias = { opencode2: 'opencode', 'claude-agent-teams': 'claude', dsb: 'dsh', gpt: 'codex', openai: 'codex' }
  if (alias[raw]) return alias[raw]
  if (has(raw)) return raw
  const short = agentShortName(agent)
  if (short && alias[short]) return alias[short]
  return short && has(short) ? short : null
}

function agentIconHtml(agent) {
  const id = agentIconId(agent)
  if (!id) return null
  const svg = (window.DECK_AGENT_SVG || {})[id]
  if (svg) return svg
  const data = (window.DECK_AGENT_DATA || {})[id]
  const src = data || `./icons/agents/${escapeAttr(id)}.png`
  return `<img src="${escapeAttr(src)}" alt="" draggable="false" />`
}

/** The picture a bot's owner gave it. Orca only lets AgentDeck read it for bots on this computer. */
function botAvatarFor(item) {
  if (!item?.botAddress || isRemoteSurface(item) || item.botOn) return null
  return state.meta?.botAvatars?.[`local:${String(item.botAddress).toLowerCase()}`] || null
}

function botIconHtml(item) {
  const avatar = botAvatarFor(item)
  const tile = (inner, color) =>
    `<span class="avatar-tile" style="background:${escapeAttr(color || '#b3dbf4')}">${inner}</span>`
  if (avatar?.kind === 'mascot' && (window.DECK_BOT_MASCOTS || []).includes(avatar.id)) {
    const data = (window.DECK_BOT_DATA || {})[avatar.id]
    const src = data || `./icons/mascots/${escapeAttr(avatar.id)}.webp`
    return tile(
      `<img src="${escapeAttr(src)}" alt="" draggable="false" />`,
      avatar.color
    )
  }
  if (avatar?.kind === 'image' && String(avatar.src || '').startsWith('data:image/')) {
    return `<img class="avatar-photo" src="${escapeAttr(avatar.src)}" alt="" draggable="false" />`
  }
  if (avatar?.kind === 'emoji' && avatar.emoji) {
    return tile(`<span class="avatar-emoji">${escapeHtml(avatar.emoji)}</span>`, avatar.color)
  }
  return null
}

/** @returns {{ glyph: string, className: string, title: string, icon: string | null }} */
function surfaceBadge(item) {
  if (item?.kind === 'group') {
    const name = item.label || 'Group'
    return { glyph: 'G', className: 'bot', title: `Group ${name}`, icon: null }
  }
  if (item?.kind === 'bot') {
    const name = item.botAddress || item.label || 'Bot'
    return {
      // Without a picture, the bot's initial tells two bots apart better than a generic B.
      glyph: String(name).trim().charAt(0).toUpperCase() || 'B',
      className: 'bot',
      title: `Bot ${name}${item.agent ? ` · ${item.agent}` : ''}`,
      icon: botIconHtml(item)
    }
  }
  // Prefer harness badge even if kind was still "terminal" before reclassify.
  const short = agentShortName(item?.agent)
  if (short || item?.kind === 'agent') {
    return {
      glyph: agentGlyph(item?.agent) || 'A',
      className: short ? `agent agent-${short}` : 'agent',
      title: item?.agent || 'Agent',
      icon: agentIconHtml(item?.agent)
    }
  }
  return { glyph: 'T', className: 'terminal', title: 'Terminal', icon: null }
}

function badgeInner(badge) {
  return badge.icon || escapeHtml(badge.glyph)
}

function badgeClass(badge) {
  return `kind ${badge.className}${badge.icon ? ' has-icon' : ''}`
}

function badgeHtml(badge, extraClass = '') {
  return `<span class="${extraClass ? `${extraClass} ` : ''}${escapeAttr(badgeClass(badge))}" title="${escapeAttr(
    badge.title
  )}">${badgeInner(badge)}</span>`
}

/** Live source line — survives nickname renames. */
function paneIdentityText(binding) {
  if (!binding) return ''
  const parts = [
    agentShortName(binding.agent) ||
      (binding.kind === 'bot'
        ? 'bot'
        : binding.kind === 'group'
          ? 'group'
          : binding.kind === 'terminal'
            ? 'term'
            : binding.kind),
    binding.kind === 'bot' && binding.botAddress && binding.botAddress !== binding.label
      ? binding.botAddress
      : null,
    binding.label && binding.label !== binding.workspaceName ? binding.label : null,
    binding.workspaceName,
    binding.branch,
    isRemoteSurface(binding) ? shortHost(binding.hostLabel || binding.hostId) : null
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
  const key = screenKey(binding)
  const live = Boolean(key) && !stale
  const chat = isChatBinding(binding)
  const cached = key ? state.screens[key] : null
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
      ${badge ? badgeHtml(badge, 'pane-badge') : ''}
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
        ${
          host
            ? `<span class="host-chip ${isRemoteSurface(binding) ? 'remote' : 'dense-hide'}" title="${escapeAttr(
                isRemoteSurface(binding) ? `Runs on ${host}` : 'Runs on this computer'
              )}">${escapeHtml(shortHost(host))}</span>`
            : ''
        }
        <button class="icon-btn" type="button" data-action="focus" title="${escapeAttr(
          !binding
            ? 'Nothing in this pane yet'
            : binding.kind === 'group'
              ? 'Show this group in Orca. Does not start anything new.'
              : 'Show this in Orca if it is already open. Does not wake an asleep session.'
        )}" ${live ? '' : 'disabled'}>↗</button>
        <button class="icon-btn" type="button" data-action="clear" title="Clear pane">×</button>
      </div>
    </header>
    <div class="pane-body">
      ${
        stale
          ? renderStaleBody(pane, stale)
          : live
            ? `<div class="term">
               <div class="term-bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="term-label">${escapeHtml(
                 chat
                   ? binding.kind === 'bot'
                     ? `${binding.botAddress || 'bot'} · chat`
                     : binding.kind === 'group'
                       ? `${binding.label || 'group'} · group`
                       : `${agentShortName(harness) || 'agent'} · chat`
                   : agentShortName(harness) || binding.kind
               )}${identity ? ` · ${escapeHtml(binding.workspaceName || binding.label || '')}` : ''}</span></div>
               <pre class="screen ${chat ? 'chat' : ''}" data-screen-key="${escapeAttr(key)}">${escapeHtml(
                 cached?.text || (chat ? '… loading conversation' : '… waiting for output')
               )}</pre>
               <div class="pane-compose prompt-line">
                 <span class="prompt-glyph" aria-hidden="true">❯</span>
                 <input class="compose-input" placeholder="${escapeAttr(
                   binding.kind === 'group'
                     ? 'message the group — Enter sends'
                     : chat
                       ? `message ${binding.kind === 'bot' ? binding.botAddress || 'the bot' : 'the agent'} — Enter sends`
                       : 'prompt or /command — Enter sends into the live session'
                 )}" value="${escapeAttr(state.composeUnsent[pane.id] || '')}" />
                 <button type="button" class="btn send-btn" data-action="send">Send</button>
               </div>
               <div class="harness-hint">${
                 binding.kind === 'group'
                   ? 'Posts go to the group room. ↗ opens it in Orca.'
                   : chat
                     ? 'This is the conversation itself; a chat has no terminal. Messages are sent as you. ↗ opens it in Orca.'
                     : 'Typed prompts and slash commands go to the real session. Native handoff / copy-context: ↗ or right-click.'
               }</div>
             </div>`
            : binding
              ? `<div class="empty">
                   <strong>Bound, waiting for a terminal</strong>
                   <span>${escapeHtml(identity || binding.label || binding.workspaceName || 'Surface')}</span>
                 </div>`
              : `<div class="empty">
               <strong>Drop a surface here</strong>
               <span>Drag an agent, bot, group, or terminal from the rail. Use + to add panes.</span>
               <div class="empty-actions">
                 <button type="button" class="btn" data-action="create-terminal">New terminal…</button>
                 <button type="button" class="btn" data-action="create-agent">New agent…</button>
               </div>
             </div>`
      }
    </div>
  </section>`
}

function renderStaleBody(pane, stale) {
  const candidates = Array.isArray(stale.candidates) ? stale.candidates : []
  const binding = pane.binding
  const headline = binding?.terminalId
    ? stale.status === 'missing-terminal'
      ? 'Terminal closed'
      : 'Worktree / workspace closed'
    : binding?.chatId
      ? 'Chat closed'
      : binding?.groupId
      ? 'Group not in the roster'
      : binding?.botAddress
        ? 'Bot not in the roster'
        : 'Surface gone'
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

  node.querySelector('[data-action="create-terminal"]')?.addEventListener('click', (event) => {
    event.stopPropagation()
    void openCreateModal(paneId, 'terminal')
  })
  node.querySelector('[data-action="create-agent"]')?.addEventListener('click', (event) => {
    event.stopPropagation()
    void openCreateModal(paneId, 'agent')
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
      const result = await request('deck.rebindPane', { paneId, surfaceId })
      applySessionResult(result)
      remountGridDom()
      await refreshScreens()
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
    rememberUnsent(paneId, compose.value)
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
  saveLocal(COMPOSE_HISTORY_KEY, state.composeHistory)
}

function rememberUnsent(paneId, text) {
  if (text) state.composeUnsent[paneId] = text
  else delete state.composeUnsent[paneId]
  saveLocal(COMPOSE_UNSENT_KEY, state.composeUnsent)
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
  const binding = pane?.binding
  const key = screenKey(binding)
  if (!key) return
  const text = compose.value
  if (!text) return
  pushComposeHistory(paneId, text)
  compose.value = ''
  rememberUnsent(paneId, '')
  try {
    await request('deck.send', { ...screenTarget(binding), text, enter: true })
    state.error = null
    // The worker pushes the new screen itself; this only asks sooner, without a remount.
    setTimeout(() => refreshScreens({ priority: [key] }), isChatBinding(binding) ? 1200 : 350)
    compose.focus()
  } catch (error) {
    // Nothing was sent: give the text back instead of losing it.
    if (!compose.value) {
      compose.value = text
      rememberUnsent(paneId, text)
    }
    state.error = formatError(error)
    updateStatus()
    compose.focus()
  }
}

function screenEntryForBinding(binding) {
  const key = screenKey(binding)
  if (!key) return null
  if (state.screens[key]) return { key, entry: state.screens[key] }
  const target = screenTarget(binding)
  const aliases = [
    target.terminalId,
    target.chatId ? `chat:${target.chatId}` : null,
    target.sessionId ? `chat:${target.sessionId}` : null,
    binding.kind === 'bot' && target.botAddress
      ? `bot:${target.botOn || 'local'}:${target.botAddress}`
      : null
  ].filter(Boolean)
  for (const alias of aliases) {
    if (state.screens[alias]) return { key: alias, entry: state.screens[alias] }
  }
  return { key, entry: null }
}

function patchScreens() {
  let activityChanged = false
  for (const pane of state.layout?.panes || []) {
    const found = screenEntryForBinding(pane.binding)
    if (!found) continue
    const key = screenKey(pane.binding) || found.key
    const node = el.grid.querySelector(`.screen[data-screen-key="${cssEscape(key)}"]`)
    if (!node) continue
    const entry = found.entry
    if (!entry) continue
    const next = entry.text || (isChatBinding(pane.binding) ? '… loading conversation' : '… waiting for output')
    const before = state.activity[key]?.fingerprint
    noteScreenActivity(key, next)
    if (state.activity[key]?.fingerprint !== before) activityChanged = true
    if (node.dataset.rev !== String(entry.rev)) {
      const stick = node.scrollTop + node.clientHeight >= node.scrollHeight - 24
      node.textContent = next
      node.dataset.rev = String(entry.rev)
      node.title = entry.source || 'stream'
      if (stick) node.scrollTop = node.scrollHeight
    }
  }
  if (activityChanged) patchPaneChrome()
}

/** Take screens from a poll answer or a worker push; older revisions never overwrite newer ones. */
function ingestScreens(screens) {
  if (!screens || typeof screens !== 'object') return
  let changed = false
  for (const [key, value] of Object.entries(screens)) {
    if (!value || typeof value !== 'object') continue
    const current = state.screens[key]
    const rev = Number(value.rev) || 0
    if (current && current.rev === rev) continue
    state.screens[key] = {
      text: normalizeScreenText(value),
      source: value.source || null,
      state: value.state || null,
      rev,
      at: Date.now()
    }
    changed = true
  }
  if (!changed) return
  trimScreenCache()
  patchScreens()
  patchPaneChrome()
}

function trimScreenCache() {
  const keys = Object.keys(state.screens)
  if (keys.length <= SCREEN_CACHE_MAX) return
  const shown = new Set((state.layout?.panes || []).map((p) => screenKey(p.binding)).filter(Boolean))
  const oldest = keys
    .filter((key) => !shown.has(key))
    .sort((a, b) => state.screens[a].at - state.screens[b].at)
  for (const key of oldest.slice(0, keys.length - SCREEN_CACHE_MAX)) delete state.screens[key]
}

function patchPaneChrome() {
  for (const pane of state.layout?.panes || []) {
    const node = el.grid.querySelector(`[data-pane-id="${cssEscape(pane.id)}"]`)
    if (!node) continue
    const status = paneRunStatus(pane)
    const stale = pane.binding?.stale?.status && pane.binding.stale.status !== 'ok'
    node.classList.toggle('selected', state.selectedPaneIds.has(pane.id))
    node.classList.toggle('stale', Boolean(stale))
    for (const key of ['idle', 'ready', 'run', 'you', 'gone', 'asleep']) {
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
    const titleInput = node.querySelector('.pane-title')
    if (titleInput && document.activeElement !== titleInput) {
      const nextTitle = paneDisplayTitle(pane)
      if (titleInput.value !== nextTitle) titleInput.value = nextTitle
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
      const inner = badgeInner(next)
      badge.className = `pane-badge ${badgeClass(next)}`
      badge.title = next.title
      // Icons are markup; only touch the DOM when the badge really changed.
      if (badge.dataset.sig !== inner) {
        badge.innerHTML = inner
        badge.dataset.sig = inner
      }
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
  if (binding.terminalId) {
    const byTerm = state.attention[`term:${binding.terminalId}`]
    if (byTerm?.needsYou) return true
    for (const value of Object.values(state.attention)) {
      if (value?.terminalId === binding.terminalId && value.needsYou) return true
    }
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
  const key = screenKey(binding)
  // A chat's own transcript says whether a turn is running; it is fresher than the fleet scan.
  const chatState = isChatBinding(binding) ? state.screens[key]?.state : null
  const marked = String(binding.agentState || '').toLowerCase()
  if ((marked === 'asleep' || marked === 'sleeping' || marked === 'paused') && chatState !== 'working') {
    const paused = marked === 'paused'
    return {
      key: 'asleep',
      label: paused ? 'paused' : 'asleep',
      title: paused
        ? 'This bot is paused in Orca. It stays on the list.'
        : 'Not open in Orca. The pane is the saved transcript. Wake opens it.'
    }
  }
  const agentState = String(
    chatState || attentionStateFor(binding) || binding.agentState || ''
  ).toLowerCase()
  if (chatState === 'blocked' || chatState === 'waiting') {
    return { key: 'you', label: 'needs you', title: 'The chat is waiting for your answer' }
  }
  if (
    agentState === 'working' ||
    agentState === 'running' ||
    agentState === 'active' ||
    agentState === 'busy'
  ) {
    return { key: 'run', label: 'running', title: `Agent ${agentState}` }
  }
  const activity = key && !isChatBinding(binding) ? state.activity[key] : null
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
  return { key: 'ready', label: 'quiet', title: 'This terminal is open and nothing new is printing' }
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

function noteScreenActivity(key, text) {
  if (!key) return
  const fingerprint = String(text || '').slice(-800)
  const prev = state.activity[key]
  if (!prev || prev.fingerprint !== fingerprint) {
    state.activity[key] = {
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
  rememberUnsent(paneId, '')
  state.layout = {
    ...state.layout,
    panes: state.layout.panes.map((pane) =>
      pane.id === paneId ? { ...pane, binding: null, title: '' } : pane
    ),
    activePresetId: null
  }
  state.dirty = true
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
    const result = await request('deck.applyGrid', { cols, rows })
    applySessionResult(result)
    state.dirty = false
    render(true)
    await refreshScreens()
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
      const result = await request('deck.setLayout', { layout: snapshot })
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
            key: screenKey(p.binding),
            workspaceId: p.binding.workspaceId,
            kind: p.binding.kind,
            stale: p.binding.stale?.status && p.binding.stale.status !== 'ok' ? p.binding.stale : null
          }
        : null
    }))
  })
}

function isBindableSurface(item) {
  if (!item) return false
  if (item.terminalId || item.chatId) return true
  if (item.kind === 'group' && item.groupId) return true
  return item.kind === 'bot' && Boolean(item.botAddress)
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
  event.dataTransfer.setData('text/deck-surface', id)
  event.dataTransfer.setData('text/plain', item.label || id)
}

function onPaneReorderDragStart(event) {
  const paneId = event.currentTarget.getAttribute('data-pane-id')
  state.drag = { type: 'pane', paneId }
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('text/deck-pane', paneId)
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
    types.includes('text/deck-surface') ||
    types.includes('text/deck-pane') ||
    types.includes('text/plain')
  if (!canDrop) return
  event.preventDefault()
  event.currentTarget.classList.add('drop-target')
  event.dataTransfer.dropEffect =
    state.drag?.type === 'pane' || types.includes('text/deck-pane') ? 'move' : 'copy'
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
    event.dataTransfer.getData('text/deck-surface') ||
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
    event.dataTransfer.getData('text/deck-pane') ||
    (state.drag?.type === 'pane' ? state.drag.paneId : '') ||
    ''
  if (sourceId && sourceId !== targetId) shufflePanes(sourceId, targetId)
  state.drag = null
}

function onCatalogDoubleClick(event) {
  const id = event.currentTarget.getAttribute('data-id')
  const item = state.catalog.find((c) => c.id === id)
  if (!isBindableSurface(item)) {
    if (item?.workspaceId) void request('deck.openWorkspace', { workspaceId: item.workspaceId })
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
        workspaceId: item.workspaceId || '',
        terminalId: item.terminalId || '',
        chatId: item.chatId || null,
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
        sessionId: item.sessionId || null,
        taskTitle: item.taskTitle,
        botAddress: item.botAddress || null,
        botOn: item.botOn || null,
        ...(item.groupId
          ? { groupId: item.groupId, groupRevision: item.groupRevision || null }
          : {}),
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
  void refreshScreens({ priority: [screenKey(item)].filter(Boolean) })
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
    <button type="button" data-ctx="focus">${
      isChatBinding(pane?.binding) ? 'Show in Orca if it is open' : 'Show the terminal in Orca'
    }</button>
    <button type="button" data-ctx="wake" ${pane?.binding ? '' : 'disabled'}>Wake in Orca</button>
    <button type="button" data-ctx="focus-open" ${
      pane?.binding?.workspaceId ? '' : 'disabled'
    }>Open workspace in Orca</button>
    <button type="button" data-ctx="copy-context" ${pane?.binding ? '' : 'disabled'}>Copy context</button>
    <button type="button" data-ctx="copy-ids" ${pane?.binding ? '' : 'disabled'}>Copy ids</button>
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
  if (action === 'wake') {
    await openInOrca(paneId, { openWorkspace: true, wake: true })
    return
  }
  if (action === 'focus-open') {
    await openInOrca(paneId, { openWorkspace: true })
    return
  }
  if (action === 'copy-context' && pane?.binding) {
    try {
      const { text } = await request('deck.copyContext', {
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
      [
        pane.binding.terminalId ? `terminalId: ${pane.binding.terminalId}` : null,
        pane.binding.chatId ? `chat: orca_session_id:${pane.binding.chatId}` : null,
        pane.binding.botAddress ? `bot: ${pane.binding.botAddress}` : null,
        pane.binding.groupId ? `group: ${pane.binding.groupId}` : null,
        pane.binding.workspaceId ? `workspaceId: ${pane.binding.workspaceId}` : null,
        `host: ${pane.binding.hostLabel || pane.binding.hostId || 'local'}`
      ]
        .filter(Boolean)
        .join('\n')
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
      const { layout } = await request('deck.removePane', { id: paneId })
      state.layout = layout
      state.selectedPaneIds.delete(paneId)
      render(true)
    } catch (error) {
      state.error = formatError(error)
      updateStatus()
    }
  }
}

async function openInOrca(paneId, { openWorkspace = false, wake = false } = {}) {
  const pane = state.layout?.panes.find((p) => p.id === paneId)
  if (!pane?.binding) return
  try {
    // The arrow only reveals something already open. Wake is the action that
    // reopens an asleep session, and it can cover AgentDeck.
    const result = await request('deck.focus', {
      ...screenTarget(pane.binding),
      workspaceId: pane.binding.workspaceId,
      openWorkspace,
      wake
    })
    if (result?.asleep && pane.binding) {
      pane.binding = { ...pane.binding, agentState: 'asleep' }
      patchPaneChrome()
    }
    if (result && result.focused === false && result.reason) {
      state.error = result.asleep ? result.reason : `Could not show it in Orca: ${result.reason}`
      updateStatus()
    } else if (result?.focused) {
      state.error = null
      updateStatus()
    }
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

/**
 * Screen polling only runs while the panel is actually drawn: a hidden or
 * covered page gets no animation frames, so each tick waits for one.
 */
function startPolling() {
  stopPolling()
  const tick = async () => {
    pollFrame = null
    await refreshScreens()
    pollTimer = setTimeout(() => {
      pollFrame = requestAnimationFrame(tick)
    }, state.pollMs)
  }
  pollTimer = setTimeout(() => {
    pollFrame = requestAnimationFrame(tick)
  }, 60)
}

function stopPolling() {
  clearTimeout(pollTimer)
  if (pollFrame != null) cancelAnimationFrame(pollFrame)
  pollTimer = null
  pollFrame = null
}

function startFleetSync() {
  stopFleetSync()
  if (!state.liveFleet || !state.fleetMs) return
  const tick = () => {
    fleetTimer = setTimeout(() => {
      requestAnimationFrame(async () => {
        await refreshFleet(false)
        if (fleetTimer != null) tick()
      })
    }, Math.max(state.fleetMs, 5000))
  }
  tick()
}

function stopFleetSync() {
  clearTimeout(fleetTimer)
  fleetTimer = null
}

/** Fold a fresh catalog into the board; rebuild panes only when a binding changed shape. */
function applyFleetToGrid(before) {
  syncBindingsFromCatalog()
  if (!state.wiredGrid || layoutSignature(state.layout) !== before) remountGridDom()
  else patchPaneChrome()
}

async function refreshFleet(manual) {
  const button = document.getElementById('refresh')
  try {
    if (manual) {
      await flushPersist()
      if (button) button.disabled = true
      el.status.textContent = 'Rescanning hosts, chats and bots…'
    }
    const before = layoutSignature(state.layout)
    const result = await request('deck.refreshCatalog', { manual: Boolean(manual) }, 60000)
    state.catalog = result.catalog || []
    state.meta = result.meta || state.meta
    state.lastFleetAt = result.at || Date.now()
    if (!state.dirty) {
      applySessionResult(result)
      syncBindingsFromCatalog()
      // Stale flags and bindings are part of the signature; anything else is a chrome patch.
      if (layoutSignature(state.layout) !== before) remountGridDom()
      else patchPaneChrome()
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
  } finally {
    if (manual && button) button.disabled = false
  }
}

/**
 * Ask the worker for screens newer than the ones already shown. The answer is
 * immediate (cached text); slow reads arrive later as `deck.screens` pushes.
 */
let screensPending = null
async function refreshScreens({ force = false, priority = [] } = {}) {
  if (screensInflight) {
    // A bind / send while a poll is in flight must not be dropped.
    const prev = screensPending || { force: false, priority: [] }
    screensPending = {
      force: Boolean(force || prev.force),
      priority: [...new Set([...(prev.priority || []), ...(priority || [])])]
    }
    return
  }
  const targets = []
  const known = {}
  const seen = new Set()
  for (const pane of state.layout?.panes || []) {
    const binding = pane.binding
    const key = screenKey(binding)
    if (!key || seen.has(key)) continue
    if (binding.stale?.status && binding.stale.status !== 'ok') continue
    seen.add(key)
    targets.push(screenTarget(binding))
    if (state.screens[key]) known[key] = state.screens[key].rev
  }
  if (targets.length === 0) return
  const focusPane = document.activeElement?.closest?.('[data-pane-id]')?.getAttribute('data-pane-id')
  const wanted = new Set(priority)
  for (const pane of state.layout?.panes || []) {
    if (pane.id === focusPane || (state.selectedPaneIds.size === 1 && state.selectedPaneIds.has(pane.id))) {
      const key = screenKey(pane.binding)
      if (key) wanted.add(key)
    }
  }
  // Paint a local tip immediately so panes never sit on the static HTML placeholder.
  let tipped = false
  for (const pane of state.layout?.panes || []) {
    const binding = pane.binding
    const key = screenKey(binding)
    if (!key || (binding.stale?.status && binding.stale.status !== 'ok')) continue
    const current = state.screens[key]
    if (current?.text && current.source !== 'loading') continue
    const tip = isChatBinding(binding)
      ? binding.kind === 'group'
        ? `… reading ${binding.label || 'group'}`
        : binding.kind === 'bot'
          ? `… looking up ${binding.botAddress || 'bot'} conversation`
          : `… reading ${binding.agent || 'agent'} conversation`
      : `… reading ${binding.hostLabel || binding.hostId || 'terminal'}`
    if (!current || current.text !== tip) {
      state.screens[key] = {
        text: tip,
        source: 'loading',
        state: null,
        rev: (current?.rev || 0) + 1,
        at: Date.now()
      }
      tipped = true
    }
  }
  if (tipped) patchScreens()
  screensInflight = true
  try {
    const result = await request(
      'deck.readScreens',
      { targets, known, priority: [...wanted], force },
      20000
    )
    ingestScreens(result?.screens)
  } catch (error) {
    state.error = formatError(error)
    // Surface the failure in every still-loading pane.
    for (const pane of state.layout?.panes || []) {
      const key = screenKey(pane.binding)
      if (!key) continue
      const current = state.screens[key]
      if (current && current.source !== 'loading' && current.text) continue
      state.screens[key] = {
        text: `// pane read failed\n// ${formatError(error)}`,
        source: 'empty',
        state: null,
        rev: (current?.rev || 0) + 1,
        at: Date.now()
      }
    }
    patchScreens()
    updateStatus()
  } finally {
    screensInflight = false
    if (screensPending) {
      const next = screensPending
      screensPending = null
      void refreshScreens(next)
    }
  }
}

function updateStatus() {
  const panes = state.layout?.panes || []
  const bound = panes.filter((p) => p.binding).length
  const needs = panes.filter((p) => p.binding && surfaceNeedsYou(p.binding)).length
  const secs = state.lastFleetAt
    ? Math.max(0, Math.round((Date.now() - state.lastFleetAt) / 1000))
    : null
  const updated =
    secs == null ? 'list not loaded yet' : secs <= 1 ? 'list updated just now' : `list updated ${secs}s ago`
  const grid =
    state.layout?.mode === 'flexible'
      ? 'grid grows as you add panes'
      : `${state.layout?.cols || 0}×${state.layout?.rows || 0} grid`
  const refresh = state.liveFleet ? 'auto-refresh on' : 'auto-refresh off'
  const parts = [
    `${state.catalog.length} surfaces on the list`,
    `${bound} of ${panes.length} panes filled`,
    grid,
    refresh,
    updated
  ]
  if (state.selectedPaneIds.size > 1) parts.push(`${state.selectedPaneIds.size} panes selected`)
  if (needs > 0) parts.push(`${needs} need you`)
  if (state.meta?.cliOk === false) parts.push('orca command unavailable')
  if (state.error) parts.push(state.error)
  el.status.textContent = parts.join(' · ')
  const glossary = [
    `${state.catalog.length} is every agent, bot, group, and terminal on the list. The rail breaks that into kinds.`,
    `${bound} of ${panes.length} panes have something dropped on them.`,
    grid,
    state.liveFleet
      ? 'Auto-refresh asks each computer again on a timer.'
      : 'Auto-refresh is off. The list changes when you click Refresh fleet.',
    updated
  ]
  const warnings = (state.meta?.warnings || []).filter(Boolean)
  el.status.title = [...glossary, ...warnings].join('\n')
  el.status.classList.toggle('warn', needs > 0 || Boolean(state.error) || state.meta?.cliOk === false)
}

function suggestSessionName() {
  return `Session ${(state.store?.sessions || state.layout?.sessions || []).length + 1}`
}

function syncBindingsFromCatalog() {
  if (!state.layout) return
  let changed = false
  const panes = state.layout.panes.map((pane) => {
    const binding = pane.binding
    if (!binding) return pane
    const match = binding.groupId
      ? state.catalog.find(
          (c) => c.groupId === binding.groupId && (c.botOn || null) === (binding.botOn || null)
        )
      : binding.terminalId
        ? state.catalog.find((c) => c.terminalId === binding.terminalId)
        : binding.chatId
          ? state.catalog.find((c) => c.chatId === binding.chatId)
          : binding.botAddress
            ? state.catalog.find(
                (c) =>
                  !c.terminalId &&
                  !c.chatId &&
                  c.botAddress === binding.botAddress &&
                  (c.botOn || null) === (binding.botOn || null)
              )
            : null
    if (!match) return pane
    const matchedKind = match.kind === 'workspace' ? pane.binding.kind : match.kind
    const nextKind =
      matchedKind &&
      (pane.binding.kind === 'terminal' ||
        matchedKind === 'bot' ||
        matchedKind === pane.binding.kind ||
        (pane.binding.kind === 'agent' && matchedKind === 'agent') ||
        matchedKind === 'group')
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
      sessionId: match.sessionId || pane.binding.sessionId,
      chatId: match.chatId || pane.binding.chatId,
      taskTitle: match.taskTitle || pane.binding.taskTitle,
      groupId: match.groupId || pane.binding.groupId,
      groupRevision: match.groupRevision || pane.binding.groupRevision,
      workspaceId: match.workspaceId || pane.binding.workspaceId,
      // Live match clears stale — keep title/color/binding otherwise.
      stale: { status: 'ok', reason: null, candidates: [] }
    }
    if (
      nextBinding.label === pane.binding.label &&
      nextBinding.agent === pane.binding.agent &&
      nextBinding.agentState === pane.binding.agentState &&
      nextBinding.hostLabel === pane.binding.hostLabel &&
      nextBinding.hostId === pane.binding.hostId &&
      nextBinding.kind === pane.binding.kind &&
      nextBinding.sessionId === pane.binding.sessionId &&
      nextBinding.chatId === pane.binding.chatId &&
      nextBinding.groupRevision === pane.binding.groupRevision &&
      nextBinding.taskTitle === pane.binding.taskTitle &&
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

/**
 * Orca checks plugin.request input with a JSON schema. `undefined` fields
 * (and NaN) fail that check as `invalid_params: input: Invalid input` before
 * the worker runs, which leaves every pane stuck.
 */
function toJsonInput(value) {
  if (value == null) return {}
  return JSON.parse(JSON.stringify(value))
}

async function request(name, input, timeoutMs = 30000) {
  state.busy = true
  const body = toJsonInput(input)
  try {
    if (orca.plugin?.request) {
      return await orca.plugin.request(name, body, { timeoutMs })
    }
    const result = await orca.host.call('plugin.request', {
      name,
      input: body,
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
