/**
 * OmniView worker — fleet catalog (local + remote), screens, flexible layouts, attention.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

const LAYOUT_KEY = 'omni.layout'
const MAX_PANES = 16
const PLUGIN_VERSION = '1.3.12'

/**
 * Agent ids Orca's host API accepts for launch/resume (plus a few aliases we
 * normalize). Used when agents.list has not reported yet — common for Codex
 * until its next turn — so terminal title / agentIdentity still classify.
 * @see agent.resume in plugin-host-api.md
 */
const KNOWN_AGENT_IDS = [
  'claude',
  'codebuddy',
  'codex',
  'qoder',
  'qoder-cn',
  'qwen-code',
  'gemini',
  'antigravity',
  'opencode',
  'opencode2',
  'pi',
  'mimo-code',
  'droid',
  'grok',
  'devin',
  'omp',
  'prime-agent',
  'copilot',
  'cursor',
  'kimi',
  'muse',
  'zcode',
  'dsh',
  'jcode',
  'kiro',
  'hermes',
  'composer',
  'ollama',
  'gpt'
]

const KNOWN_AGENT_IDS_BY_LENGTH = [...KNOWN_AGENT_IDS].sort((a, b) => b.length - a.length)

const AGENT_ALIASES = {
  'github-copilot': 'copilot',
  github_copilot: 'copilot',
  'openai-codex': 'codex',
  openai: 'codex',
  'claude-code': 'claude',
  claude_code: 'claude',
  'qwen': 'qwen-code',
  'open-code': 'opencode',
  'open_code': 'opencode'
}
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
      textZoom: clampInt(input?.textZoom, 50, 160, current.textZoom || 100)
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
    const botAddress = String(input?.botAddress || '').replace(/^bot:/, '')
    const text = String(input?.text ?? '')
    if (!terminalId && !botAddress) {
      throw Object.assign(new Error('terminalId or botAddress required'), {
        code: 'invalid_params'
      })
    }

    // Chat bots have no term_ handle — mail via orchestration CLI.
    if (!terminalId && botAddress) {
      const hostId = String(input?.hostId || '')
      const on =
        hostId.startsWith('runtime:') ? hostId.slice('runtime:'.length) : null
      const args = [
        'orchestration',
        'send',
        '--to',
        `bot:${botAddress}`,
        '--type',
        'question',
        '--subject',
        'OmniView',
        '--body',
        text,
        '--json'
      ]
      const mailed = await runOrcaJsonDetailed(args, {
        on: on || undefined,
        timeoutMs: 12000
      })
      if (!mailed.ok) {
        throw Object.assign(new Error(mailed.error || 'bot send failed'), {
          code: 'action_failed'
        })
      }
      return { accepted: true, screen: null, via: 'orchestration' }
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
      textZoom: clampInt(value.textZoom, 50, 160, 100)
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

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Exact / alias normalize — no fuzzy title matching. */
function normalizeAgentIdExact(value) {
  if (value == null) return null
  const raw = String(value).trim().toLowerCase()
  if (!raw) return null
  if (AGENT_ALIASES[raw]) return AGENT_ALIASES[raw]
  if (KNOWN_AGENT_IDS.includes(raw)) return raw
  return null
}

/**
 * Infer an agent id from identity fields and titles.
 * Prefers exact ids; falls back to whole-word matches against known agents
 * (longest first so qoder-cn wins over qoder).
 */
function inferAgentId(...parts) {
  for (const part of parts) {
    const exact = normalizeAgentIdExact(part)
    if (exact) return exact
  }
  const blob = parts
    .filter((p) => p != null && String(p).trim())
    .map((p) => String(p))
    .join(' · ')
  if (!blob) return null
  for (const id of KNOWN_AGENT_IDS_BY_LENGTH) {
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(id)}(?:[^a-z0-9]|$)`, 'i')
    if (re.test(blob)) return id
  }
  return null
}

/**
 * Merge agents.list row with terminal.list / CLI row fields.
 * Codex often missing from agents.list until it reports — agentIdentity/title still count.
 */
function resolveSurfaceAgent(term, listedAgent) {
  const fromList =
    listedAgent?.agent || listedAgent?.agentKind || listedAgent?.agentId || null
  const fromTerm =
    term?.agentIdentity ||
    term?.agent ||
    term?.agentKind ||
    term?.agentType ||
    term?.agentName ||
    null
  const agentId =
    normalizeAgentIdExact(fromList) ||
    normalizeAgentIdExact(fromTerm) ||
    inferAgentId(
      fromList,
      fromTerm,
      listedAgent?.title,
      term?.paneTitle,
      term?.title,
      term?.name,
      listedAgent?.name
    )
  const task = listedAgent?.task
  const hay = [
    listedAgent?.title,
    term?.paneTitle,
    term?.title,
    term?.name,
    agentId,
    task?.title,
    listedAgent?.kind
  ]
    .filter(Boolean)
    .join(' ')
  const botSignal =
    Boolean(task) ||
    /\bbot\b/i.test(hay) ||
    /\bworker\b/i.test(hay) ||
    String(listedAgent?.kind || '').toLowerCase() === 'bot'
  return {
    agentId,
    title: listedAgent?.title || term?.paneTitle || term?.title || term?.name || null,
    state: listedAgent?.state || listedAgent?.agentState || null,
    sessionId: listedAgent?.sessionId || listedAgent?.orcaSessionId || null,
    taskTitle: task?.title || null,
    botSignal
  }
}

function classifyKindFromResolved(resolved) {
  if (!resolved) return 'terminal'
  if (resolved.botSignal) return 'bot'
  if (resolved.agentId) return 'agent'
  return 'terminal'
}

/** @deprecated shape kept for call sites that still pass a raw agents.list row */
function classifyKind(agent, termTitle) {
  if (!agent && !termTitle) return 'terminal'
  return classifyKindFromResolved(
    resolveSurfaceAgent({ title: termTitle }, agent && typeof agent === 'object' ? agent : null)
  )
}

function upgradeCatalogSurface(catalog, terminalId, patch) {
  if (!terminalId) return false
  const existing = catalog.find((c) => c.terminalId === String(terminalId))
  if (!existing) return false
  if (patch.kind && (existing.kind === 'terminal' || patch.kind === 'bot')) {
    existing.kind = patch.kind
  }
  if (patch.agent && !existing.agent) existing.agent = patch.agent
  if (patch.agent && existing.agent !== patch.agent) {
    // Prefer a known agent id over a stale/empty value.
    const next = normalizeAgentIdExact(patch.agent) || patch.agent
    const prev = normalizeAgentIdExact(existing.agent)
    if (!prev && next) existing.agent = next
  }
  if (patch.agentState && !existing.agentState) existing.agentState = patch.agentState
  if (patch.sessionId && !existing.sessionId) existing.sessionId = patch.sessionId
  if (patch.taskTitle && !existing.taskTitle) existing.taskTitle = patch.taskTitle
  if (patch.label && existing.label === existing.terminalId) existing.label = patch.label
  if (patch.botAddress) existing.botAddress = existing.botAddress || patch.botAddress
  if (patch.projectName && (!existing.projectName || existing.projectName === 'CLI worktrees')) {
    existing.projectName = patch.projectName
  }
  return true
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
      const listed = agentsByTerminal.get(term.id) || null
      const resolved = resolveSurfaceAgent(term, listed)
      const kind = classifyKindFromResolved(resolved)
      seenTerminals.add(term.id)
      catalog.push({
        id: `${ws.id}::${term.id}`,
        workspaceId: ws.id,
        terminalId: term.id,
        kind,
        label: resolved.title || term.title || term.id,
        title: term.title || null,
        agent: resolved.agentId,
        agentState: resolved.state,
        sessionId: resolved.sessionId,
        taskTitle: resolved.taskTitle,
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
      const resolved = resolveSurfaceAgent({ title: agent.title }, agent)
      const kind = classifyKindFromResolved(resolved)
      catalog.push({
        id: `${ws.id}::${agent.terminalId}`,
        workspaceId: ws.id,
        terminalId: agent.terminalId,
        kind,
        label: resolved.title || agent.agent || agent.terminalId,
        title: agent.title || null,
        agent: resolved.agentId,
        agentState: resolved.state,
        sessionId: resolved.sessionId,
        taskTitle: resolved.taskTitle,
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

  // Terminals/agents need a terminal handle; bots can bind by botAddress (chat send).
  const bindable = catalog.filter(
    (c) => Boolean(c.terminalId) || (c.kind === 'bot' && Boolean(c.botAddress || c.sessionId))
  )

  const hosts = [...new Set(bindable.map((c) => c.hostLabel).filter(Boolean))]
  const localWorkspaces = workspaces.filter((w) => hostMeta(w.hostId).hostKind === 'local').length
  const remoteFromApi = workspaces.filter((w) => {
    const kind = hostMeta(w.hostId).hostKind
    return kind && kind !== 'local'
  }).length
  const remoteFromCatalog = bindable.filter((c) => c.hostKind && c.hostKind !== 'local').length

  if (remoteFromApi === 0 && remoteFromCatalog === 0) {
    warnings.push(
      'No remote surfaces yet. Check `orca host list --json` for kind:environment rows, then Refresh fleet.'
    )
  }
  if (cli.bots > 0 && bindable.filter((c) => c.kind === 'bot').length === 0) {
    warnings.push(
      `Found ${cli.bots} bot(s) via CLI but none were bindable after unwrap — see plugin logs / fleet warnings.`
    )
  }

  return {
    catalog: bindable,
    meta: {
      warnings: warnings.slice(0, 20),
      localWorkspaces,
      remoteWorkspaces: Math.max(remoteFromApi, remoteFromCatalog),
      hosts,
      agents: bindable.filter((c) => c.kind === 'agent').length,
      bots: bindable.filter((c) => c.kind === 'bot').length,
      terminals: bindable.filter((c) => c.kind === 'terminal').length,
      workspaces: workspaces.length,
      cliBots: cli.bots,
      cliWorktrees: cli.worktrees,
      cliRoutes: cli.routes || 0,
      cliOk: cli.cliOk,
      apiMinor: orca.api?.minor ?? null
    }
  }
}

/**
 * Merge CLI fleet rows into the catalog.
 *
 * Important: paired Remote Orca Servers are NOT visible under `--environment local`.
 * Older OmniView always forced that flag, so remotes/bots never appeared for drag.
 * We now fan out `worktree ps` / `agent list` across `orca host list` targets, and
 * resolve bot workers with the bot's own `--on` / environment route.
 */
async function enrichFromCli(orca, catalog, seenTerminals, warnings) {
  let bots = 0
  let worktrees = 0

  // Probe CLI once so empty fleet gets a useful warning (PATH / AppImage / timeout).
  if (!cliProbe) {
    cliProbe = await runOrcaJsonDetailed(['host', 'list', '--json'], { timeoutMs: 6000 })
  }
  if (!cliProbe.ok) {
    warnings.push(
      `orca CLI unavailable (${cliProbe.error || 'unknown'}). Remotes/bots need the desktop CLI on PATH for the plugin worker.`
    )
  }

  const routes = await listCliRoutes(warnings)

  // Fan out host scans in parallel — sequential ps/agent-list was multi-second per host.
  await Promise.all(
    routes.map(async (route) => {
      const [wt, ag] = await Promise.all([
        ingestWorktreePs(catalog, seenTerminals, warnings, route),
        ingestAgentList(catalog, seenTerminals, warnings, route)
      ])
      worktrees += wt + ag
    })
  )

  bots += await ingestBots(catalog, seenTerminals, warnings, routes)

  // Parallel host scans can rare-dupe the same terminalId — keep the richest row.
  dedupeCatalogByTerminal(catalog)

  return { bots, worktrees, routes: routes.length, cliOk: Boolean(cliProbe?.ok) }
}

function dedupeCatalogByTerminal(catalog) {
  /** @type {Map<string, number>} */
  const indexByKey = new Map()
  for (let i = 0; i < catalog.length; i += 1) {
    const row = catalog[i]
    const key = row.terminalId
      ? `term:${row.terminalId}`
      : row.kind === 'bot' && row.botAddress
        ? `bot:${row.botAddress}:${row.source || ''}`
        : row.id
    if (!key) continue
    if (!indexByKey.has(key)) {
      indexByKey.set(key, i)
      continue
    }
    const prev = catalog[indexByKey.get(key)]
    // Prefer agent/bot over terminal, and rows that carry an agent id.
    const score = (r) =>
      (r.kind === 'bot' ? 3 : r.kind === 'agent' ? 2 : 1) + (r.agent ? 1 : 0) + (r.sessionId ? 1 : 0)
    if (score(row) >= score(prev)) {
      catalog[indexByKey.get(key)] = row
    }
    catalog.splice(i, 1)
    i -= 1
  }
}

async function listCliRoutes(warnings) {
  /** @type {Array<{ key: string, label: string, hostId: string, cli: { environment?: string, host?: string }, on?: string }>} */
  const routes = [
    { key: 'local', label: 'Local', hostId: 'local', cli: { environment: 'local' } }
  ]
  const seen = new Set(['local'])

  const push = (route) => {
    if (!route || seen.has(route.key)) return
    seen.add(route.key)
    routes.push(route)
  }

  const hostsResult = await runOrcaJsonDetailed(['host', 'list', '--json'], { timeoutMs: 6000 })
  if (!hostsResult.ok) {
    warnings.push(`orca host list failed: ${hostsResult.error || 'unknown'}`)
  } else {
    const rows = extractArray(hostsResult.payload, [
      'hosts',
      'items',
      'value',
      'machines',
      'entries'
    ])
    if (!rows.length) {
      warnings.push('orca host list returned no rows after JSON unwrap')
    }
    for (const row of rows) push(routeFromHostRow(row))
  }

  const envsResult = await runOrcaJsonDetailed(['environment', 'list', '--json'], {
    timeoutMs: 6000
  })
  if (envsResult.ok) {
    for (const row of extractArray(envsResult.payload, [
      'environments',
      'items',
      'value',
      'servers'
    ])) {
      push(routeFromEnvironmentRow(row))
    }
  }

  return routes
}

/**
 * Bots are chat-first: bot list rarely has terminalId. Pull workers via
 * orchestration worker-list + bot chats, and still list the bot home for drag
 * even when only a botAddress/session exists.
 */
async function ingestBots(catalog, seenTerminals, warnings, routes) {
  let bots = 0
  const botResult = await runOrcaJsonDetailed(['bot', 'list', '--json'], { timeoutMs: 8000 })
  const botRows = extractArray(botResult.payload, ['bots', 'items', 'value', 'entries'])
  if (!botResult.ok) {
    warnings.push(`orca bot list failed: ${botResult.error || 'unknown'}`)
    return 0
  }
  if (!botRows.length) {
    warnings.push('orca bot list returned 0 bots (nothing reachable from this Orca)')
  }

  // Shared worker list (local + each paired server) — has agentTerminalHandle.
  const workerLists = await Promise.all(
    [
      runOrcaJsonDetailed(['orchestration', 'worker-list', '--json'], {
        timeoutMs: 8000
      }),
      ...routes
        .filter((r) => r.key !== 'local' && (r.on || r.cli.environment))
        .slice(0, 6)
        .map((r) =>
          runOrcaJsonDetailed(['orchestration', 'worker-list', '--json'], {
            environment: r.cli.environment,
            timeoutMs: 8000
          })
        )
    ]
  )

  /** @type {object[]} */
  const allWorkers = []
  for (const result of workerLists) {
    if (!result.ok) continue
    allWorkers.push(
      ...extractArray(result.payload, ['workers', 'items', 'value', 'dispatches', 'entries'])
    )
  }

  for (const bot of botRows) {
    const name = bot.name || bot.id || bot.slug || bot.address
    if (!name) continue
    bots += 1
    const route = routeForBot(bot)
    const host = hostMeta(route.hostId)
    const botAddress = String(bot.address || name).replace(/^bot:/, '')
    let added = 0

    // 1) orchestration workers that belong to this bot
    for (const worker of allWorkers) {
      const workerBot =
        worker.bot ||
        worker.botName ||
        worker.botAddress ||
        worker.ownerBot ||
        worker.resource?.bot ||
        null
      if (
        workerBot &&
        String(workerBot).replace(/^bot:/, '') !== botAddress &&
        String(workerBot) !== String(name)
      ) {
        continue
      }
      // If no bot field, still try when task/title mentions the bot — skip if ambiguous.
      const tid = pickTerminalId(worker)
      if (!tid) continue
      const label =
        worker.title ||
        worker.taskTitle ||
        worker.task ||
        worker.name ||
        `worker · ${name}`
      if (seenTerminals.has(String(tid))) {
        upgradeCatalogSurface(catalog, tid, {
          kind: 'bot',
          agent: worker.agent || bot.agent,
          taskTitle: label,
          projectName: `Bot · ${name}`,
          botAddress,
          label
        })
        added += 1
        continue
      }
      seenTerminals.add(String(tid))
      catalog.push({
        id: `bot-work:${name}:${tid}`,
        workspaceId: worker.worktreeId || worker.workspaceId || null,
        terminalId: String(tid),
        kind: 'bot',
        label,
        title: label,
        agent: normalizeAgentIdExact(worker.agent) || worker.agent || bot.agent || null,
        agentState: worker.workerState || worker.state || worker.status || null,
        sessionId: pickSessionId(worker),
        taskTitle: label,
        projectName: `Bot · ${name}`,
        projectId: null,
        workspaceName: worker.worktreeName || worker.workspaceName || name,
        workspaceKind: 'worktree',
        hostId: host.hostId,
        hostKind: host.hostKind,
        hostLabel: host.hostLabel,
        branch: worker.branch || null,
        status: null,
        botAddress,
        source: 'cli-orchestration-worker'
      })
      added += 1
    }

    // 2) bot work list (hidden CLI) — best effort, no per-worker show() (too slow)
    const work = await runOrcaJsonDetailed(
      ['bot', 'work', 'list', '--bot', String(name), '--json'],
      { ...route.cli, timeoutMs: 6000 }
    )
    for (const worker of extractArray(work.payload, ['workers', 'work', 'items', 'value'])) {
      const tid = pickTerminalId(worker)
      if (!tid || seenTerminals.has(String(tid))) {
        if (tid) {
          upgradeCatalogSurface(catalog, tid, {
            kind: 'bot',
            botAddress,
            projectName: `Bot · ${name}`
          })
        }
        continue
      }
      seenTerminals.add(String(tid))
      const label = worker.title || worker.name || worker.task || `worker · ${name}`
      catalog.push({
        id: `${worker.worktreeId || name}::${tid}`,
        workspaceId: worker.worktreeId || worker.workspaceId || null,
        terminalId: String(tid),
        kind: 'bot',
        label,
        title: label,
        agent: worker.agent || bot.agent || null,
        agentState: worker.state || worker.status || null,
        sessionId: pickSessionId(worker),
        taskTitle: worker.task || label,
        projectName: `Bot · ${name}`,
        projectId: null,
        workspaceName: worker.worktreeName || name,
        workspaceKind: 'worktree',
        hostId: host.hostId,
        hostKind: host.hostKind,
        hostLabel: host.hostLabel,
        branch: worker.branch || null,
        status: null,
        botAddress,
        source: 'cli-bot-work'
      })
      added += 1
    }

    // 3) Always expose the bot itself for drag — chat bots have no term_ handle.
    const homeId = `bot:${botAddress}`
    if (
      !catalog.some(
        (c) => c.id === homeId || (c.botAddress === botAddress && c.source === 'cli-bot-home')
      )
    ) {
      const homeTid = pickTerminalId(bot)
      if (homeTid) seenTerminals.add(String(homeTid))
      catalog.push({
        id: homeId,
        workspaceId: bot.workspaceId || bot.worktreeId || null,
        terminalId: homeTid || null,
        kind: 'bot',
        label: name,
        title: bot.purpose || bot.title || null,
        agent: bot.agent || null,
        agentState: bot.state || bot.status || null,
        sessionId: pickSessionId(bot),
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
        botAddress,
        bindMode: homeTid ? 'terminal' : 'bot-chat',
        source: 'cli-bot-home'
      })
      added += 1
    }

    if (!added) {
      /* counted in bots meta even when no bindable surface yet */
    }
  }

  return bots
}

function routeFromHostRow(row) {
  if (!row || typeof row !== 'object') return null
  const kind = String(row.kind || row.type || row.hostKind || '').toLowerCase()
  const name = String(row.name || row.label || row.machineName || row.id || 'host')
  const rawId = String(row.id || row.hostId || row.host || '')
  const selector = String(row.selector || '')

  // Prefer the CLI's own selector string when present ("--environment id" / "--host ssh:…").
  const envFromSelector = selector.match(/--environment\s+(\S+)/)?.[1]
  const hostFromSelector = selector.match(/--host\s+(\S+)/)?.[1]

  if (kind === 'local' || rawId === 'local' || row.local === true || hostFromSelector === 'local') {
    return { key: 'local', label: name || 'Local', hostId: 'local', cli: { environment: 'local' } }
  }

  if (kind === 'ssh' || rawId.startsWith('ssh:') || (hostFromSelector && hostFromSelector.startsWith('ssh:'))) {
    const host =
      hostFromSelector ||
      (rawId.startsWith('ssh:') ? rawId : `ssh:${rawId.replace(/^ssh:/, '')}`)
    return { key: host, label: name, hostId: host, cli: { host } }
  }

  // Paired Remote Orca Server rows are kind: "environment" (not "runtime").
  if (
    kind === 'environment' ||
    kind === 'runtime' ||
    kind === 'paired' ||
    kind === 'server' ||
    rawId.startsWith('runtime:') ||
    envFromSelector
  ) {
    const env =
      envFromSelector ||
      (rawId.startsWith('runtime:') ? rawId.slice('runtime:'.length) : '') ||
      String(row.environment || row.id || row.name || '')
    if (!env || env === 'local') return null
    return {
      key: `runtime:${env}`,
      label: name,
      hostId: `runtime:${env}`,
      cli: { environment: env },
      on: env
    }
  }

  return null
}

function routeFromEnvironmentRow(row) {
  if (!row || typeof row !== 'object') return null
  const env = String(row.id || row.environment || row.name || row.selector || '')
  if (!env || env === 'local') return null
  const name = String(row.name || row.label || env)
  return {
    key: `runtime:${env}`,
    label: name,
    hostId: `runtime:${env}`,
    cli: { environment: env }
  }
}

function routeForBot(bot) {
  const on = bot?.on || bot?.host || bot?.hostId || bot?.environment || bot?.address?.environment || null
  if (!on || on === 'local') {
    return { hostId: 'local', cli: { environment: 'local' } }
  }
  const raw = String(on)
  if (raw.startsWith('ssh:')) {
    return { hostId: raw, cli: { host: raw } }
  }
  if (raw.startsWith('runtime:')) {
    const env = raw.slice('runtime:'.length)
    return { hostId: raw, cli: { environment: env } }
  }
  return { hostId: `runtime:${raw}`, cli: { environment: raw } }
}

function isTermHandle(value) {
  if (value == null) return false
  const s = String(value)
  return (
    s.startsWith('term_') ||
    s.startsWith('term:') ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)
  )
}

function pickTerminalId(row) {
  if (!row || typeof row !== 'object') return null
  const candidates = [
    row.terminalId,
    row.activeTerminalId,
    row.primaryTerminalId,
    row.agentTerminalId,
    row.agentTerminalHandle,
    row.terminalHandle,
    row.terminal?.id,
    row.agent?.terminalId,
    row.agent?.terminalHandle,
    // Only accept address when it is a real terminal handle (not orca_session_id:…).
    typeof row.address === 'string' && isTermHandle(row.address) ? row.address : null
  ]
  for (const c of candidates) {
    if (c) return String(c)
  }
  if (Array.isArray(row.terminals) && row.terminals[0]) {
    const t = row.terminals[0]
    const id = t.id || t.terminalId || t.handle || null
    if (id) return String(id)
  }
  return null
}

function pickSessionId(row) {
  if (!row || typeof row !== 'object') return null
  const direct = row.sessionId || row.orcaSessionId || null
  if (direct) return String(direct)
  const address = String(row.address || '')
  if (address.startsWith('orca_session_id:')) return address
  if (address.startsWith('chat:orca_session_id:')) return address.replace(/^chat:/, '')
  return null
}

async function resolveTerminalForWorktree(worktreeId, cli) {
  if (!worktreeId) return null
  const selector = String(worktreeId).startsWith('id:')
    ? String(worktreeId)
    : `id:${worktreeId}`
  const shown = await runOrcaJson(['worktree', 'show', '--worktree', selector, '--json'], cli)
  if (!shown) return null
  const root = unwrapCliPayload(shown)
  const row =
    root?.worktree ||
    root?.workspace ||
    (typeof root === 'object' ? root : null) ||
    shown
  return pickTerminalId(row)
}

async function ingestWorktreePs(catalog, seenTerminals, warnings, route) {
  const psResult = await runOrcaJsonDetailed(['worktree', 'ps', '--json'], {
    ...route.cli,
    timeoutMs: 10000
  })
  const rows = extractArray(psResult.payload, ['worktrees', 'workspaces', 'items', 'value'])
  if (!psResult.ok) {
    warnings.push(
      route.key === 'local'
        ? `orca worktree ps failed: ${psResult.error || 'unknown'}`
        : `orca worktree ps failed on ${route.label}: ${psResult.error || 'unknown'}`
    )
    return 0
  }
  let count = 0
  for (const row of rows) {
    count += 1
    const wsId = row.id || row.workspaceId || row.worktreeId
    if (!wsId) continue
    const addressEnv =
      row.address?.environment ||
      (typeof row.address === 'object' ? row.address?.environment : null)
    const hostId =
      route.hostId !== 'local'
        ? route.hostId
        : row.hostId ||
          row.host ||
          (row.executionHostId ? String(row.executionHostId) : null) ||
          (addressEnv && addressEnv !== 'local' ? `runtime:${addressEnv}` : null) ||
          (row.environment && row.environment !== 'local' ? `runtime:${row.environment}` : 'local')
    const host = hostMeta(hostId)
    const projectName = row.project || row.repo || 'CLI worktrees'
    const workspaceName = row.name || row.displayName || wsId

    // Nested agents[] is the real surface list for many Orca builds.
    const agents = Array.isArray(row.agents) ? row.agents : []
    for (const agentRow of agents) {
      const tid = pickTerminalId(agentRow)
      if (!tid) continue
      const resolved = resolveSurfaceAgent(
        {
          title: agentRow.displayName || agentRow.title || agentRow.prompt,
          agentIdentity: agentRow.agentType || agentRow.agentIdentity,
          agent: agentRow.agentType || agentRow.agent
        },
        {
          agent: agentRow.agentType || agentRow.agent,
          title: agentRow.displayName || agentRow.title,
          state: agentRow.state,
          sessionId: pickSessionId(agentRow),
          task: agentRow.taskTitle ? { title: agentRow.taskTitle } : agentRow.task
        }
      )
      const kind = classifyKindFromResolved(resolved)
      if (seenTerminals.has(String(tid))) {
        upgradeCatalogSurface(catalog, tid, {
          kind,
          agent: resolved.agentId,
          agentState: resolved.state || agentRow.state,
          sessionId: resolved.sessionId || pickSessionId(agentRow),
          taskTitle: resolved.taskTitle || agentRow.taskTitle,
          label: resolved.title || workspaceName
        })
        continue
      }
      seenTerminals.add(String(tid))
      catalog.push({
        id: `${wsId}::${tid}`,
        workspaceId: wsId,
        terminalId: String(tid),
        kind,
        label: resolved.title || workspaceName || String(tid),
        title: agentRow.prompt || row.comment || null,
        agent: resolved.agentId,
        agentState: resolved.state || agentRow.state || null,
        sessionId: resolved.sessionId || pickSessionId(agentRow),
        taskTitle: resolved.taskTitle || agentRow.taskTitle || null,
        projectName,
        projectId: row.repoId || null,
        workspaceName,
        workspaceKind: row.kind || 'worktree',
        hostId: host.hostId,
        hostKind: host.hostKind,
        hostLabel: host.hostLabel === host.hostId ? route.label : host.hostLabel,
        branch: row.branch || null,
        status: null,
        source: `cli-worktree-ps-agent:${route.key}`
      })
    }

    // Nested terminals[] when present.
    const terminals = Array.isArray(row.terminals) ? row.terminals : []
    for (const term of terminals) {
      const tid = pickTerminalId(term) || (term.id ? String(term.id) : null)
      if (!tid || seenTerminals.has(String(tid))) continue
      const agentMatch = agents.find((a) => pickTerminalId(a) === String(tid))
      const resolved = resolveSurfaceAgent(term, agentMatch || null)
      seenTerminals.add(String(tid))
      catalog.push({
        id: `${wsId}::${tid}`,
        workspaceId: wsId,
        terminalId: String(tid),
        kind: classifyKindFromResolved(resolved),
        label: resolved.title || term.title || workspaceName || String(tid),
        title: term.title || null,
        agent: resolved.agentId,
        agentState: resolved.state,
        sessionId: resolved.sessionId,
        taskTitle: resolved.taskTitle,
        projectName,
        projectId: row.repoId || null,
        workspaceName,
        workspaceKind: row.kind || 'worktree',
        hostId: host.hostId,
        hostKind: host.hostKind,
        hostLabel: host.hostLabel === host.hostId ? route.label : host.hostLabel,
        branch: row.branch || null,
        status: null,
        source: `cli-worktree-ps-term:${route.key}`
      })
    }

    // Fallback: workspace-level terminal id only (no nested agents/terminals).
    if (!agents.length && !terminals.length) {
      let terminalId = pickTerminalId(row)
      if (!terminalId) continue
      const resolved = resolveSurfaceAgent(
        { title: workspaceName, agentIdentity: row.agentIdentity, agent: row.agent },
        {
          agent: row.agent || row.agentIdentity,
          title: workspaceName,
          state: row.workspaceStatus || row.status,
          sessionId: row.sessionId,
          task: row.task
        }
      )
      if (seenTerminals.has(String(terminalId))) {
        upgradeCatalogSurface(catalog, terminalId, {
          kind: classifyKindFromResolved(resolved),
          agent: resolved.agentId,
          label: workspaceName
        })
        continue
      }
      seenTerminals.add(String(terminalId))
      catalog.push({
        id: `${wsId}::${terminalId}`,
        workspaceId: wsId,
        terminalId: String(terminalId),
        kind: classifyKindFromResolved(resolved),
        label: resolved.title || workspaceName || String(terminalId),
        title: row.comment || null,
        agent: resolved.agentId,
        agentState: resolved.state || row.workspaceStatus || row.status || null,
        sessionId: resolved.sessionId,
        taskTitle: resolved.taskTitle,
        projectName,
        projectId: row.repoId || null,
        workspaceName,
        workspaceKind: row.kind || 'worktree',
        hostId: host.hostId,
        hostKind: host.hostKind,
        hostLabel: host.hostLabel === host.hostId ? route.label : host.hostLabel,
        branch: row.branch || null,
        status: null,
        source: `cli-worktree-ps:${route.key}`
      })
    }

    // Remote workspaces often need an explicit terminal list on that environment.
    if (route.key !== 'local' && !terminals.length) {
      const listed = await runOrcaJsonDetailed(
        ['terminal', 'list', '--worktree', `id:${wsId}`, '--json'],
        { ...route.cli, timeoutMs: 6000 }
      )
      for (const term of extractArray(listed.payload, ['terminals', 'items', 'value'])) {
        const tid = pickTerminalId(term) || (term.id ? String(term.id) : null)
        if (!tid || seenTerminals.has(String(tid))) continue
        const resolved = resolveSurfaceAgent(term, null)
        seenTerminals.add(String(tid))
        catalog.push({
          id: `${wsId}::${tid}`,
          workspaceId: wsId,
          terminalId: String(tid),
          kind: classifyKindFromResolved(resolved),
          label: resolved.title || term.title || workspaceName || String(tid),
          title: term.title || null,
          agent: resolved.agentId,
          agentState: resolved.state,
          sessionId: resolved.sessionId,
          taskTitle: resolved.taskTitle,
          projectName,
          projectId: row.repoId || null,
          workspaceName,
          workspaceKind: row.kind || 'worktree',
          hostId: host.hostId,
          hostKind: host.hostKind,
          hostLabel: host.hostLabel === host.hostId ? route.label : host.hostLabel,
          branch: row.branch || null,
          status: null,
          source: `cli-terminal-list:${route.key}`
        })
      }
    }
  }
  return count
}

async function ingestAgentList(catalog, seenTerminals, warnings, route) {
  const listed = await runOrcaJson(['agent', 'list', '--json'], route.cli)
  const agents = extractArray(listed, ['agents', 'items', 'value'])
  if (listed == null) return 0
  let count = 0
  for (const agent of agents) {
    count += 1
    const tid = pickTerminalId(agent)
    if (!tid) continue
    const resolved = resolveSurfaceAgent(
      {
        title: agent.title || agent.name,
        agentIdentity: agent.agentIdentity,
        agent: agent.agent || agent.name
      },
      agent
    )
    const kind = classifyKindFromResolved(resolved)
    if (seenTerminals.has(String(tid))) {
      upgradeCatalogSurface(catalog, tid, {
        kind,
        agent: resolved.agentId,
        agentState: resolved.state,
        sessionId: resolved.sessionId,
        taskTitle: resolved.taskTitle,
        label: resolved.title || agent.title || agent.name
      })
      continue
    }
    const wsId = agent.workspaceId || agent.worktreeId || agent.workspace?.id || null
    const host = hostMeta(route.hostId)
    seenTerminals.add(String(tid))
    catalog.push({
      id: `${wsId || route.key}::${tid}`,
      workspaceId: wsId,
      terminalId: String(tid),
      kind,
      label: resolved.title || agent.title || agent.name || resolved.agentId || String(tid),
      title: agent.title || null,
      agent: resolved.agentId,
      agentState: resolved.state,
      sessionId: resolved.sessionId,
      taskTitle: resolved.taskTitle,
      projectName: agent.project || agent.repo || route.label,
      projectId: null,
      workspaceName: agent.workspaceName || agent.worktreeName || wsId || route.label,
      workspaceKind: 'worktree',
      hostId: host.hostId,
      hostKind: host.hostKind,
      hostLabel: host.hostLabel === host.hostId ? route.label : host.hostLabel,
      branch: agent.branch || null,
      status: null,
      source: `cli-agent-list:${route.key}`
    })
  }
  return count
}

function firstParagraph(text) {
  const t = String(text || '').trim()
  if (!t) return null
  return t.split(/\n\n/)[0].slice(0, 160)
}

/**
 * Orca CLI almost always wraps payloads as `{ ok, result }` (sometimes `data`).
 * Older OmniView only looked at top-level keys, so bot/host/worktree lists
 * parsed as empty even when the CLI succeeded.
 */
function unwrapCliPayload(payload) {
  if (payload == null) return payload
  if (Array.isArray(payload)) return payload
  if (typeof payload !== 'object') return payload
  if (payload.result != null) return payload.result
  if (payload.data != null) return payload.data
  if (payload.value != null) return payload.value
  return payload
}

function extractArray(payload, keys) {
  const root = unwrapCliPayload(payload)
  if (!root) return []
  if (Array.isArray(root)) return root
  if (typeof root !== 'object') return []
  for (const key of keys) {
    if (Array.isArray(root[key])) return root[key]
  }
  // Nested one more level (result.bots, result.items, …)
  for (const nestKey of ['result', 'data', 'value', 'payload']) {
    const nest = root[nestKey]
    if (!nest) continue
    if (Array.isArray(nest)) return nest
    if (typeof nest === 'object') {
      for (const key of keys) {
        if (Array.isArray(nest[key])) return nest[key]
      }
    }
  }
  return []
}

let cachedOrcaBin = undefined
let cliProbe = null

function resolveOrcaBin() {
  if (cachedOrcaBin !== undefined) return cachedOrcaBin
  const candidates = [
    process.env.ORCA_CLI,
    process.env.ORCA_BIN,
    process.env.ORCA_PATH,
    'orca',
    '/usr/local/bin/orca',
    '/opt/homebrew/bin/orca',
    '/opt/orca/bin/orca',
    `${process.env.HOME || ''}/.local/bin/orca`,
    `${process.env.HOME || ''}/.orca/bin/orca`,
    '/Applications/Orca.app/Contents/Resources/orca'
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (candidate === 'orca') {
      cachedOrcaBin = 'orca'
      return cachedOrcaBin
    }
    try {
      if (existsSync(candidate)) {
        cachedOrcaBin = candidate
        return cachedOrcaBin
      }
    } catch {
      /* ignore */
    }
  }
  cachedOrcaBin = 'orca'
  return cachedOrcaBin
}

/**
 * @param {string[]} args
 * @param {{ environment?: string | null, host?: string | null, on?: string | null, timeoutMs?: number }} [route]
 * @returns {Promise<{ ok: boolean, payload: any, error?: string, code?: number | null }>}
 */
function runOrcaJsonDetailed(args, route = {}) {
  return new Promise((resolve) => {
    const argv = [...args]
    // Prefer --host for SSH targets; --environment for paired servers / local pin.
    // --on is used by orchestration / some bot routes for paired servers.
    if (route.host) {
      argv.push('--host', String(route.host))
    } else if (route.environment) {
      argv.push('--environment', String(route.environment))
    }
    if (route.on) {
      argv.push('--on', String(route.on))
    }
    const bin = resolveOrcaBin()
    let child
    try {
      child = spawn(bin, argv, {
        cwd: process.env.HOME || '/',
        env: {
          ...process.env,
          // Prefer the desktop's own runtime when the plugin worker PATH is thin.
          PATH: [
            process.env.PATH || '',
            '/usr/local/bin',
            '/opt/homebrew/bin',
            '/opt/orca/bin',
            `${process.env.HOME || ''}/.local/bin`,
            `${process.env.HOME || ''}/.orca/bin`
          ]
            .filter(Boolean)
            .join(':')
        },
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      resolve({
        ok: false,
        payload: null,
        error: `spawn failed: ${error?.message || error}`,
        code: null
      })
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
      resolve({
        ok: false,
        payload: null,
        error: `timeout after ${route.timeoutMs || 8000}ms`,
        code: null
      })
    }, route.timeoutMs || 8000)
    child.stdout.on('data', (d) => chunks.push(d))
    child.stderr.on('data', (d) => errChunks.push(d))
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({
        ok: false,
        payload: null,
        error: error?.message || String(error),
        code: null
      })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      const stderr = Buffer.concat(errChunks).toString('utf8').trim()
      if (code !== 0) {
        resolve({
          ok: false,
          payload: null,
          error: stderr.slice(0, 240) || `exit ${code}`,
          code
        })
        return
      }
      if (!raw) {
        resolve({ ok: false, payload: null, error: 'empty stdout', code })
        return
      }
      try {
        resolve({ ok: true, payload: JSON.parse(raw), code })
        return
      } catch {
        const start = raw.indexOf('{') >= 0 ? raw.indexOf('{') : raw.indexOf('[')
        const endObj = raw.lastIndexOf('}')
        const endArr = raw.lastIndexOf(']')
        const end = Math.max(endObj, endArr)
        if (start >= 0 && end > start) {
          try {
            resolve({ ok: true, payload: JSON.parse(raw.slice(start, end + 1)), code })
            return
          } catch {
            /* fall through */
          }
        }
        resolve({
          ok: false,
          payload: null,
          error: `json parse failed (${raw.slice(0, 80)})`,
          code
        })
      }
    })
  })
}

/** Back-compat: return unwrapped payload or null. */
async function runOrcaJson(args, route = {}) {
  const result = await runOrcaJsonDetailed(args, route)
  if (!result.ok) return null
  return result.payload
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
