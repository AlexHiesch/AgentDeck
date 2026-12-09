/**
 * OmniView worker — fleet catalog (local + remote), screens, flexible layouts, attention.
 */

import { spawn } from 'node:child_process'

const LAYOUT_KEY = 'omni.layout'
const MAX_PANES = 16
const PLUGIN_VERSION = '1.3.6'
const UI_KEY = 'omni.ui'
const BORDER_PALETTE = [
  '#3d9cf0',
  '#2ec4b6',
  '#f4a261',
  '#e76f51',
  '#a78bfa',
  '#84cc16',
  '#f472b6',
  '#38bdf8',
  '#fb923c',
  '#94a3b8',
  '#facc15',
  '#22d3ee',
  '#c084fc',
  '#4ade80',
  '#fb7185',
  '#60a5fa'
]

/** @type {Map<string, { state: string; workspaceId: string | null; terminalId?: string; title?: string; receivedAt: number }>} */
const attentionByPane = new Map()

/** @type {ReturnType<typeof setInterval> | null} */
let fleetTimer = null

/** @type {import('orca/worker').Activate} */
export default function activate(orca) {
  orca.commands.register('omni.refresh', async () => {
    const { catalog, meta } = await buildCatalog(orca)
    await pushAttentionStatus(orca)
    orca.panels.post('omni.catalog', { catalog, meta, at: Date.now() })
    return `OmniView: ${catalog.length} surfaces (${meta.localWorkspaces} local · ${meta.remoteWorkspaces} remote).`
  })

  orca.events.on('agent.status.changed', async (payload) => {
    const key = payload.paneKey || payload.terminalId || `${payload.workspaceId}:${payload.receivedAt}`
    attentionByPane.set(key, {
      state: payload.state,
      workspaceId: payload.workspaceId ?? null,
      terminalId: payload.terminalId,
      title: payload.title,
      receivedAt: payload.receivedAt ?? Date.now()
    })
    const needsYou = payload.state === 'blocked' || payload.state === 'waiting'
    orca.panels.post('omni.attention', {
      paneKey: key,
      state: payload.state,
      workspaceId: payload.workspaceId ?? null,
      terminalId: payload.terminalId ?? null,
      title: payload.title ?? null,
      needsYou,
      receivedAt: payload.receivedAt ?? Date.now()
    })
    await pushAttentionStatus(orca)
    // Debounce fleet rebuild — killing a session must not stampede catalog I/O
    // or race-save an old store over a user's Clear pane.
    scheduleBroadcastCatalog(orca)
    if (needsYou) {
      try {
        await orca.host.call('notifications.show', {
          title: 'OmniView — needs you',
          body: payload.title || payload.terminalId || 'An agent is waiting'
        })
      } catch {
        /* optional */
      }
    }
  })

  orca.events.on('workspace.created', async () => {
    await broadcastCatalog(orca)
  })

  orca.events.on('workspace.removed', async () => {
    await broadcastCatalog(orca)
  })

  orca.events.on('workspace.changed', async () => {
    await broadcastCatalog(orca)
  })

  orca.panels.handle('omni.getState', async () => {
    ensureFleetLoop(orca)
    const { catalog, meta } = await buildCatalog(orca)
    // Load store AFTER catalog so concurrent clears aren't overwritten.
    const store = await loadStore(orca)
    const changed = reconcileStore(store, catalog)
    if (changed) await saveStore(orca, store)
    const attention = serializeAttention()
    const pollMs = await readPollMs(orca)
    const fleetMs = await readFleetMs(orca)
    const ui = await loadUi(orca)
    return {
      layout: activeLayoutView(store),
      store: publicStore(store),
      catalog,
      meta,
      attention,
      pollMs,
      fleetMs,
      borderPalette: BORDER_PALETTE,
      maxPanes: MAX_PANES,
      version: PLUGIN_VERSION,
      ui
    }
  })

  orca.panels.handle('omni.refreshCatalog', async () => {
    const { catalog, meta } = await buildCatalog(orca)
    const store = await loadStore(orca)
    const changed = reconcileStore(store, catalog)
    if (changed) await saveStore(orca, store)
    return {
      catalog,
      meta,
      layout: activeLayoutView(store),
      store: publicStore(store),
      at: Date.now()
    }
  })

  orca.panels.handle('omni.setUi', async (input) => {
    const current = await loadUi(orca)
    const next = {
      ...current,
      textZoom: clampInt(input?.textZoom, 70, 150, current.textZoom || 100)
    }
    await orca.host.call('storage.set', { key: UI_KEY, value: next })
    return { ui: next }
  })

  orca.panels.handle('omni.setLayout', async (input) => {
    const store = await loadStore(orca)
    const session = getActiveSession(store)
    const incoming = input?.layout && typeof input.layout === 'object' ? input.layout : {}
    // Only board fields — never let client presets/sessions clobber the store shape.
    const next = normalizeSession(
      {
        id: session.id,
        name: session.name,
        updatedAt: Date.now(),
        mode: incoming.mode ?? session.mode,
        cols: incoming.cols ?? session.cols,
        rows: incoming.rows ?? session.rows,
        panes: Array.isArray(incoming.panes) ? incoming.panes : session.panes
      },
      session.name
    )
    next.id = session.id
    next.name = session.name
    Object.assign(session, next)
    session.updatedAt = Date.now()
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  orca.panels.handle('omni.listSessions', async () => {
    const store = await loadStore(orca)
    return { store: publicStore(store), layout: activeLayoutView(store) }
  })

  // Session ops are storage-only (no fleet rebuild) so New/Rename/Switch stay snappy.
  orca.panels.handle('omni.createSession', async (input) => {
    const store = await loadStore(orca)
    const name = String(input?.name || '').trim() || uniqueSessionName(store, 'Session')
    const blank = normalizeSession(
      {
        mode: 'flexible',
        cols: 1,
        rows: 1,
        panes: [makeEmptyPane(0)]
      },
      name
    )
    store.sessions.push(blank)
    store.activeSessionId = blank.id
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  orca.panels.handle('omni.switchSession', async (input) => {
    const store = await loadStore(orca)
    const id = String(input?.id || '')
    if (!store.sessions.some((s) => s.id === id)) {
      throw Object.assign(new Error('Session not found'), { code: 'invalid_params' })
    }
    store.activeSessionId = id
    await saveStore(orca, store)
    // Stale/reconcile runs on the next fleet tick — don't block the switch on catalog I/O.
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  orca.panels.handle('omni.renameSession', async (input) => {
    const store = await loadStore(orca)
    const id = String(input?.id || store.activeSessionId || '')
    const session = store.sessions.find((s) => s.id === id) || getActiveSession(store)
    const name = String(input?.name || '').trim()
    if (!name) {
      throw Object.assign(new Error('Name required'), { code: 'invalid_params' })
    }
    session.name = name
    session.updatedAt = Date.now()
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  orca.panels.handle('omni.duplicateSession', async (input) => {
    const store = await loadStore(orca)
    const id = String(input?.id || store.activeSessionId || '')
    const source = store.sessions.find((s) => s.id === id) || getActiveSession(store)
    const copyName = uniqueSessionName(store, `${source.name} copy`)
    const copy = normalizeSession(
      {
        ...structuredClone(source),
        id: undefined,
        name: copyName
      },
      copyName
    )
    store.sessions.push(copy)
    store.activeSessionId = copy.id
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  orca.panels.handle('omni.deleteSession', async (input) => {
    const store = await loadStore(orca)
    const id = String(input?.id || store.activeSessionId)
    if (store.sessions.length <= 1) {
      throw Object.assign(new Error('Keep at least one session'), { code: 'invalid_params' })
    }
    if (!store.sessions.some((s) => s.id === id)) {
      throw Object.assign(new Error('Session not found'), { code: 'invalid_params' })
    }
    store.sessions = store.sessions.filter((s) => s.id !== id)
    if (store.activeSessionId === id) {
      store.activeSessionId = store.sessions[0].id
    }
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  orca.panels.handle('omni.rebindPane', async (input) => {
    const store = await loadStore(orca)
    const session = getActiveSession(store)
    const pane = session.panes.find((p) => p.id === input?.paneId)
    if (!pane) {
      throw Object.assign(new Error('Pane not found'), { code: 'invalid_params' })
    }
    const { catalog } = await buildCatalog(orca)
    const surface = catalog.find((c) => c.id === input?.surfaceId || c.terminalId === input?.terminalId)
    if (!surface?.terminalId) {
      throw Object.assign(new Error('Surface not found'), { code: 'invalid_params' })
    }
    pane.binding = bindingFromSurface(surface)
    pane.title = pane.title || surface.label
    session.updatedAt = Date.now()
    reconcileStore(store, catalog)
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  orca.panels.handle('omni.addPane', async () => {
    const store = await loadStore(orca)
    const session = getActiveSession(store)
    if (session.panes.length >= MAX_PANES) {
      throw Object.assign(new Error(`Max ${MAX_PANES} panes`), { code: 'invalid_params' })
    }
    session.mode = 'flexible'
    session.panes.push(makeEmptyPane(session.panes.length))
    applyFlexibleGrid(session)
    session.updatedAt = Date.now()
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  orca.panels.handle('omni.removePane', async (input) => {
    const store = await loadStore(orca)
    const session = getActiveSession(store)
    const id = input?.id ? String(input.id) : session.panes[session.panes.length - 1]?.id
    if (!id || session.panes.length <= 1) {
      throw Object.assign(new Error('Keep at least one pane'), { code: 'invalid_params' })
    }
    session.mode = 'flexible'
    session.panes = session.panes.filter((p) => p.id !== id)
    if (session.panes.length === 0) session.panes = [makeEmptyPane(0)]
    applyFlexibleGrid(session)
    session.updatedAt = Date.now()
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  // Presets remain as quick templates; they also appear as sessions after migration.
  orca.panels.handle('omni.savePreset', async (input) => {
    const name = String(input?.name || '').trim() || 'Untitled'
    const store = await loadStore(orca)
    const session = getActiveSession(store)
    session.name = name
    session.updatedAt = Date.now()
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store), presetId: session.id }
  })

  orca.panels.handle('omni.loadPreset', async (input) => {
    const store = await loadStore(orca)
    const id = String(input?.id || '')
    if (!store.sessions.some((s) => s.id === id)) {
      throw Object.assign(new Error('Session not found'), { code: 'invalid_params' })
    }
    store.activeSessionId = id
    const { catalog } = await buildCatalog(orca)
    reconcileStore(store, catalog)
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  orca.panels.handle('omni.deletePreset', async (input) => {
    const store = await loadStore(orca)
    const id = String(input?.id || store.activeSessionId)
    if (store.sessions.length <= 1) {
      throw Object.assign(new Error('Keep at least one session'), { code: 'invalid_params' })
    }
    store.sessions = store.sessions.filter((s) => s.id !== id)
    if (store.activeSessionId === id) store.activeSessionId = store.sessions[0].id
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  orca.panels.handle('omni.applyGrid', async (input) => {
    const cols = clampInt(input?.cols, 1, 4, 2)
    const rows = clampInt(input?.rows, 1, 4, 2)
    const store = await loadStore(orca)
    const session = getActiveSession(store)
    // Reshape in place — keep existing pane bindings/titles/colors, only pad/trim.
    session.mode = 'fixed'
    session.cols = cols
    session.rows = rows
    session.panes = resizePanes(session.panes, cols * rows)
    session.updatedAt = Date.now()
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  orca.panels.handle('omni.focus', async (input) => {
    const terminalId = String(input?.terminalId || '')
    const workspaceId = input?.workspaceId ? String(input.workspaceId) : null
    // Default: terminal.focus only. workspace.open can reshuffle the window and
    // hide OmniView (seen with some harnesses e.g. Copilot). Opt in with openWorkspace.
    const openWorkspace = Boolean(input?.openWorkspace)
    let openedWorkspace = false
    if (openWorkspace && workspaceId && orca.host.has('workspace.open')) {
      try {
        await orca.host.call('workspace.open', { workspaceId })
        openedWorkspace = true
      } catch {
        /* best effort */
      }
    }
    if (!terminalId) {
      return { focused: false, openedWorkspace }
    }
    if (orca.host.has('terminal.focus')) {
      const result = await orca.host.call('terminal.focus', { terminalId })
      return { focused: Boolean(result?.focused), openedWorkspace }
    }
    return { focused: false, reason: 'unavailable', openedWorkspace }
  })

  orca.panels.handle('omni.openWorkspace', async (input) => {
    const workspaceId = String(input?.workspaceId || '')
    if (!workspaceId) {
      throw Object.assign(new Error('workspaceId required'), { code: 'invalid_params' })
    }
    await orca.host.call('workspace.open', { workspaceId })
    return { opened: true }
  })

  orca.panels.handle('omni.send', async (input) => {
    const terminalId = String(input?.terminalId || '')
    const text = String(input?.text ?? '')
    if (!terminalId) {
      throw Object.assign(new Error('terminalId required'), { code: 'invalid_params' })
    }
    const result = await orca.host.call('terminal.sendText', {
      terminalId,
      text,
      enter: Boolean(input?.enter)
    })
    // Re-read after a short delay so the pane updates with real screen text,
    // not any send/ack JSON envelope.
    let screen = null
    try {
      await sleep(180)
      screen = await readTerminalScreen(
        orca,
        terminalId,
        (await orca.settings.get('preferScreenCli')) !== false
      )
    } catch {
      screen = null
    }
    return {
      accepted: Boolean(result?.accepted ?? true),
      screen: screen
        ? { text: String(screen.text || ''), source: screen.source || 'stream' }
        : null
    }
  })

  orca.panels.handle('omni.copyContext', async (input) => {
    const terminalId = String(input?.terminalId || '')
    const workspaceId = input?.workspaceId ? String(input.workspaceId) : null
    let screen = null
    if (terminalId) {
      screen = await readTerminalScreen(
        orca,
        terminalId,
        (await orca.settings.get('preferScreenCli')) !== false
      )
    }
    const context = {
      workspaceId,
      terminalId: terminalId || null,
      hostId: input?.hostId ?? null,
      label: input?.label ?? null,
      kind: input?.kind ?? null,
      branch: input?.branch ?? null,
      projectName: input?.projectName ?? null,
      workspaceName: input?.workspaceName ?? null,
      screenPreview: screen?.text ? String(screen.text).slice(-4000) : null,
      at: Date.now()
    }
    return { context, text: formatContextText(context) }
  })

  orca.panels.handle('omni.readScreens', async (input, { signal }) => {
    const ids = Array.isArray(input?.terminalIds)
      ? [...new Set(input.terminalIds.map(String).filter(Boolean))].slice(0, MAX_PANES)
      : []
    const preferScreenCli = (await orca.settings.get('preferScreenCli')) !== false
    /** @type {Record<string, { text: string; source: string }>} */
    const screens = {}
    await Promise.all(
      ids.map(async (terminalId) => {
        if (signal?.aborted) return
        screens[terminalId] = await readTerminalScreen(orca, terminalId, preferScreenCli)
      })
    )
    return { screens, at: Date.now() }
  })

  ensureFleetLoop(orca)
  void pushAttentionStatus(orca)
}

function ensureFleetLoop(orca) {
  if (fleetTimer) return
  fleetTimer = setInterval(() => {
    void (async () => {
      try {
        const ms = await readFleetMs(orca)
        if (ms <= 0) return
        scheduleBroadcastCatalog(orca)
      } catch {
        /* ignore */
      }
    })()
  }, 4000)
}

let catalogBroadcastTimer = null

function scheduleBroadcastCatalog(orca) {
  clearTimeout(catalogBroadcastTimer)
  catalogBroadcastTimer = setTimeout(() => {
    void broadcastCatalog(orca).catch(() => {})
  }, 450)
}

async function broadcastCatalog(orca) {
  // Catalog I/O is slow. Always re-load the store afterward so a Clear pane
  // that landed mid-scan is not clobbered by reconcile+save of a stale copy.
  const { catalog, meta } = await buildCatalog(orca)
  const store = await loadStore(orca)
  const changed = reconcileStore(store, catalog)
  if (changed) await saveStore(orca, store)
  orca.panels.post('omni.catalog', {
    catalog,
    meta,
    layout: activeLayoutView(store),
    store: publicStore(store),
    at: Date.now()
  })
}

async function loadUi(orca) {
  try {
    const stored = await orca.host.call('storage.get', { key: UI_KEY })
    const value = stored?.value
    if (!value || typeof value !== 'object') return { textZoom: 100 }
    return {
      textZoom: clampInt(value.textZoom, 70, 150, 100)
    }
  } catch {
    return { textZoom: 100 }
  }
}

async function pushAttentionStatus(orca) {
  const needing = [...attentionByPane.values()].filter(
    (a) => a.state === 'blocked' || a.state === 'waiting'
  )
  const count = needing.length
  try {
    await orca.host.call('statusBar.update', {
      id: 'omni-attention',
      text: count > 0 ? `Omni ${count}` : 'OmniView',
      tone: count > 0 ? 'warning' : 'neutral',
      tooltip:
        count > 0
          ? `${count} agent${count === 1 ? '' : 's'} need you — open OmniView in the right sidebar`
          : 'Open OmniView from the right sidebar',
      visible: true
    })
  } catch {
    /* optional */
  }
}

function serializeAttention() {
  /** @type {Record<string, object>} */
  const out = {}
  for (const [key, value] of attentionByPane) {
    out[key] = {
      ...value,
      needsYou: value.state === 'blocked' || value.state === 'waiting'
    }
  }
  return out
}

async function readPollMs(orca) {
  return clampInt(await orca.settings.get('pollMs'), 500, 10000, 1500)
}

async function readFleetMs(orca) {
  const live = (await orca.settings.get('liveFleet')) !== false
  if (!live) return 0
  return clampInt(await orca.settings.get('fleetMs'), 2000, 60000, 5000)
}

async function loadStore(orca) {
  const stored = await orca.host.call('storage.get', { key: LAYOUT_KEY })
  return normalizeStore(stored?.value)
}

async function saveStore(orca, store) {
  await orca.host.call('storage.set', { key: LAYOUT_KEY, value: store })
}

function defaultStore() {
  // One working board by default. Extra empty "template" sessions felt like they
  // wiped bindings when switched to — use New / Duplicate + grid snaps instead.
  const main = normalizeSession(
    { mode: 'flexible', cols: 1, rows: 1, panes: [makeEmptyPane(0)] },
    'Main'
  )
  return {
    version: 3,
    activeSessionId: main.id,
    sessions: [main]
  }
}

function publicStore(store) {
  return {
    version: store.version,
    activeSessionId: store.activeSessionId,
    sessions: store.sessions.map((s) => ({
      id: s.id,
      name: s.name,
      updatedAt: s.updatedAt,
      mode: s.mode,
      cols: s.cols,
      rows: s.rows,
      paneCount: s.panes.length,
      hasBindings: s.panes.some((p) => Boolean(p.binding)),
      staleCount: s.panes.filter((p) => p.binding?.stale?.status && p.binding.stale.status !== 'ok')
        .length
    }))
  }
}

function getActiveSession(store) {
  return (
    store.sessions.find((s) => s.id === store.activeSessionId) ||
    store.sessions[0] ||
    normalizeSession({ panes: [makeEmptyPane(0)] }, 'Main')
  )
}

function uniqueSessionName(store, base) {
  const root = String(base || 'Session').trim() || 'Session'
  const taken = new Set(store.sessions.map((s) => s.name))
  if (!taken.has(root)) return root
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${root} ${i}`
    if (!taken.has(candidate)) return candidate
  }
  return `${root} ${Date.now().toString(36)}`
}

function activeLayoutView(store) {
  const session = getActiveSession(store)
  return {
    version: 3,
    mode: session.mode,
    cols: session.cols,
    rows: session.rows,
    panes: session.panes,
    activePresetId: store.activeSessionId,
    presets: store.sessions.map((s) => ({
      id: s.id,
      name: s.name,
      mode: s.mode,
      cols: s.cols,
      rows: s.rows,
      panes: s.panes
    })),
    activeSessionId: store.activeSessionId,
    sessions: publicStore(store).sessions
  }
}

function bindingFromSurface(surface) {
  return {
    workspaceId: surface.workspaceId || '',
    terminalId: surface.terminalId || '',
    kind: surface.kind === 'workspace' ? 'terminal' : surface.kind,
    label: surface.label,
    projectName: surface.projectName || null,
    workspaceName: surface.workspaceName || null,
    hostId: surface.hostId ?? null,
    hostLabel: surface.hostLabel || null,
    hostKind: surface.hostKind || null,
    agent: surface.agent || null,
    agentState: surface.agentState || null,
    branch: surface.branch || null,
    sessionId: surface.sessionId || null,
    taskTitle: surface.taskTitle || null,
    botAddress: surface.botAddress || null,
    stale: null
  }
}

function reconcileStore(store, catalog) {
  let changed = false
  for (const session of store.sessions) {
    for (const pane of session.panes) {
      const next = reconcileBinding(pane.binding, catalog)
      if (JSON.stringify(pane.binding) !== JSON.stringify(next)) {
        pane.binding = next
        changed = true
      }
    }
  }
  return changed
}

function reconcileBinding(binding, catalog) {
  if (!binding) return null
  const next = { ...binding, stale: null }

  if (binding.terminalId) {
    const hit = catalog.find((c) => c.terminalId === binding.terminalId)
    if (hit) {
      return {
        ...next,
        ...bindingFromSurface(hit),
        label: binding.label || hit.label,
        stale: { status: 'ok', reason: null, candidates: [] }
      }
    }
  }

  const sameWorkspace = binding.workspaceId
    ? catalog.filter((c) => c.workspaceId === binding.workspaceId && c.terminalId)
    : []
  if (sameWorkspace.length) {
    return {
      ...next,
      stale: {
        status: 'missing-terminal',
        reason: 'Workspace is still around, but this terminal/agent session is gone.',
        candidates: sameWorkspace.slice(0, 8).map((c) => ({
          id: c.id,
          terminalId: c.terminalId,
          label: c.label,
          kind: c.kind
        }))
      }
    }
  }

  const soft = catalog
    .filter((c) => c.terminalId)
    .filter((c) => {
      if (binding.botAddress && c.botAddress === binding.botAddress) return true
      if (
        binding.label &&
        c.label &&
        binding.label.toLowerCase() === c.label.toLowerCase() &&
        (binding.hostId == null || binding.hostId === c.hostId)
      ) {
        return true
      }
      if (
        binding.workspaceName &&
        c.workspaceName &&
        binding.workspaceName === c.workspaceName &&
        binding.projectName &&
        c.projectName === binding.projectName
      ) {
        return true
      }
      return false
    })

  return {
    ...next,
    stale: {
      status: 'missing-workspace',
      reason:
        'Worktree/workspace looks closed or is off this fleet snapshot. Binding is kept so it can reconnect if it returns.',
      candidates: soft.slice(0, 8).map((c) => ({
        id: c.id,
        terminalId: c.terminalId,
        label: c.label,
        kind: c.kind,
        workspaceName: c.workspaceName
      }))
    }
  }
}

function makeEmptyPanes(count) {
  return Array.from({ length: count }, (_, i) => makeEmptyPane(i))
}

function makeEmptyPane(index) {
  return {
    id: `pane-${Date.now().toString(36)}-${index + 1}`,
    title: '',
    borderColor: BORDER_PALETTE[index % BORDER_PALETTE.length],
    binding: null
  }
}

function gridForCount(n) {
  const count = Math.max(1, Math.min(MAX_PANES, n))
  if (count <= 1) return { cols: 1, rows: 1 }
  if (count === 2) return { cols: 2, rows: 1 }
  if (count === 3) return { cols: 3, rows: 1 }
  if (count === 4) return { cols: 2, rows: 2 }
  if (count <= 6) return { cols: 3, rows: 2 }
  if (count <= 9) return { cols: 3, rows: 3 }
  if (count <= 12) return { cols: 4, rows: 3 }
  return { cols: 4, rows: 4 }
}

function applyFlexibleGrid(layout) {
  const { cols, rows } = gridForCount(layout.panes.length)
  layout.cols = cols
  layout.rows = rows
}

function normalizeStore(raw) {
  if (!raw || typeof raw !== 'object') return defaultStore()

  // v3 store
  if (Array.isArray(raw.sessions) && raw.sessions.length) {
    const sessions = raw.sessions.map((s, i) =>
      normalizeSession(s, s?.name || `Session ${i + 1}`)
    )
    const activeSessionId = sessions.some((s) => s.id === raw.activeSessionId)
      ? raw.activeSessionId
      : sessions[0].id
    return { version: 3, activeSessionId, sessions }
  }

  // Legacy v1/v2 flat layout (+ presets) → sessions
  const sessions = []
  const main = normalizeSession(raw, raw.name || 'Main')
  sessions.push(main)
  if (Array.isArray(raw.presets)) {
    for (const preset of raw.presets) {
      if (!preset || typeof preset !== 'object') continue
      sessions.push(normalizeSession(preset, preset.name || 'Preset'))
    }
  }
  // Dedupe by id
  const byId = new Map()
  for (const s of sessions) byId.set(s.id, s)
  const list = [...byId.values()]
  return {
    version: 3,
    activeSessionId: list[0].id,
    sessions: list
  }
}

function normalizeSession(raw, fallbackName = 'Session') {
  const source = raw && typeof raw === 'object' ? raw : {}
  let panes = Array.isArray(source.panes)
    ? source.panes.map(normalizePane).filter(Boolean)
    : []
  if (panes.length === 0) panes = [makeEmptyPane(0)]
  panes = panes.slice(0, MAX_PANES)

  const mode = source.mode === 'fixed' ? 'fixed' : 'flexible'
  let cols
  let rows
  if (mode === 'fixed') {
    cols = clampInt(source.cols, 1, 4, 2)
    rows = clampInt(source.rows, 1, 4, 2)
    panes = resizePanes(panes, cols * rows)
  } else {
    const g = gridForCount(panes.length)
    cols = g.cols
    rows = g.rows
  }

  return {
    id: String(source.id || `session-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`),
    name: String(source.name || fallbackName),
    updatedAt: Number(source.updatedAt) || Date.now(),
    mode,
    cols,
    rows,
    panes
  }
}

function normalizePane(pane, index = 0) {
  if (!pane || typeof pane !== 'object') return null
  let binding = null
  if (pane.binding && typeof pane.binding === 'object') {
    binding = {
      workspaceId: String(pane.binding.workspaceId || ''),
      terminalId: String(pane.binding.terminalId || ''),
      kind: ['terminal', 'agent', 'bot'].includes(pane.binding.kind)
        ? pane.binding.kind
        : 'terminal',
      label: String(pane.binding.label || pane.binding.terminalId || pane.binding.workspaceId || 'Surface'),
      projectName: pane.binding.projectName ? String(pane.binding.projectName) : null,
      workspaceName: pane.binding.workspaceName ? String(pane.binding.workspaceName) : null,
      hostId: pane.binding.hostId != null ? String(pane.binding.hostId) : null,
      hostLabel: pane.binding.hostLabel ? String(pane.binding.hostLabel) : null,
      hostKind: pane.binding.hostKind ? String(pane.binding.hostKind) : null,
      agent: pane.binding.agent ? String(pane.binding.agent) : null,
      agentState: pane.binding.agentState ? String(pane.binding.agentState) : null,
      branch: pane.binding.branch ? String(pane.binding.branch) : null,
      sessionId: pane.binding.sessionId ? String(pane.binding.sessionId) : null,
      taskTitle: pane.binding.taskTitle ? String(pane.binding.taskTitle) : null,
      botAddress: pane.binding.botAddress ? String(pane.binding.botAddress) : null,
      stale: pane.binding.stale && typeof pane.binding.stale === 'object' ? pane.binding.stale : null
    }
    // Keep orphaned bindings (closed worktrees) so sessions can reconnect later.
    if (!binding.workspaceId && !binding.terminalId && !binding.botAddress) {
      binding = null
    }
  }
  return {
    id: String(pane.id || `pane-${index + 1}`),
    title: String(pane.title || ''),
    borderColor: String(pane.borderColor || BORDER_PALETTE[index % BORDER_PALETTE.length]),
    binding
  }
}

function resizePanes(panes, size) {
  const next = panes.slice(0, size).map((p, i) => normalizePane(p, i)).filter(Boolean)
  while (next.length < size) next.push(makeEmptyPane(next.length))
  return next
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function hostMeta(hostId) {
  if (hostId == null || hostId === '' || hostId === 'local') {
    return { hostId: hostId ?? 'local', hostKind: 'local', hostLabel: 'Local' }
  }
  const id = String(hostId)
  if (id.startsWith('ssh:')) {
    return { hostId: id, hostKind: 'ssh', hostLabel: `SSH · ${id.slice(4) || id}` }
  }
  if (id.startsWith('runtime:')) {
    return { hostId: id, hostKind: 'runtime', hostLabel: `Remote · ${id.slice(8) || id}` }
  }
  return { hostId: id, hostKind: 'remote', hostLabel: id }
}

function classifyKind(agent, termTitle) {
  if (!agent) return 'terminal'
  const task = agent.task
  const title = `${agent.title || ''} ${termTitle || ''} ${agent.agent || ''} ${task?.title || ''}`
  if (task || /\bbot\b/i.test(title) || /worker/i.test(title)) return 'bot'
  return 'agent'
}

async function buildCatalog(orca) {
  /** @type {Array<object>} */
  const catalog = []
  /** @type {string[]} */
  const warnings = []
  let workspaces = []
  let projects = []

  try {
    const listed = await orca.host.call('workspace.list', { includeStatus: true })
    workspaces = Array.isArray(listed?.workspaces) ? listed.workspaces : []
    if (listed?.truncated || listed?.statusTruncated) {
      warnings.push('Workspace list was truncated by Orca')
    }
  } catch (error) {
    orca.log(`workspace.list failed: ${error?.message || error}`)
    return {
      catalog,
      meta: {
        warnings: [`workspace.list failed: ${error?.message || error}`],
        localWorkspaces: 0,
        remoteWorkspaces: 0,
        hosts: [],
        agents: 0,
        bots: 0,
        terminals: 0
      }
    }
  }

  try {
    if (orca.host.has('project.list')) {
      const listed = await orca.host.call('project.list', {})
      projects = Array.isArray(listed?.projects) ? listed.projects : []
    }
  } catch {
    projects = []
  }

  const projectById = new Map(projects.map((p) => [p.id, p]))
  const maxPerWs = clampInt(await orca.settings.get('maxCatalogTerminals'), 1, 50, 50)

  const ordered = [...workspaces].sort((a, b) => {
    const score = (w) => {
      const s = w.status
      if (!s) return 0
      if (s.state === 'permission') return 4
      if (s.state === 'working') return 3
      if (s.unread) return 2
      if (s.state === 'active') return 1
      return 0
    }
    return score(b) - score(a)
  })

  /** @type {Set<string>} */
  const seenTerminals = new Set()

  for (const ws of ordered) {
    const project = ws.projectId ? projectById.get(ws.projectId) : null
    const projectName = project?.name || ws.project || null
    const host = hostMeta(ws.hostId)

    let terminals = []
    try {
      if (orca.host.has('terminal.list')) {
        const listed = await orca.host.call('terminal.list', { workspaceId: ws.id })
        terminals = Array.isArray(listed?.terminals) ? listed.terminals.slice(0, maxPerWs) : []
      }
    } catch (error) {
      warnings.push(`terminal.list failed on ${ws.name} (${host.hostLabel})`)
      terminals = []
    }

    /** @type {Map<string, object>} */
    const agentsByTerminal = new Map()
    /** @type {object[]} */
    const agents = []
    try {
      if (orca.host.has('agents.list')) {
        const listed = await orca.host.call('agents.list', { workspaceId: ws.id })
        for (const agent of listed?.agents || []) {
          agents.push(agent)
          if (agent?.terminalId) agentsByTerminal.set(agent.terminalId, agent)
        }
      }
    } catch {
      /* remote / odd ids can refuse — keep terminals */
    }

    for (const term of terminals) {
      const agent = agentsByTerminal.get(term.id)
      const kind = classifyKind(agent, term.title)
      seenTerminals.add(term.id)
      catalog.push({
        id: `${ws.id}::${term.id}`,
        workspaceId: ws.id,
        terminalId: term.id,
        kind,
        label: agent?.title || term.title || term.id,
        title: term.title || null,
        agent: agent?.agent || null,
        agentState: agent?.state || null,
        sessionId: agent?.sessionId || null,
        taskTitle: agent?.task?.title || null,
        projectName,
        projectId: ws.projectId || null,
        workspaceName: ws.name,
        workspaceKind: ws.kind,
        hostId: host.hostId,
        hostKind: host.hostKind,
        hostLabel: host.hostLabel,
        branch: ws.branch ?? null,
        status: ws.status || null
      })
    }

    // Agents reported without a matching terminal.list row (common on some remotes).
    for (const agent of agents) {
      if (!agent?.terminalId || seenTerminals.has(agent.terminalId)) continue
      seenTerminals.add(agent.terminalId)
      const kind = classifyKind(agent, agent.title)
      catalog.push({
        id: `${ws.id}::${agent.terminalId}`,
        workspaceId: ws.id,
        terminalId: agent.terminalId,
        kind,
        label: agent.title || agent.agent || agent.terminalId,
        title: agent.title || null,
        agent: agent.agent || null,
        agentState: agent.state || null,
        sessionId: agent.sessionId || null,
        taskTitle: agent.task?.title || null,
        projectName,
        projectId: ws.projectId || null,
        workspaceName: ws.name,
        workspaceKind: ws.kind,
        hostId: host.hostId,
        hostKind: host.hostKind,
        hostLabel: host.hostLabel,
        branch: ws.branch ?? null,
        status: ws.status || null
      })
    }

    // Skip empty worktrees — OmniView binds terminals/agents/bots, not bare workspaces.
    // Workspace names still appear as group labels on real surfaces.
  }

  // CLI enrichment: bots + worktrees the host API may omit (paired remotes).
  const cli = await enrichFromCli(orca, catalog, seenTerminals, warnings)

  // Fleet = bindable surfaces only (need a terminal to preview/send).
  const bindable = catalog.filter((c) => Boolean(c.terminalId))

  const hosts = [...new Set(bindable.map((c) => c.hostLabel).filter(Boolean))]
  const localWorkspaces = workspaces.filter((w) => hostMeta(w.hostId).hostKind === 'local').length
  const remoteFromApi = workspaces.length - localWorkspaces
  const remoteFromCatalog = bindable.filter((c) => c.hostKind && c.hostKind !== 'local').length

  if (remoteFromApi === 0 && remoteFromCatalog === 0) {
    warnings.push(
      'No remote/runtime hosts in fleet yet. Paired Remote Orca Server workspaces need host API 1.11+ or CLI discovery; SSH remotes appear when Orca lists them.'
    )
  }

  return {
    catalog: bindable,
    meta: {
      warnings: warnings.slice(0, 16),
      localWorkspaces,
      remoteWorkspaces: Math.max(remoteFromApi, remoteFromCatalog > 0 ? remoteFromCatalog : remoteFromApi),
      hosts,
      agents: bindable.filter((c) => c.kind === 'agent').length,
      bots: bindable.filter((c) => c.kind === 'bot').length,
      terminals: bindable.filter((c) => c.kind === 'terminal').length,
      workspaces: workspaces.length,
      cliBots: cli.bots,
      cliWorktrees: cli.worktrees,
      apiMinor: orca.api?.minor ?? null
    }
  }
}

/**
 * Merge `orca bot list` / `orca bot work list` / `orca worktree ps` into the catalog.
 * Bots are not a host-API surface; paired remotes are often missing from workspace.list on clients.
 */
async function enrichFromCli(orca, catalog, seenTerminals, warnings) {
  let bots = 0
  let worktrees = 0

  const botList = await runOrcaJson(['bot', 'list', '--json'])
  const botRows = extractArray(botList, ['bots', 'items', 'value'])
  if (botList == null) {
    warnings.push('orca bot list unavailable — bot catalog may be empty')
  }

  for (const bot of botRows) {
    const name = bot.name || bot.id || bot.slug || bot.address
    if (!name) continue
    bots += 1
    const on = bot.on || bot.host || bot.hostId || bot.environment || null
    const host = hostMeta(
      on
        ? String(on).startsWith('ssh:') || String(on).startsWith('runtime:')
          ? String(on)
          : String(on) === 'local'
            ? 'local'
            : `runtime:${on}`
        : 'local'
    )
    const id = `bot:${name}`
    if (catalog.some((c) => c.id === id || (c.kind === 'bot' && c.label === name))) continue
    catalog.push({
      id,
      workspaceId: bot.workspaceId || bot.worktreeId || null,
      terminalId: bot.terminalId || null,
      kind: 'bot',
      label: name,
      title: bot.purpose || bot.title || null,
      agent: bot.agent || null,
      agentState: bot.state || bot.status || null,
      sessionId: null,
      taskTitle: firstParagraph(bot.purpose || bot.soul || ''),
      projectName: 'Bots',
      projectId: null,
      workspaceName: name,
      workspaceKind: 'bot',
      hostId: host.hostId,
      hostKind: host.hostKind,
      hostLabel: host.hostLabel,
      branch: null,
      status: null,
      botAddress: bot.address || name,
      source: 'cli-bot-list'
    })

    // Workers for this bot
    const work = await runOrcaJson(['bot', 'work', 'list', '--bot', String(name), '--json'])
    const workers = extractArray(work, ['workers', 'work', 'items', 'value'])
    for (const worker of workers) {
      worktrees += 1
      const wid = worker.worktreeId || worker.workspaceId || worker.id
      const tid = worker.terminalId || null
      const label = worker.title || worker.name || worker.task || `worker · ${name}`
      const entryId = tid ? `${wid || name}::${tid}` : `bot-work:${name}:${wid || label}`
      if (tid && seenTerminals.has(tid)) {
        // Upgrade existing row to bot
        const existing = catalog.find((c) => c.terminalId === tid)
        if (existing) {
          existing.kind = 'bot'
          existing.taskTitle = existing.taskTitle || label
          existing.projectName = existing.projectName || `Bot · ${name}`
        }
        continue
      }
      if (tid) seenTerminals.add(tid)
      catalog.push({
        id: entryId,
        workspaceId: wid || null,
        terminalId: tid,
        kind: 'bot',
        label,
        title: label,
        agent: worker.agent || bot.agent || null,
        agentState: worker.state || worker.status || null,
        sessionId: worker.sessionId || null,
        taskTitle: worker.task || label,
        projectName: `Bot · ${name}`,
        projectId: null,
        workspaceName: worker.worktreeName || wid || name,
        workspaceKind: 'worktree',
        hostId: host.hostId,
        hostKind: host.hostKind,
        hostLabel: host.hostLabel,
        branch: worker.branch || null,
        status: null,
        botAddress: bot.address || name,
        source: 'cli-bot-work'
      })
    }
  }

  const ps = await runOrcaJson(['worktree', 'ps', '--json'])
  const rows = extractArray(ps, ['worktrees', 'workspaces', 'items', 'value'])
  if (ps == null) {
    warnings.push('orca worktree ps unavailable — remote CLI discovery skipped')
  }
  for (const row of rows) {
    worktrees += 1
    // Count remotes for meta/warnings only. OmniView does not list bare workspaces —
    // there is nothing to bind until a terminal/agent/bot surface exists.
    const wsId = row.id || row.workspaceId || row.worktreeId
    if (!wsId) continue
    const terminalId =
      row.terminalId ||
      row.activeTerminalId ||
      row.primaryTerminalId ||
      row.agentTerminalId ||
      null
    if (!terminalId || seenTerminals.has(String(terminalId))) continue
    const hostId =
      row.hostId ||
      row.host ||
      (row.executionHostId ? String(row.executionHostId) : null) ||
      (row.environment && row.environment !== 'local' ? `runtime:${row.environment}` : 'local')
    const host = hostMeta(hostId)
    seenTerminals.add(String(terminalId))
    catalog.push({
      id: `${wsId}::${terminalId}`,
      workspaceId: wsId,
      terminalId: String(terminalId),
      kind: classifyKind(
        { agent: row.agent, title: row.name },
        row.name || row.displayName || ''
      ),
      label: row.name || row.displayName || String(terminalId),
      title: row.comment || null,
      agent: row.agent || null,
      agentState: row.workspaceStatus || row.status || null,
      sessionId: row.sessionId || null,
      taskTitle: null,
      projectName: row.project || row.repo || 'CLI worktrees',
      projectId: row.repoId || null,
      workspaceName: row.name || row.displayName || wsId,
      workspaceKind: row.kind || 'worktree',
      hostId: host.hostId,
      hostKind: host.hostKind,
      hostLabel: host.hostLabel,
      branch: row.branch || null,
      status: null,
      source: 'cli-worktree-ps'
    })
  }

  return { bots, worktrees }
}

function firstParagraph(text) {
  const t = String(text || '').trim()
  if (!t) return null
  return t.split(/\n\n/)[0].slice(0, 160)
}

function extractArray(payload, keys) {
  if (!payload) return []
  if (Array.isArray(payload)) return payload
  for (const key of keys) {
    if (Array.isArray(payload[key])) return payload[key]
  }
  // Some CLI envelopes: { ok: true, data: { bots: [...] } }
  if (payload.data && typeof payload.data === 'object') {
    for (const key of keys) {
      if (Array.isArray(payload.data[key])) return payload.data[key]
    }
    if (Array.isArray(payload.data)) return payload.data
  }
  return []
}

function runOrcaJson(args) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn('orca', [...args, '--environment', 'local'], {
        cwd: '/',
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch {
      resolve(null)
      return
    }
    const chunks = []
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      resolve(null)
    }, 8000)
    child.stdout.on('data', (d) => chunks.push(d))
    child.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        resolve(null)
        return
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve(null)
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        resolve(null)
      }
    })
  })
}

function formatContextText(context) {
  const lines = [
    `OmniView context`,
    `kind: ${context.kind || 'unknown'}`,
    `label: ${context.label || ''}`,
    `workspace: ${context.workspaceName || context.workspaceId || ''}`,
    `project: ${context.projectName || ''}`,
    `branch: ${context.branch || ''}`,
    `host: ${context.hostId || ''}`,
    `terminalId: ${context.terminalId || ''}`,
    `workspaceId: ${context.workspaceId || ''}`,
    ''
  ]
  if (context.screenPreview) {
    lines.push('--- screen (tail) ---', context.screenPreview)
  }
  return lines.join('\n')
}

/**
 * Orca CLI `terminal read --json` shape is usually:
 *   { ok, result: { terminal: { tail: string[], source, ... } } }
 *   or { terminal: { tail: string[], source } }
 * Host `terminal.read` is usually: { lines: string[], truncated }
 * Never return raw JSON envelopes to the panel.
 */
function coerceScreenText(value, depth = 0) {
  if (value == null || depth > 6) return ''
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        return coerceScreenText(JSON.parse(trimmed), depth + 1)
      } catch {
        // Not JSON — treat as terminal text (may still contain `{` fragments).
        return looksLikeJsonEnvelope(trimmed) ? '' : value
      }
    }
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v === 'string' || typeof v === 'number')) {
      return value.map(String).join('\n')
    }
    return value.map((v) => coerceScreenText(v, depth + 1)).filter(Boolean).join('\n')
  }
  if (typeof value === 'object') {
    // Prefer real screen payloads before metadata envelopes.
    if (value.result != null) {
      const fromResult = coerceScreenText(value.result, depth + 1)
      if (fromResult) return fromResult
    }
    if (value.terminal != null) {
      const fromTerm = coerceScreenText(value.terminal, depth + 1)
      if (fromTerm) return fromTerm
    }
    if (Array.isArray(value.tail)) {
      return value.tail
        .map((line) => (typeof line === 'string' ? line : coerceScreenText(line, depth + 1)))
        .join('\n')
    }
    if (typeof value.tail === 'string') return value.tail
    if (Array.isArray(value.lines)) {
      return value.lines
        .map((line) => (typeof line === 'string' ? line : coerceScreenText(line, depth + 1)))
        .join('\n')
    }
    if (typeof value.lines === 'string') return value.lines
    for (const key of ['screen', 'text', 'output', 'content', 'data', 'draft', 'preview']) {
      if (value[key] == null) continue
      if (typeof value[key] === 'string' && value[key].trim()) return value[key]
      const nested = coerceScreenText(value[key], depth + 1)
      if (nested) return nested
    }
    // Send/ack style envelopes — not screen content.
    if ('accepted' in value && Object.keys(value).length <= 3) return ''
    if (value.error || value.message) return String(value.error || value.message)
  }
  return ''
}

function looksLikeJsonEnvelope(text) {
  return (
    /"ok"\s*:/.test(text) ||
    /"result"\s*:/.test(text) ||
    /"terminal"\s*:/.test(text) ||
    /"accepted"\s*:/.test(text)
  )
}

function screenMeta(value) {
  const term = value?.result?.terminal || value?.terminal || value
  const source =
    (term && typeof term === 'object' && term.source) ||
    value?.source ||
    null
  return source
}

async function readTerminalScreen(orca, terminalId, preferScreenCli) {
  const attempts = []

  if (preferScreenCli) {
    const screen = await tryCliRead(terminalId, { screen: true })
    if (screen) {
      const text = coerceScreenText(screen.payload)
      if (text.trim()) {
        return {
          text,
          source: screenMeta(screen.payload) || screen.source || 'screen'
        }
      }
      attempts.push(`cli --screen empty (${screenMeta(screen.payload) || screen.source})`)
    } else {
      attempts.push('cli --screen unavailable')
    }

    const streamCli = await tryCliRead(terminalId, { screen: false })
    if (streamCli) {
      const text = coerceScreenText(streamCli.payload)
      if (text.trim()) {
        return { text, source: screenMeta(streamCli.payload) || 'stream' }
      }
      attempts.push('cli stream empty')
    } else {
      attempts.push('cli stream unavailable')
    }
  }

  try {
    const result = await orca.host.call('terminal.read', { terminalId, maxLines: 200 })
    const text = coerceScreenText(result)
    if (text.trim()) {
      return { text, source: result?.source || 'host-stream' }
    }
    attempts.push('host terminal.read empty')
  } catch (error) {
    attempts.push(`host terminal.read: ${error?.message || error}`)
  }

  return {
    text: `// no terminal output yet for ${terminalId}\n// ${attempts.join(' · ')}`,
    source: 'empty'
  }
}

function tryCliRead(terminalId, { screen }) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }

    const argv = screen
      ? ['terminal', 'read', '--terminal', String(terminalId), '--screen', '--json']
      : ['terminal', 'read', '--terminal', String(terminalId), '--json']

    let child
    try {
      child = spawn('orca', argv, {
        cwd: '/',
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch {
      finish(null)
      return
    }

    const chunks = []
    const errChunks = []
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      finish(null)
    }, 4000)

    child.stdout.on('data', (d) => chunks.push(d))
    child.stderr.on('data', (d) => errChunks.push(d))
    child.on('error', () => {
      clearTimeout(timer)
      finish(null)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (code !== 0 || !raw) {
        finish(null)
        return
      }
      try {
        const parsed = JSON.parse(raw)
        finish({
          payload: parsed,
          source: screen ? 'screen' : 'stream',
          stderr: Buffer.concat(errChunks).toString('utf8')
        })
      } catch {
        finish({
          payload: raw,
          source: screen ? 'screen-raw' : 'stream-raw',
          stderr: Buffer.concat(errChunks).toString('utf8')
        })
      }
    })
  })
}
