/**
 * AgentDeck worker — fleet catalog (local + remote), screens, flexible layouts, attention.
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agentSurface,
  cleanAgentId,
  cleanPrompt,
  cleanTitle,
  describeLaunch,
  normalizeInstalledAgents,
  terminalSurface,
  worktreeSelector
} from './create-surface.mjs'
import {
  findOrchestrationDb,
  formatGroupTranscript,
  groupAccessDenied,
  groupCatalogRow,
  isCliUnsupported,
  readGroupDatabase
} from './groups.mjs'
import { interpretAgentShow, mergeLiveTerminal, pairedEnvironment } from './surface-state.mjs'

const LAYOUT_KEY = 'deck.layout'
const CATALOG_CACHE_KEY = 'deck.catalogCache'
const MAX_PANES = 16
const PLUGIN_VERSION = '1.5.4'
const CREATE_FRESH_MS = 20000
const GROUP_LIST_UNSUPPORTED_MS = 10 * 60 * 1000

/** Agents whose terminal transcripts `orca agent read` can parse. Everyone else is a live terminal. */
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
/** Session ids Orca has already refused with agent_no_transcript. Later paints read the PTY. */
const transcriptMiss = new Set()

// Fleet scan pacing. The host tier is in-process RPC; the CLI tier spawns processes.
const HOST_TIER_MIN_MS = 2500
const HOST_SCAN_CONCURRENCY = 6
const EMPTY_WORKSPACE_RESCAN_MS = 30000
const PROJECT_CACHE_MS = 60000
const CLI_FLEET_TTL_MS = 20000
const CLI_FLEET_EARLY_MS = 8000
const CLI_ROUTES_TTL_MS = 5 * 60000
const CLI_ROUTES_RETRY_MS = 30000
const CLI_ROUTE_KEEP_FAILS = 3
const CLI_ROUTE_RETRY_EVERY = 2
const CLI_DOWN_BACKOFF_MS = 60000
const CATALOG_PERSIST_MIN_MS = 20000
const CATALOG_PERSIST_MAX_ROWS = 400
const CATALOG_CACHE_MAX_AGE_MS = 7 * 24 * 3600 * 1000

// Screen reads. A rendered frame costs a CLI spawn, so it is rationed.
const SCREEN_PROBE_LINES = 200
const SCREEN_CLI_MIN_MS = 3000
const SCREEN_CLI_PRIORITY_MIN_MS = 1200
const SCREEN_CLI_BUDGET_PER_SEC = 1
const SCREEN_CLI_PER_MINUTE_DEFAULT = 30
const SCREEN_HOT_WINDOW_MS = 10000
const REMOTE_SCREEN_STEPS_MS = [3000, 3000, 5000, 8000, 12000]
const SCREEN_FIRST_WAIT_MS = 2500
const SCREEN_PUSH_BATCH_MS = 40
const SCREEN_CACHE_MAX = 96
const SCREEN_CACHE_IDLE_MS = 10 * 60000

// Chats (agents and bots without a terminal) are read as transcripts through the CLI.
const CHAT_READ_LIMIT = 40
const CHAT_WORKING_MS = 3000
const CHAT_IDLE_STEPS_MS = [4000, 6000, 10000, 15000, 20000]
const BOT_HOME_CHAT_TTL_MS = 2 * 60000
const BOT_HOME_CHAT_RETRY_MS = 20000
const BOT_PROFILE_TTL_MS = 60000
const BOT_AVATAR_THUMB_PX = 96
const BOT_AVATAR_INLINE_MAX_BYTES = 256 * 1024

// Background work runs only while a panel has asked for something recently.
const PANEL_ACTIVE_WINDOW_MS = 45000
const SETTINGS_CACHE_MS = 5000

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
const UI_KEY = 'deck.ui'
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

let panelSeenAt = 0

function notePanel() {
  panelSeenAt = Date.now()
}

function panelActive() {
  return Date.now() - panelSeenAt < PANEL_ACTIVE_WINDOW_MS
}

/** @type {Map<string, { value: unknown, at: number }>} */
const settingsCache = new Map()

async function getSetting(orca, key) {
  const hit = settingsCache.get(key)
  if (hit && Date.now() - hit.at < SETTINGS_CACHE_MS) return hit.value
  const value = await orca.settings.get(key)
  settingsCache.set(key, { value, at: Date.now() })
  return value
}

/** @type {import('orca/worker').Activate} */
export default function activate(orca) {
  const handle = (name, fn) =>
    orca.panels.handle(name, (input, ctx) => {
      notePanel()
      return fn(input, ctx)
    })

  orca.commands.register('deck.refresh', async () => {
    const value = await getCatalog(orca, { maxAgeMs: 0, forceCli: true })
    await pushAttentionStatus(orca)
    await broadcastCatalog(orca, value)
    const { catalog, meta } = value
    return `AgentDeck: ${catalog.length} surfaces (${meta.localWorkspaces} local workspaces · ${meta.remoteSurfaces} remote surfaces).`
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
    orca.panels.post('deck.attention', {
      paneKey: key,
      state: payload.state,
      workspaceId: payload.workspaceId ?? null,
      terminalId: payload.terminalId ?? null,
      title: payload.title ?? null,
      needsYou,
      receivedAt: payload.receivedAt ?? Date.now()
    })
    await pushAttentionStatus(orca)
    if (payload.terminalId) {
      // The agent just did something: its next screen read should not wait out a backoff.
      const entry = screens.get(String(payload.terminalId))
      if (entry) {
        entry.pending = true
        entry.nextAt = 0
        entry.unchanged = 0
      }
    }
    if (panelActive()) scheduleFleetRefresh(orca)
    if (needsYou) {
      try {
        await orca.host.call('notifications.show', {
          title: 'AgentDeck — needs you',
          body: payload.title || payload.terminalId || 'An agent is waiting'
        })
      } catch {
        /* optional */
      }
    }
  })

  // `workspace.changed` fires on every terminal rename, which working agents do
  // constantly. These only ever schedule one coalesced host-tier rescan.
  orca.events.on('workspace.created', () => {
    if (panelActive()) scheduleFleetRefresh(orca)
  })

  orca.events.on('workspace.removed', () => {
    if (panelActive()) scheduleFleetRefresh(orca)
  })

  orca.events.on('workspace.changed', () => {
    if (panelActive()) scheduleFleetRefresh(orca, 1200)
  })

  handle('deck.getState', async () => {
    const [store, pollMs, fleetMs, ui] = await Promise.all([
      loadStore(orca),
      readPollMs(orca),
      readFleetMs(orca),
      loadUi(orca),
      restoreCatalogCache(orca)
    ])
    // First paint never waits for a fleet scan when any snapshot exists: answer
    // from memory (or the persisted snapshot) and let the rescan post its result.
    let value = fleet.value
    if (value) {
      scheduleFleetRefresh(orca, 0)
    } else {
      // Cold open: scan remotes in this request so chats appear without waiting for a later tick.
      value = await getCatalog(orca, { maxAgeMs: 0, forceCli: !cliFleet.at })
    }
    if (!value.meta?.stale) {
      const partial = Boolean(value.meta?.partial)
      if (reconcileStore(store, value.catalog, { partial })) await saveStore(orca, store)
    }
    return {
      layout: activeLayoutView(store),
      store: publicStore(store),
      catalog: value.catalog,
      meta: value.meta,
      attention: serializeAttention(),
      pollMs,
      fleetMs,
      borderPalette: BORDER_PALETTE,
      maxPanes: MAX_PANES,
      version: PLUGIN_VERSION,
      ui,
      at: fleet.at || value.meta?.cachedAt || null
    }
  })

  handle('deck.refreshCatalog', async (input) => {
    // A manual refresh also re-runs the CLI tier (paired servers, bots).
    const value = input?.manual
      ? await getCatalog(orca, { maxAgeMs: 0, forceCli: true })
      : await getCatalog(orca)
    const store = await loadStore(orca)
    const partial = Boolean(value.meta?.partial)
    if (reconcileStore(store, value.catalog, { partial })) await saveStore(orca, store)
    return {
      catalog: value.catalog,
      meta: value.meta,
      layout: activeLayoutView(store),
      store: publicStore(store),
      at: fleet.at || Date.now()
    }
  })

  handle('deck.setUi', async (input) => {
    const current = await loadUi(orca)
    const next = {
      ...current,
      textZoom: clampInt(input?.textZoom, 50, 160, current.textZoom || 100)
    }
    await orca.host.call('storage.set', { key: UI_KEY, value: next })
    return { ui: next }
  })

  handle('deck.setLayout', async (input) => {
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

  handle('deck.listSessions', async () => {
    const store = await loadStore(orca)
    return { store: publicStore(store), layout: activeLayoutView(store) }
  })

  // Session ops are storage-only (no fleet rebuild) so New/Rename/Switch stay snappy.
  handle('deck.createSession', async (input) => {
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

  handle('deck.switchSession', async (input) => {
    const store = await loadStore(orca)
    const id = String(input?.id || '')
    if (!store.sessions.some((s) => s.id === id)) {
      throw Object.assign(new Error('Session not found'), { code: 'invalid_params' })
    }
    store.activeSessionId = id
    // Answer from memory; the write is queued behind it.
    void saveStore(orca, store).catch(() => {})
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  handle('deck.renameSession', async (input) => {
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

  handle('deck.duplicateSession', async (input) => {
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

  handle('deck.deleteSession', async (input) => {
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

  handle('deck.rebindPane', async (input) => {
    const store = await loadStore(orca)
    const session = getActiveSession(store)
    const pane = session.panes.find((p) => p.id === input?.paneId)
    if (!pane) {
      throw Object.assign(new Error('Pane not found'), { code: 'invalid_params' })
    }
    const { catalog, meta } = await getCatalog(orca, { maxAgeMs: 60000 })
    const surface =
      catalog.find((c) => input?.surfaceId && c.id === input.surfaceId) ||
      catalog.find((c) => input?.terminalId && c.terminalId === input.terminalId)
    if (!surface || !isBindableRow(surface)) {
      throw Object.assign(new Error('Surface not found'), { code: 'invalid_params' })
    }
    pane.binding = bindingFromSurface(surface)
    pane.title = pane.title || surface.label
    session.updatedAt = Date.now()
    reconcileStore(store, catalog, { partial: Boolean(meta?.partial) || Boolean(meta?.stale) })
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  handle('deck.addPane', async () => {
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

  handle('deck.removePane', async (input) => {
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
  handle('deck.savePreset', async (input) => {
    const name = String(input?.name || '').trim() || 'Untitled'
    const store = await loadStore(orca)
    const session = getActiveSession(store)
    session.name = name
    session.updatedAt = Date.now()
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store), presetId: session.id }
  })

  handle('deck.loadPreset', async (input) => {
    const store = await loadStore(orca)
    const id = String(input?.id || '')
    if (!store.sessions.some((s) => s.id === id)) {
      throw Object.assign(new Error('Session not found'), { code: 'invalid_params' })
    }
    store.activeSessionId = id
    await saveStore(orca, store)
    return { layout: activeLayoutView(store), store: publicStore(store) }
  })

  handle('deck.deletePreset', async (input) => {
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

  handle('deck.applyGrid', async (input) => {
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

  handle('deck.focus', async (input) => {
    let terminalId = String(input?.terminalId || '')
    const workspaceId = input?.workspaceId ? String(input.workspaceId) : null
    // The arrow only reveals a surface that is already open. Wake (or the
    // explicit "open workspace" action) is what reopens an asleep session.
    const wake = Boolean(input?.wake)
    const openWorkspace = Boolean(input?.openWorkspace) || wake
    let openedWorkspace = false
    const target = normalizeTarget(input)
    if (target?.groupId) {
      const groupWorkspace = workspaceId || target.workspaceId
      if (groupWorkspace && orca.host.has('workspace.open')) {
        try {
          await orca.host.call('workspace.open', { workspaceId: groupWorkspace })
          return { focused: true, openedWorkspace: true, via: 'workspace' }
        } catch (error) {
          return { focused: false, reason: error?.message || String(error), openedWorkspace }
        }
      }
      return {
        focused: false,
        reason: environmentForChat(target)
          ? 'This group has no workspace open in this window'
          : 'This group has no workspace to open',
        openedWorkspace
      }
    }
    if (target?.botAddress && !terminalId) {
      return openBotInThisWindow(orca, target, openedWorkspace)
    }
    const liveTerminal = liveTerminalId(terminalId, target)
    if (liveTerminal) terminalId = liveTerminal
    else terminalId = ''

    if (!terminalId) {
      if (!target) return { focused: false, openedWorkspace }
      const shown = await showAgentPlace(target)
      if (shown?.terminalId && shown.open !== false) terminalId = shown.terminalId
      if (!terminalId) {
        if (shown?.open === false && !wake && !openWorkspace) {
          return {
            focused: false,
            asleep: true,
            reason:
              'This session is not open in Orca. The pane is only its saved transcript. Wake opens it.',
            openedWorkspace
          }
        }
        const environment = environmentForChat(target)
        const ws =
          workspaceId || target.workspaceId || shown?.workspaceId || workspaceIdForSession(target.chatId || target.sessionId)
        // A paired-server chat used to stop here ("open it in the window that runs it")
        // even when this desktop can show that workspace. An asleep local session
        // must not take this path: opening the workspace starts the conversation again.
        const mayOpen =
          Boolean(ws) &&
          orca.host.has('workspace.open') &&
          (wake || openWorkspace || shown?.open === true || (shown?.open == null && Boolean(environment)))
        if (mayOpen) {
          try {
            await orca.host.call('workspace.open', { workspaceId: ws })
            return { focused: true, openedWorkspace: true, via: 'workspace', woke: wake || shown?.open === false }
          } catch (error) {
            return { focused: false, reason: error?.message || String(error), openedWorkspace }
          }
        }
        return {
          focused: false,
          asleep: !environment,
          reason: environment
            ? 'This chat is on a paired server and Orca did not give a workspace to open'
            : 'This session is not open in Orca. The pane is only its saved transcript. Wake opens it.',
          openedWorkspace
        }
      }
    }

    if (openWorkspace && workspaceId && !openedWorkspace && orca.host.has('workspace.open')) {
      try {
        await orca.host.call('workspace.open', { workspaceId })
        openedWorkspace = true
      } catch {
        /* The terminal focus below still moves the pane. */
      }
    }
    const environment = environmentForTerminal(terminalId, input?.hostId)
    let reason = 'unavailable'
    if (!environment && orca.host.has('terminal.focus')) {
      try {
        const result = await orca.host.call('terminal.focus', { terminalId })
        if (result?.focused) return { focused: true, openedWorkspace }
        reason = 'not focused'
      } catch (error) {
        reason = error?.message || String(error)
      }
    }
    // Paired-server terminals are revealed through the CLI, which asks this
    // machine's window when the server does not confirm.
    const switched = await runOrca(['terminal', 'switch', '--terminal', terminalId, '--json'], {
      environment,
      timeoutMs: 8000
    })
    const navigated = cliSaysFocused(switched.payload)
    if (switched.ok && navigated !== false) return { focused: true, openedWorkspace, via: 'cli' }
    if (target?.botAddress) {
      const chat = await openBotInThisWindow(orca, target, openedWorkspace)
      if (chat.focused) return chat
      if (chat.reason) reason = chat.reason
    }
    if (navigated === false) reason = 'Orca did not switch the window to that terminal'
    return { focused: false, reason: switched.error || reason, openedWorkspace }
  })

  handle('deck.openWorkspace', async (input) => {
    const workspaceId = String(input?.workspaceId || '')
    if (!workspaceId) {
      throw Object.assign(new Error('workspaceId required'), { code: 'invalid_params' })
    }
    await orca.host.call('workspace.open', { workspaceId })
    return { opened: true }
  })

  handle('deck.creationOptions', async (input) => {
    await listCliRoutes(false).catch(() => null)
    const workspaces = await listCreationWorkspaces(orca)
    const workspaceId = input?.workspaceId ? String(input.workspaceId) : ''
    const workspace = workspaces.find((item) => item.id === workspaceId) || null
    if (!workspace) return { workspaces, agents: [], agentsError: null }
    const listed = await listInstalledAgents(workspace)
    return { workspaces, agents: listed.agents, agentsError: listed.error }
  })

  handle('deck.createInPane', async (input) => {
    const kind = input?.kind === 'agent' ? 'agent' : 'terminal'
    const paneId = String(input?.paneId || '')
    const workspaceId = String(input?.workspaceId || '')
    if (!paneId || !workspaceId) {
      throw Object.assign(new Error('paneId and workspaceId required'), { code: 'invalid_params' })
    }
    await listCliRoutes(false).catch(() => null)
    const workspaces = await listCreationWorkspaces(orca)
    const workspace = workspaces.find((item) => item.id === workspaceId)
    if (!workspace) {
      throw Object.assign(new Error('Workspace is not on this Orca'), { code: 'invalid_params' })
    }
    const surface =
      kind === 'agent'
        ? await launchAgentInWorkspace(orca, workspace, {
            agent: cleanAgentId(input?.agent),
            prompt: cleanPrompt(input?.prompt)
          })
        : await createTerminalInWorkspace(orca, workspace, cleanTitle(input?.title))
    const store = await loadStore(orca)
    const session = getActiveSession(store)
    const pane = session.panes.find((item) => item.id === paneId)
    if (!pane) {
      throw Object.assign(new Error('Pane not found'), { code: 'invalid_params' })
    }
    pane.binding = bindingFromSurface(surface)
    pane.title = ''
    session.updatedAt = Date.now()
    await saveStore(orca, store)
    // The next catalog read should notice the new terminal. Don't also force a
    // full CLI rescan: that rewrites the pane while the first frame is still settling.
    fleet.at = 0
    return { layout: activeLayoutView(store), store: publicStore(store), surface }
  })

  handle('deck.send', async (input) => {
    const target = normalizeTarget(input)
    const text = String(input?.text ?? '')
    if (!target) {
      throw Object.assign(new Error('terminalId, chatId, botAddress or groupId required'), {
        code: 'invalid_params'
      })
    }
    const resolved = resolveScreenTarget(target)
    const key = screenKeyOf(resolved)
    if (resolved.groupId || resolved.kind === 'group') {
      const sent = await sendToGroup(orca, resolved, text)
      const entry = screenEntry(key)
      entry.wantedAt = Date.now()
      entry.pending = true
      entry.nextAt = 0
      entry.unchanged = 0
      const preferCli = (await getSetting(orca, 'preferScreenCli')) !== false
      setTimeout(() => void refreshScreen(orca, resolved, { preferCli, force: true }), 900)
      return { accepted: true, screen: null, via: sent.via, key }
    }
    // agent send only accepts a chat with no terminal. A harness that still has
    // a PTY gets the keystrokes there; the pane follows that PTY until the transcript catches up.
    const asChat = Boolean(
      ((resolved.chatId || resolved.sessionId) && !resolved.terminalId) ||
        (resolved.botAddress && !resolved.terminalId) ||
        resolved.kind === 'bot'
    )
    const sent = asChat
      ? await sendToChat(
          orca,
          { ...resolved, chatId: resolved.chatId || resolved.sessionId || null },
          text
        )
      : await sendToTerminal(orca, resolved.terminalId, resolved.hostId, text, Boolean(input?.enter))

    // Re-read shortly after so the pane shows the result.
    const entry = screenEntry(key)
    entry.wantedAt = Date.now()
    entry.pending = true
    entry.nextAt = 0
    entry.unchanged = 0
    // Keep painting the live terminal under the transcript for a few seconds
    // after a send. The transcript itself does not include the keystrokes yet.
    if (resolved.terminalId) entry.followLiveUntil = Date.now() + 8000
    const preferCli = (await getSetting(orca, 'preferScreenCli')) !== false
    setTimeout(() => void refreshScreen(orca, resolved, { preferCli, force: true }), asChat ? 400 : 250)
    setTimeout(() => void refreshScreen(orca, resolved, { preferCli, force: true }), 1200)
    return { accepted: true, screen: null, via: sent.via, key }
  })

  handle('deck.copyContext', async (input) => {
    const terminalId = String(input?.terminalId || '')
    const workspaceId = input?.workspaceId ? String(input.workspaceId) : null
    let screen = null
    if (terminalId) {
      screen = await readTerminalScreen(orca, terminalId, input?.hostId)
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

  // Returns only screens the panel does not have yet (by rev). Reads run in the
  // background and arrive as `deck.screens` posts, so one slow pane never holds
  // back the others.
  handle('deck.readScreens', async (input) => {
    /** @type {Array<{ key: string, target: ScreenTarget }>} */
    const targets = []
    const seen = new Set()
    const rawTargets = Array.isArray(input?.targets)
      ? input.targets
      : Array.isArray(input?.terminalIds)
        ? input.terminalIds.map((terminalId) => ({ terminalId }))
        : []
    for (const raw of rawTargets) {
      const target = resolveScreenTarget(normalizeTarget(raw))
      const key = target ? screenKeyOf(target) : null
      if (!key || seen.has(key)) continue
      seen.add(key)
      targets.push({ key, target })
      if (targets.length >= MAX_PANES) break
    }
    const known = input?.known && typeof input.known === 'object' ? input.known : {}
    const priority = new Set(Array.isArray(input?.priority) ? input.priority.map(String) : [])
    const preferCli = (await getSetting(orca, 'preferScreenCli')) !== false
    screenCliPerMinute = clampInt(
      await getSetting(orca, 'cliReadsPerMinute'),
      6,
      120,
      SCREEN_CLI_PER_MINUTE_DEFAULT
    )
    const now = Date.now()

    /** @type {Promise<void>[]} */
    const firstPaints = []
    for (const { key, target } of targets) {
      const entry = screenEntry(key)
      entry.wantedAt = now
      const firstPaint = entry.text == null
      const run = refreshScreen(orca, target, {
        preferCli,
        force: Boolean(input?.force),
        priority: priority.has(key)
      })
      if (firstPaint) {
        firstPaints.push(
          new Promise((resolve) => {
            entry.onFirst = () => resolve()
            void run.then(() => resolve())
          })
        )
      }
    }
    if (firstPaints.length) {
      await Promise.race([Promise.all(firstPaints), sleep(SCREEN_FIRST_WAIT_MS)])
    }

    /** @type {Record<string, object>} */
    const out = {}
    for (const { key } of targets) {
      const entry = screens.get(key)
      if (!entry || entry.text == null) continue
      if (Number(known[key]) === entry.rev) continue
      out[key] = screenPayload(entry)
    }
    pruneScreens()
    return { screens: out, at: Date.now() }
  })

  void restoreCatalogCache(orca)
  void pushAttentionStatus(orca)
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
      id: 'deck-attention',
      text: count > 0 ? `Deck ${count}` : 'AgentDeck',
      tone: count > 0 ? 'warning' : 'neutral',
      tooltip:
        count > 0
          ? `${count} agent${count === 1 ? '' : 's'} need you — open AgentDeck in the right sidebar`
          : 'Open AgentDeck from the right sidebar',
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
  return clampInt(await getSetting(orca, 'pollMs'), 500, 10000, 1500)
}

async function readFleetMs(orca) {
  const live = (await getSetting(orca, 'liveFleet')) !== false
  if (!live) return 0
  return clampInt(await getSetting(orca, 'fleetMs'), 5000, 120000, 15000)
}

// The layout store lives in memory; storage is only read once and written through.
/** @type {object | null} */
let storeCache = null
/** @type {Promise<object> | null} */
let storeLoading = null
/** @type {Promise<void>} */
let storeWrites = Promise.resolve()

async function loadStore(orca) {
  if (storeCache) return storeCache
  if (!storeLoading) {
    storeLoading = (async () => {
      let raw = null
      try {
        raw = (await orca.host.call('storage.get', { key: LAYOUT_KEY }))?.value
      } catch (error) {
        orca.log(`layout read failed: ${error?.message || error}`)
      }
      storeCache = normalizeStore(raw)
      return storeCache
    })()
  }
  return storeLoading
}

/** Writes are queued so a slow earlier write can never land after a newer one. */
function saveStore(orca, store) {
  storeCache = store
  const snapshot = structuredClone(store)
  const write = storeWrites.then(() =>
    orca.host.call('storage.set', { key: LAYOUT_KEY, value: snapshot })
  )
  storeWrites = write.catch((error) => {
    orca.log(`layout write failed: ${error?.message || error}`)
  })
  return write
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
  const binding = {
    workspaceId: surface.workspaceId || '',
    terminalId: surface.terminalId || '',
    chatId: surface.chatId || null,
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
    botOn: surface.botOn || null,
    stale: null
  }
  if (surface.groupId) {
    binding.groupId = String(surface.groupId)
    if (Number(surface.groupRevision) > 0) binding.groupRevision = Number(surface.groupRevision)
  }
  if (Number(surface.freshUntil) > Date.now()) binding.freshUntil = Number(surface.freshUntil)
  return binding
}

/**
 * @param {{ partial?: boolean }} [opts] partial: the CLI tier has not answered yet,
 *   so paired-server and bot rows may simply be missing from this snapshot.
 */
function reconcileStore(store, catalog, opts = {}) {
  /** @type {Map<string, object>} */
  const byTerminal = new Map()
  for (const row of catalog) {
    if (row.terminalId) byTerminal.set(String(row.terminalId), row)
  }
  let changed = false
  for (const session of store.sessions) {
    for (const pane of session.panes) {
      const next = reconcileBinding(pane.binding, catalog, byTerminal, opts)
      if (next === pane.binding) continue
      if (JSON.stringify(pane.binding) !== JSON.stringify(next)) {
        pane.binding = next
        changed = true
      }
    }
  }
  return changed
}

function isRemoteBinding(binding) {
  const hostId = String(binding.hostId || '')
  return hostId.startsWith('runtime:') || binding.hostKind === 'runtime'
}

export function reconcileBinding(binding, catalog, byTerminal, opts = {}) {
  if (!binding) return null
  const next = { ...binding, stale: null }
  const ok = (hit) => {
    const merged = {
      ...next,
      ...bindingFromSurface(hit),
      label: binding.label || hit.label,
      stale: { status: 'ok', reason: null, candidates: [] }
    }
    delete merged.freshUntil
    return merged
  }

  // A group can carry its hidden folder as workspaceId. Match the group before
  // that folder is mistaken for a missing terminal.
  if (binding.groupId) {
    const sameGroup = catalog.filter((c) => c.kind === 'group' && c.groupId === binding.groupId)
    const hit =
      sameGroup.find((c) => (c.botOn || null) === (binding.botOn || null)) ||
      sameGroup.find((c) => c.hostId === binding.hostId) ||
      (binding.botOn ? null : sameGroup[0])
    if (hit) return ok(hit)
  } else if (binding.terminalId) {
    const hit = byTerminal.get(String(binding.terminalId))
    if (hit) return ok(hit)
  } else if (binding.chatId) {
    const hit = catalog.find((c) => c.chatId === binding.chatId)
    if (hit) return ok(hit)
  } else if (binding.botAddress) {
    // A chat bot has no terminal; it is the same bot while its address (and server) match.
    const sameName = catalog.filter(
      (c) => !c.terminalId && !c.chatId && c.botAddress === binding.botAddress
    )
    const hit =
      sameName.find((c) => (c.botOn || null) === (binding.botOn || null)) ||
      sameName.find((c) => c.hostId === binding.hostId) ||
      (binding.botOn ? null : sameName[0])
    if (hit) return ok(hit)
  }

  // Just created: the next catalog scan has not seen it yet. Leave the binding alone.
  if (Number(binding.freshUntil) > Date.now()) {
    return { ...next, freshUntil: Number(binding.freshUntil) }
  }

  // Rows that only the CLI tier can supply are not "gone" just because it has not run yet.
  const cliOnly =
    Boolean(binding.groupId) ||
    binding.kind === 'group' ||
    binding.kind === 'bot' ||
    !binding.terminalId ||
    isRemoteBinding(binding)
  if (opts.partial && cliOnly) return binding

  if (binding.groupId) {
    return {
      ...next,
      stale: {
        status: 'missing-workspace',
        reason: `Group ${binding.label || binding.groupId} is not in the roster right now. Binding is kept so it can reconnect.`,
        candidates: catalog
          .filter((c) => c.kind === 'group')
          .slice(0, 8)
          .map((c) => ({
            id: c.id,
            terminalId: c.terminalId,
            label: c.label,
            kind: c.kind
          }))
      }
    }
  }

  if (!binding.terminalId && binding.chatId) {
    const sameWorkspaceChats = binding.workspaceId
      ? catalog.filter((c) => c.workspaceId === binding.workspaceId && (c.chatId || c.terminalId))
      : []
    return {
      ...next,
      stale: {
        status: 'missing-terminal',
        reason: 'This chat is closed or no longer listed by its Orca host.',
        candidates: sameWorkspaceChats.slice(0, 8).map((c) => ({
          id: c.id,
          terminalId: c.terminalId,
          label: c.label,
          kind: c.kind
        }))
      }
    }
  }

  if (!binding.terminalId && binding.botAddress) {
    return {
      ...next,
      stale: {
        status: 'missing-workspace',
        reason: `Bot ${binding.botAddress} is not in the roster right now. Binding is kept so it can reconnect.`,
        candidates: []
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

export function normalizePane(pane, index = 0) {
  if (!pane || typeof pane !== 'object') return null
  let binding = null
  if (pane.binding && typeof pane.binding === 'object') {
    binding = {
      workspaceId: String(pane.binding.workspaceId || ''),
      terminalId: String(pane.binding.terminalId || ''),
      chatId: pane.binding.chatId ? String(pane.binding.chatId) : null,
      kind: ['terminal', 'agent', 'bot', 'group'].includes(pane.binding.kind)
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
      botOn: pane.binding.botOn ? String(pane.binding.botOn) : null,
      stale: pane.binding.stale && typeof pane.binding.stale === 'object' ? pane.binding.stale : null
    }
    if (pane.binding.groupId) {
      binding.groupId = String(pane.binding.groupId)
      if (Number(pane.binding.groupRevision) > 0) {
        binding.groupRevision = Number(pane.binding.groupRevision)
      }
    }
    if (Number(pane.binding.freshUntil) > Date.now()) {
      binding.freshUntil = Number(pane.binding.freshUntil)
    }
    // Keep orphaned bindings (closed worktrees) so sessions can reconnect later.
    if (
      !binding.workspaceId &&
      !binding.terminalId &&
      !binding.chatId &&
      !binding.botAddress &&
      !binding.groupId
    ) {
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
    return { hostId: hostId || 'local', hostKind: 'local', hostLabel: 'Local' }
  }
  const id = String(hostId)
  const known = hostLabels.get(id)
  if (id.startsWith('ssh:')) {
    return { hostId: id, hostKind: 'ssh', hostLabel: known || `SSH · ${id.slice(4) || id}` }
  }
  if (id.startsWith('runtime:')) {
    return { hostId: id, hostKind: 'runtime', hostLabel: known || `Remote · ${id.slice(8) || id}` }
  }
  return { hostId: id, hostKind: 'remote', hostLabel: known || id }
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
// ---------------------------------------------------------------------------
// Fleet catalog
//
// Two tiers with very different costs:
//  - host tier: in-process host API calls (workspace / terminal / agent lists).
//  - CLI tier: `orca` subprocesses (paired servers, bots, agent identity). Every
//    spawn boots a Node/Electron runtime, so this tier is cached, refreshed in
//    the background, and never sits on the panel's request path.
// ---------------------------------------------------------------------------

const fleet = {
  /** @type {{ catalog: object[], meta: object } | null} */
  value: null,
  at: 0,
  sig: '',
  /** @type {Promise<{ catalog: object[], meta: object }> | null} */
  inflight: null,
  /** Last host-tier scan, re-merged when the CLI tier lands. */
  host: null,
  termSig: '',
  restored: false,
  persistedSig: '',
  persistedAt: 0,
  persistTimer: null,
  refreshTimer: null
}

/** terminalId → hostId, so reads and sends can route without the panel's help. */
const terminalHosts = new Map()

/** hostId → display name learned from `orca host list`. */
const hostLabels = new Map()

/** workspaceId → last time a status-less workspace scanned empty. */
const emptyWorkspaceScans = new Map()

let projectCache = { at: 0, projects: [] }

async function getCatalog(orca, { maxAgeMs = HOST_TIER_MIN_MS, forceCli = false } = {}) {
  if (
    !forceCli &&
    fleet.value &&
    !fleet.value.meta?.stale &&
    Date.now() - fleet.at < maxAgeMs
  ) {
    return fleet.value
  }
  if (fleet.inflight && !forceCli) return fleet.inflight
  const previous = fleet.inflight
  const run = (async () => {
    if (previous) await previous.catch(() => {})
    if (forceCli) await refreshCliFleet(orca, { force: true }).catch(() => false)
    const host = await buildHostTier(orca)
    fleet.host = host
    if (host.termSig !== fleet.termSig) {
      // A terminal opened or closed: the CLI tier's agent identities are due early.
      fleet.termSig = host.termSig
      if (Date.now() - cliFleet.at > CLI_FLEET_EARLY_MS) cliFleet.dueNow = true
    }
    const value = composeCatalog(orca, host)
    commitFleet(orca, value)
    if (!forceCli) maybeRefreshCliFleet(orca)
    return value
  })()
  fleet.inflight = run
  try {
    return await run
  } finally {
    if (fleet.inflight === run) fleet.inflight = null
  }
}

function maybeRefreshCliFleet(orca) {
  if (cliFleet.inflight) return
  const fresh = cliFleet.at && Date.now() - cliFleet.at < CLI_FLEET_TTL_MS
  if (fresh && !cliFleet.dueNow) return
  void refreshCliFleet(orca)
    .then(async () => {
      if (!fleet.host) return
      const value = composeCatalog(orca, fleet.host)
      if (commitFleet(orca, value) && panelActive()) await broadcastCatalog(orca, value)
    })
    .catch((error) => orca.log(`cli fleet refresh failed: ${error?.message || error}`))
}

/** @returns {boolean} whether the catalog changed */
function commitFleet(orca, value) {
  const sig = catalogSignature(value)
  const changed = sig !== fleet.sig
  fleet.value = value
  fleet.at = Date.now()
  fleet.sig = sig
  indexTerminalHosts(value.catalog)
  if (changed) schedulePersistCatalog(orca)
  return changed
}

function indexTerminalHosts(catalog) {
  terminalHosts.clear()
  for (const row of catalog) {
    if (row.terminalId) terminalHosts.set(String(row.terminalId), row.hostId || 'local')
  }
}

function catalogSignature(value) {
  return JSON.stringify([
    value.catalog.map((c) => [
      c.id,
      c.terminalId,
      c.chatId,
      c.kind,
      c.label,
      c.agent,
      c.agentState,
      c.hostId,
      c.hostLabel,
      c.taskTitle,
      c.branch,
      c.workspaceName,
      c.projectName,
      c.botAddress
    ]),
    value.meta.warnings,
    value.meta.partial,
    Boolean(value.meta.stale),
    value.meta.cli?.ok,
    (value.meta.cli?.routes || []).map((r) => [r.key, r.ok, r.error]),
    Object.entries(value.meta.botAvatars || {}).map(([key, avatar]) => [key, avatar.sig])
  ])
}

async function broadcastCatalog(orca, value) {
  const store = await loadStore(orca)
  if (reconcileStore(store, value.catalog, { partial: Boolean(value.meta?.partial) })) {
    await saveStore(orca, store)
  }
  orca.panels.post('deck.catalog', {
    catalog: value.catalog,
    meta: value.meta,
    layout: activeLayoutView(store),
    store: publicStore(store),
    at: fleet.at || Date.now()
  })
}

/**
 * Coalesce event-driven rescans. Terminal titles change many times a second
 * while agents work, and each `workspace.changed` used to start a full scan.
 */
function scheduleFleetRefresh(orca, delayMs = 600) {
  if (fleet.refreshTimer) return
  const wait = Math.max(delayMs, fleet.at + HOST_TIER_MIN_MS - Date.now())
  fleet.refreshTimer = setTimeout(() => {
    fleet.refreshTimer = null
    if (!panelActive()) return
    void (async () => {
      const before = fleet.sig
      const value = await getCatalog(orca, { maxAgeMs: 0 })
      if (fleet.sig !== before) await broadcastCatalog(orca, value)
    })().catch((error) => orca.log(`fleet refresh failed: ${error?.message || error}`))
  }, wait)
}

function schedulePersistCatalog(orca) {
  if (fleet.persistTimer) return
  const wait = Math.max(1500, fleet.persistedAt + CATALOG_PERSIST_MIN_MS - Date.now())
  fleet.persistTimer = setTimeout(() => {
    fleet.persistTimer = null
    const value = fleet.value
    if (!value || fleet.sig === fleet.persistedSig) return
    fleet.persistedSig = fleet.sig
    fleet.persistedAt = Date.now()
    void orca.host
      .call('storage.set', {
        key: CATALOG_CACHE_KEY,
        value: {
          v: 1,
          at: fleet.at,
          catalog: value.catalog.slice(0, CATALOG_PERSIST_MAX_ROWS),
          cliRows: cliFleet.rows.slice(0, CATALOG_PERSIST_MAX_ROWS),
          meta: value.meta
        }
      })
      .catch((error) => orca.log(`catalog cache write failed: ${error?.message || error}`))
  }, wait)
}

/** Load the last fleet snapshot so the first paint does not wait for a scan. */
async function restoreCatalogCache(orca) {
  if (fleet.restored) return
  fleet.restored = true
  if (fleet.value) return
  try {
    const stored = await orca.host.call('storage.get', { key: CATALOG_CACHE_KEY })
    const cached = stored?.value
    if (!cached || cached.v !== 1 || !Array.isArray(cached.catalog)) return
    if (!cached.at || Date.now() - cached.at > CATALOG_CACHE_MAX_AGE_MS) return
    if (fleet.value) return
    if (Array.isArray(cached.cliRows) && !cliFleet.at) {
      cliFleet.rows = cached.cliRows
      cliFleet.botAvatars = cached.meta?.botAvatars || {}
    }
    fleet.value = {
      catalog: cached.catalog,
      meta: { ...(cached.meta || {}), stale: true, cachedAt: cached.at }
    }
    fleet.sig = catalogSignature(fleet.value)
    fleet.persistedSig = fleet.sig
    indexTerminalHosts(cached.catalog)
  } catch (error) {
    orca.log(`catalog cache read failed: ${error?.message || error}`)
  }
}

async function getProjects(orca) {
  if (Date.now() - projectCache.at < PROJECT_CACHE_MS) return projectCache.projects
  try {
    if (orca.host.has('project.list')) {
      const listed = await orca.host.call('project.list', {})
      projectCache = {
        at: Date.now(),
        projects: Array.isArray(listed?.projects) ? listed.projects : []
      }
    }
  } catch {
    /* keep the previous list */
  }
  return projectCache.projects
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

function workspaceScore(ws) {
  const s = ws.status
  if (!s) return 0
  if (s.state === 'permission') return 4
  if (s.state === 'working') return 3
  if (s.unread) return 2
  if (s.state === 'active') return 1
  return 0
}

/** Workspaces Orca reports as inactive with no live terminal have nothing to bind. */
function shouldScanWorkspace(ws) {
  const s = ws.status
  if (s) return s.terminalCount > 0 || s.state !== 'inactive'
  const emptyAt = emptyWorkspaceScans.get(ws.id)
  return !emptyAt || Date.now() - emptyAt > EMPTY_WORKSPACE_RESCAN_MS
}

async function buildHostTier(orca) {
  const started = Date.now()
  /** @type {string[]} */
  const warnings = []
  let workspaces = []

  try {
    const listed = await orca.host.call('workspace.list', { includeStatus: true })
    workspaces = Array.isArray(listed?.workspaces) ? listed.workspaces : []
    if (listed?.truncated || listed?.statusTruncated) {
      warnings.push('Workspace list was truncated by Orca')
    }
  } catch (error) {
    orca.log(`workspace.list failed: ${error?.message || error}`)
    // Keep the last good scan so one failed call does not mark every pane stale.
    const previous = fleet.host
    return {
      rows: previous?.rows || [],
      workspaces: previous?.workspaces || 0,
      localWorkspaces: previous?.localWorkspaces || 0,
      remoteWorkspaces: previous?.remoteWorkspaces || 0,
      scanned: 0,
      termSig: previous?.termSig || '',
      warnings: [`workspace.list failed: ${error?.message || error}`],
      failed: true,
      ms: Date.now() - started
    }
  }

  const projects = await getProjects(orca)
  const projectById = new Map(projects.map((p) => [p.id, p]))
  const maxPerWs = clampInt(await getSetting(orca, 'maxCatalogTerminals'), 1, 50, 50)
  const canListTerminals = orca.host.has('terminal.list')
  const canListAgents = orca.host.has('agents.list')

  const ordered = [...workspaces].sort((a, b) => workspaceScore(b) - workspaceScore(a))
  const targets = ordered.filter(shouldScanWorkspace)

  const scans = await mapLimit(targets, HOST_SCAN_CONCURRENCY, async (ws) => {
    const [listedTerminals, listedAgents] = await Promise.all([
      canListTerminals
        ? orca.host.call('terminal.list', { workspaceId: ws.id }).catch((error) => ({ error }))
        : null,
      // Remote or odd ids can refuse agents.list; the terminals still count.
      canListAgents ? orca.host.call('agents.list', { workspaceId: ws.id }).catch(() => null) : null
    ])
    return { ws, listedTerminals, listedAgents }
  })

  /** @type {object[]} */
  const rows = []
  /** @type {Set<string>} */
  const seenTerminals = new Set()

  for (const { ws, listedTerminals, listedAgents } of scans) {
    const project = ws.projectId ? projectById.get(ws.projectId) : null
    const projectName = project?.name || ws.project || null
    const host = hostMeta(ws.hostId)
    if (listedTerminals?.error) {
      warnings.push(`terminal.list failed on ${ws.name} (${host.hostLabel})`)
    }
    const terminals = Array.isArray(listedTerminals?.terminals)
      ? listedTerminals.terminals.slice(0, maxPerWs)
      : []
    const agents = Array.isArray(listedAgents?.agents) ? listedAgents.agents : []
    /** @type {Map<string, object>} */
    const agentsByTerminal = new Map()
    for (const agent of agents) {
      if (agent?.terminalId) agentsByTerminal.set(agent.terminalId, agent)
    }

    const shared = {
      workspaceId: ws.id,
      projectName,
      projectId: ws.projectId || null,
      workspaceName: ws.name,
      workspaceKind: ws.kind,
      hostId: host.hostId,
      hostKind: host.hostKind,
      hostLabel: host.hostLabel,
      branch: ws.branch ?? null,
      status: ws.status || null,
      source: 'host'
    }

    let found = 0
    for (const term of terminals) {
      if (!term?.id || seenTerminals.has(term.id)) continue
      seenTerminals.add(term.id)
      found += 1
      const resolved = resolveSurfaceAgent(term, agentsByTerminal.get(term.id) || null)
      rows.push({
        id: `${ws.id}::${term.id}`,
        terminalId: term.id,
        kind: classifyKindFromResolved(resolved),
        label: resolved.title || term.title || term.id,
        title: term.title || null,
        agent: resolved.agentId,
        agentState: resolved.state,
        sessionId: resolved.sessionId,
        taskTitle: resolved.taskTitle,
        ...shared
      })
    }

    // Agents reported without a matching terminal.list row (seen on some remotes).
    for (const agent of agents) {
      if (!agent?.terminalId || seenTerminals.has(agent.terminalId)) continue
      seenTerminals.add(agent.terminalId)
      found += 1
      const resolved = resolveSurfaceAgent({ title: agent.title }, agent)
      rows.push({
        id: `${ws.id}::${agent.terminalId}`,
        terminalId: agent.terminalId,
        kind: classifyKindFromResolved(resolved),
        label: resolved.title || agent.agent || agent.terminalId,
        title: agent.title || null,
        agent: resolved.agentId,
        agentState: resolved.state,
        sessionId: resolved.sessionId,
        taskTitle: resolved.taskTitle,
        ...shared
      })
    }

    if (!ws.status) {
      if (found === 0) emptyWorkspaceScans.set(ws.id, Date.now())
      else emptyWorkspaceScans.delete(ws.id)
    }
  }

  const localWorkspaces = workspaces.filter((w) => hostMeta(w.hostId).hostKind === 'local').length
  return {
    rows,
    workspaces: workspaces.length,
    localWorkspaces,
    remoteWorkspaces: workspaces.length - localWorkspaces,
    scanned: targets.length,
    termSig: [...seenTerminals].sort().join(','),
    warnings,
    failed: false,
    ms: Date.now() - started
  }
}

/** A catalog row is bindable with a terminal, as a chat, as a bot, or as a bot group. */
function isBindableRow(row) {
  return (
    Boolean(row.terminalId) ||
    Boolean(row.chatId) ||
    (row.kind === 'bot' && Boolean(row.botAddress)) ||
    (row.kind === 'group' && Boolean(row.groupId))
  )
}

/** Merge the last host-tier scan with the cached CLI tier. Pure: no I/O. */
function composeCatalog(orca, host) {
  const catalog = host.rows.map((row) => {
    // Routes may have been learned after this scan; refresh the display name.
    const meta = hostMeta(row.hostId)
    return { ...row, hostLabel: meta.hostLabel }
  })
  /** @type {Map<string, object>} */
  const byTerminal = new Map()
  for (const row of catalog) {
    if (row.terminalId) byTerminal.set(String(row.terminalId), row)
  }

  for (const cliRow of cliFleet.rows) {
    if (!cliRow.terminalId) {
      catalog.push({ ...cliRow })
      continue
    }
    const existing = byTerminal.get(String(cliRow.terminalId))
    if (!existing) {
      const copy = { ...cliRow }
      byTerminal.set(String(cliRow.terminalId), copy)
      catalog.push(copy)
      continue
    }
    applySurfacePatch(existing, cliRow)
    // A terminal a paired server answered for lives on that server.
    if (cliRow.hostKind === 'runtime' && existing.hostKind !== 'runtime') {
      existing.hostId = cliRow.hostId
      existing.hostKind = cliRow.hostKind
      existing.hostLabel = cliRow.hostLabel
    }
  }

  const bindable = catalog.filter(isBindableRow)
  const diag = cliFleet.diag
  const warnings = [...host.warnings]
  if (diag.ok === false && diag.error) warnings.push(`orca CLI: ${diag.error}`)
  for (const route of diag.routes || []) {
    if (!route.ok && route.key !== 'local') {
      warnings.push(`${route.label}: ${route.error || 'did not answer'}`)
    }
  }
  if (diag.bots && !diag.bots.ok && diag.bots.error) {
    warnings.push(`bot list: ${diag.bots.error}`)
  }
  for (const name of diag.bots?.unreachable || []) {
    warnings.push(`Bots on ${name} are unreachable`)
  }
  if (diag.groups?.note) warnings.push(diag.groups.note)
  else if (diag.groups && !diag.groups.ok && diag.groups.error) {
    warnings.push(`bot groups: ${diag.groups.error}`)
  }

  const remoteSurfaces = bindable.filter((c) => c.hostKind && c.hostKind !== 'local').length
  const remoteRoutes = (diag.routes || []).filter((r) => r.key !== 'local').length

  return {
    catalog: bindable,
    meta: {
      warnings: warnings.slice(0, 12),
      // True until the CLI tier has answered once: remote rows may be missing.
      partial: !cliFleet.at && cliFleet.rows.length === 0,
      stale: false,
      localWorkspaces: host.localWorkspaces,
      remoteWorkspaces: Math.max(host.remoteWorkspaces, remoteRoutes ? remoteSurfaces : 0),
      remoteSurfaces,
      chats: bindable.filter((c) => c.chatId).length,
      botAvatars: cliFleet.botAvatars,
      hosts: [...new Set(bindable.map((c) => c.hostLabel).filter(Boolean))],
      agents: bindable.filter((c) => c.kind === 'agent').length,
      bots: bindable.filter((c) => c.kind === 'bot').length,
      groups: bindable.filter((c) => c.kind === 'group').length,
      terminals: bindable.filter((c) => c.kind === 'terminal').length,
      workspaces: host.workspaces,
      scannedWorkspaces: host.scanned,
      hostMs: host.ms,
      cli: {
        ok: diag.ok,
        at: cliFleet.at || null,
        ms: diag.ms,
        scanning: Boolean(cliFleet.inflight),
        routes: diag.routes || [],
        bots: diag.bots || null,
        groups: diag.groups || null,
        callsPerMinute: cliCallsPerMinute()
      },
      cliOk: diag.ok,
      apiMinor: orca.api?.minor ?? null
    }
  }
}

function applySurfacePatch(existing, patch) {
  if (patch.kind && (existing.kind === 'terminal' || patch.kind === 'bot')) {
    existing.kind = patch.kind
  }
  if (patch.agent && !normalizeAgentIdExact(existing.agent)) {
    existing.agent = normalizeAgentIdExact(patch.agent) || existing.agent || patch.agent
  }
  if (patch.agentState && !existing.agentState) existing.agentState = patch.agentState
  if (patch.sessionId && !existing.sessionId) existing.sessionId = patch.sessionId
  if (patch.taskTitle && !existing.taskTitle) existing.taskTitle = patch.taskTitle
  if (patch.label && existing.label === existing.terminalId) existing.label = patch.label
  if (patch.botAddress) {
    existing.botAddress = existing.botAddress || patch.botAddress
    existing.botOn = existing.botOn ?? patch.botOn ?? null
    if (patch.projectName) existing.projectName = patch.projectName
  }
}

// ---------------------------------------------------------------------------
// CLI tier
// ---------------------------------------------------------------------------

const LOCAL_ROUTE = { key: 'local', label: 'Local', hostId: 'local', environment: null }
const SESSION_ADDRESS_PREFIX = 'orca_session_id:'

const cliFleet = {
  /** @type {object[]} rows tagged with the route that produced them */
  rows: [],
  at: 0,
  round: 0,
  dueNow: false,
  /** @type {Promise<boolean> | null} */
  inflight: null,
  /** route key → consecutive failed scans */
  fails: new Map(),
  routes: { list: [LOCAL_ROUTE], at: 0, error: null },
  /** `local:<bot name>` → the picture its owner gave it. */
  botAvatars: {},
  diag: { ok: null, error: null, ms: 0, routes: [], bots: null, groups: null }
}

/** @returns {Promise<boolean>} whether the CLI rows changed */
function refreshCliFleet(orca, { force = false } = {}) {
  if (cliFleet.inflight) return cliFleet.inflight
  const run = (async () => {
    const started = Date.now()
    const before = JSON.stringify(cliFleet.rows)
    cliFleet.round += 1
    const routes = await listCliRoutes(force)
    const [scans, bots] = await Promise.all([
      Promise.all(routes.map((route) => scanCliRoute(route, force))),
      scanCliBots(routes)
    ])
    const groups = await scanCliGroups(routes, bots.rows || [])

    /** @type {object[]} */
    const rows = []
    const keepPrevious = (key) => {
      const fails = (cliFleet.fails.get(key) || 0) + 1
      cliFleet.fails.set(key, fails)
      // A slow or sleeping server keeps its last rows for a few rounds so panes do not flap.
      if (fails <= CLI_ROUTE_KEEP_FAILS) {
        rows.push(...cliFleet.rows.filter((r) => r.routeKey === key))
      }
    }

    const routeDiag = []
    for (const scan of scans) {
      if (scan.ok) {
        cliFleet.fails.delete(scan.route.key)
        rows.push(...scan.rows)
      } else if (scan.skipped) {
        rows.push(...cliFleet.rows.filter((r) => r.routeKey === scan.route.key))
      } else {
        keepPrevious(scan.route.key)
      }
      routeDiag.push({
        key: scan.route.key,
        label: scan.route.label,
        ok: scan.ok,
        error: scan.error || null,
        worktrees: scan.worktrees,
        terminals: scan.terminals,
        surfaces: scan.rows.length,
        ms: scan.ms
      })
    }

    if (bots.ok) {
      cliFleet.fails.delete('bots')
      rows.push(...bots.rows)
    } else {
      keepPrevious('bots')
    }

    if (groups.ok) {
      cliFleet.fails.delete('groups')
      rows.push(...groups.rows)
    } else {
      keepPrevious('groups')
    }

    const localScan = scans.find((s) => s.route.key === 'local')
    cliFleet.botAvatars = await loadLocalBotAvatars(localScan?.botHomes || []).catch((error) => {
      orca.log(`bot avatars failed: ${error?.message || error}`)
      return cliFleet.botAvatars
    })

    const anyOk = scans.some((s) => s.ok) || bots.ok || groups.ok
    const missing = scans.every((s) => s.missing) && bots.missing && groups.missing
    cliFleet.rows = rows
    cliFleet.at = Date.now()
    cliFleet.dueNow = false
    cliFleet.diag = {
      ok: anyOk,
      error: anyOk
        ? cliFleet.routes.error
        : missing
          ? '`orca` was not found on the plugin worker PATH'
          : scans[0]?.error || bots.error || groups.error || 'no CLI call succeeded',
      ms: Date.now() - started,
      routes: routeDiag,
      bots: {
        ok: bots.ok,
        error: bots.error || null,
        count: bots.rows.length,
        unreachable: bots.unreachable || []
      },
      groups: {
        ok: groups.ok,
        error: groups.error || null,
        count: groups.ok ? groups.rows.length : 0,
        note: groups.note || null,
        unsupported: Boolean(groups.unsupported)
      }
    }
    return JSON.stringify(rows) !== before
  })()
  cliFleet.inflight = run
  const settle = () => {
    if (cliFleet.inflight === run) cliFleet.inflight = null
  }
  run.then(settle, settle)
  return run
}

/**
 * This machine plus every paired Orca server. SSH targets are owned by the
 * local runtime, so the local scan already covers them.
 */
async function listCliRoutes(force) {
  const cached = cliFleet.routes
  if (!force && cached.at && Date.now() - cached.at < CLI_ROUTES_TTL_MS) return cached.list

  const result = await runOrca(['host', 'list', '--json'], { timeoutMs: 8000, lane: fleetCliLane })
  if (!result.ok) {
    // Keep the routes we knew; retry sooner than a full TTL.
    cliFleet.routes = {
      list: cached.list,
      at: Date.now() - CLI_ROUTES_TTL_MS + CLI_ROUTES_RETRY_MS,
      error: `host list: ${result.error || 'failed'}`
    }
    return cached.list
  }

  const routes = [LOCAL_ROUTE]
  const seen = new Set(['local'])
  for (const row of extractArray(result.payload, ['hosts'])) {
    if (!row || typeof row !== 'object') continue
    const kind = String(row.kind || '').toLowerCase()
    const id = String(row.id || '')
    const name = String(row.name || id)
    if (kind === 'ssh' && id) {
      hostLabels.set(id.startsWith('ssh:') ? id : `ssh:${id}`, `SSH · ${name}`)
      continue
    }
    if (kind !== 'environment' || !id) continue
    const key = `runtime:${id}`
    if (seen.has(key)) continue
    seen.add(key)
    hostLabels.set(key, name)
    // The id, not the printed selector: the selector is shell-quoted for names with spaces.
    routes.push({ key, label: name, hostId: key, environment: id, name })
  }
  cliFleet.routes = { list: routes, at: Date.now(), error: null }
  return routes
}

async function scanCliRoute(route, force) {
  const started = Date.now()
  const fails = cliFleet.fails.get(route.key) || 0
  // An unreachable server costs a full timeout per call; probe it every few rounds only.
  if (!force && fails >= 2 && cliFleet.round % CLI_ROUTE_RETRY_EVERY !== 0) {
    return {
      route,
      ok: false,
      skipped: true,
      error: 'unreachable, retrying later',
      rows: [],
      worktrees: 0,
      terminals: 0,
      ms: 0
    }
  }
  const opts = {
    environment: route.environment || undefined,
    timeoutMs: route.key === 'local' ? 12000 : 20000,
    lane: fleetCliLane
  }
  // agent list is the authoritative chat/session roster; worktree ps can lag on a sleepy remote.
  const [ps, list, agents] = await Promise.all([
    runOrca(['worktree', 'ps', '--limit', '300', '--json'], opts),
    runOrca(['terminal', 'list', '--json'], opts),
    runOrca(['agent', 'list', '--json'], opts)
  ])
  const worktrees = ps.ok ? extractArray(ps.payload, ['worktrees']) : []
  const terminals = list.ok ? extractArray(list.payload, ['terminals']) : []
  const agentRows = agents.ok ? extractArray(agents.payload, ['agents']) : []
  const ok = ps.ok || list.ok || agents.ok
  let error = null
  if (!ps.ok && !list.ok && !agents.ok) {
    error = `worktree ps: ${ps.error || 'failed'}; agent list: ${agents.error || 'failed'}`
  } else if (!ps.ok) error = `worktree ps: ${ps.error || 'failed'}`
  else if (!list.ok) error = `terminal list: ${list.error || 'failed'}`
  else if (!agents.ok) error = `agent list: ${agents.error || 'failed'}`
  return {
    route,
    ok,
    skipped: false,
    missing: Boolean(ps.missing && list.missing && agents.missing),
    error,
    rows: ok ? rowsFromRouteScan(route, worktrees, terminals, agentRows) : [],
    botHomes: worktrees.filter((ws) => ws?.botHome && ws.path).map((ws) => String(ws.path)),
    worktrees: worktrees.length,
    terminals: terminals.length,
    agents: agentRows.length,
    ms: Date.now() - started
  }
}

function isTermHandle(value) {
  return typeof value === 'string' && value.startsWith('term_')
}

/** A `worktree ps` agent row's terminal handle; chats carry a session address instead. */
function agentTerminalHandle(agent) {
  if (!agent || typeof agent !== 'object') return null
  if (isTermHandle(agent.address)) return agent.address
  if (isTermHandle(agent.terminalHandle)) return agent.terminalHandle
  if (isTermHandle(agent.terminalId)) return agent.terminalId
  return null
}

function shortBranch(branch) {
  const name = String(branch || '').replace(/^refs\/heads\//, '')
  return name || null
}

/** A chat's Orca session id from a `worktree ps` agent row; null for terminal agents. */
function agentChatId(agent) {
  if (!agent || typeof agent !== 'object') return null
  const address = typeof agent.address === 'string' ? agent.address : ''
  if (address.startsWith(SESSION_ADDRESS_PREFIX)) {
    return address.slice(SESSION_ADDRESS_PREFIX.length) || null
  }
  // Hosts that predate `address` still mark a chat as owned by the structured host.
  if (!address && agent.structuredHostOwned && agent.orcaSessionId && !agent.hasLivePty) {
    return String(agent.orcaSessionId)
  }
  return null
}

function rowsFromRouteScan(route, worktrees, terminals, agentList = []) {
  /** @type {Map<string, object>} */
  const wsById = new Map()
  /** @type {Map<string, { agent: object, ws: object }>} */
  const agentByHandle = new Map()
  /** @type {Map<string, { agent: object, ws: object }>} */
  const chats = new Map()
  for (const ws of worktrees) {
    const id = ws?.worktreeId || ws?.id
    if (!id) continue
    wsById.set(String(id), ws)
    for (const agent of Array.isArray(ws.agents) ? ws.agents : []) {
      const handle = agentTerminalHandle(agent)
      if (handle) {
        if (!agentByHandle.has(handle)) agentByHandle.set(handle, { agent, ws })
        continue
      }
      // Agents started as a chat have no terminal at all: only a session id.
      const chatId = agentChatId(agent)
      if (chatId && !chats.has(chatId)) chats.set(chatId, { agent, ws })
    }
  }

  /** @type {object[]} */
  const rows = []
  const seen = new Set()
  for (const term of terminals) {
    const tid = term?.handle || term?.terminalId || term?.id
    if (!tid || seen.has(String(tid))) continue
    seen.add(String(tid))
    const hit = agentByHandle.get(String(tid)) || null
    const ws = wsById.get(String(term.worktreeId)) || hit?.ws || null
    rows.push(cliSurfaceRow(route, String(tid), ws, term, hit?.agent || null))
  }
  // Agents whose terminal the list call missed (it failed, or was truncated).
  for (const [handle, { agent, ws }] of agentByHandle) {
    if (seen.has(handle)) continue
    seen.add(handle)
    rows.push(cliSurfaceRow(route, handle, ws, null, agent))
  }
  for (const [chatId, { agent, ws }] of chats) {
    rows.push(cliChatRow(route, chatId, ws, agent))
  }

  // agent list catches chats (and named terminal sessions) that worktree ps has not attached yet.
  const byPaneKey = new Map()
  for (const term of terminals) {
    if (term?.tabId != null && term?.leafId != null) {
      byPaneKey.set(`${term.tabId}:${term.leafId}`, term)
    }
    if (term?.recordedPaneKey) byPaneKey.set(String(term.recordedPaneKey), term)
  }
  const haveChat = new Set(rows.filter((r) => r.chatId).map((r) => r.chatId))
  const haveTerm = new Set(rows.filter((r) => r.terminalId).map((r) => r.terminalId))
  for (const agent of agentList) {
    if (!agent || typeof agent !== 'object') continue
    const ws =
      (agent.worktreeId && wsById.get(String(agent.worktreeId))) ||
      {
        worktreeId: agent.worktreeId || null,
        displayName: agent.workspace || null,
        repo: agent.repo || null,
        hostId: agent.hostId || null
      }
    const synthetic = {
      agentType: agent.agent,
      state: agent.state,
      orcaSessionId: agent.orcaSessionId,
      conversationName: agent.title,
      taskTitle: agent.title,
      displayName: agent.title,
      lastAssistantMessage: agent.lastAssistantMessage,
      paneKey: agent.paneKey
    }
    if (agent.kind === 'chat' && agent.orcaSessionId) {
      const chatId = String(agent.orcaSessionId)
      if (haveChat.has(chatId)) continue
      haveChat.add(chatId)
      rows.push(cliChatRow(route, chatId, ws, synthetic))
      continue
    }
    if (agent.kind === 'terminal') {
      const term = agent.paneKey ? byPaneKey.get(String(agent.paneKey)) : null
      const handle = term?.handle || agentTerminalHandle(agent) || null
      if (handle) {
        if (haveTerm.has(String(handle))) {
          const existing = rows.find((r) => r.terminalId === String(handle))
          if (existing && !existing.sessionId && agent.orcaSessionId) {
            existing.sessionId = String(agent.orcaSessionId)
          }
          continue
        }
        haveTerm.add(String(handle))
        rows.push(cliSurfaceRow(route, String(handle), ws, term, synthetic))
      } else if (agent.orcaSessionId) {
        const chatId = String(agent.orcaSessionId)
        // Prefer attaching the session id to the worktree's existing agent terminal over a duplicate chat card.
        const existing = rows.find(
          (r) =>
            r.terminalId &&
            r.kind === 'agent' &&
            String(r.workspaceId || '') === String(agent.worktreeId || '') &&
            (!agent.agent || !r.agent || r.agent === agent.agent)
        )
        if (existing) {
          if (!existing.sessionId) existing.sessionId = chatId
          continue
        }
        if (haveChat.has(chatId)) continue
        haveChat.add(chatId)
        rows.push(cliChatRow(route, chatId, ws, synthetic))
      }
    }
  }
  return rows
}

function cliSurfaceRow(route, tid, ws, term, agent) {
  const agentId =
    normalizeAgentIdExact(agent?.agentType) ||
    normalizeAgentIdExact(term?.agentIdentity) ||
    inferAgentId(agent?.agentType, term?.agentIdentity, term?.paneTitle, term?.title)
  const botName = ws?.bot ? String(ws.bot) : null
  const wsId = ws?.worktreeId || ws?.id || term?.worktreeId || null
  const workspaceName = ws?.displayName || wsId || route.label
  const hostId =
    route.key === 'local' ? String(term?.executionHostId || ws?.hostId || 'local') : route.hostId
  const host = hostMeta(hostId)
  return {
    id: `${route.key}:${wsId || ''}::${tid}`,
    workspaceId: wsId ? String(wsId) : null,
    terminalId: tid,
    chatId: null,
    kind: botName ? 'bot' : agentId ? 'agent' : 'terminal',
    label:
      term?.paneTitle ||
      agent?.conversationName ||
      agent?.displayName ||
      term?.title ||
      workspaceName ||
      tid,
    title: term?.title || null,
    agent: agentId,
    agentState: agent?.state || null,
    sessionId: agent?.orcaSessionId || null,
    taskTitle: agent?.taskTitle || null,
    projectName: botName ? `Bot · ${botName}` : ws?.repo || route.label,
    projectId: ws?.repoId || null,
    workspaceName,
    workspaceKind: 'worktree',
    hostId: host.hostId,
    hostKind: host.hostKind,
    hostLabel: route.key === 'local' ? host.hostLabel : route.label,
    branch: shortBranch(ws?.branch || term?.branch),
    status: null,
    botAddress: botName,
    botOn: botName && route.key !== 'local' ? route.name || route.environment : null,
    routeKey: route.key,
    source: `cli:${route.key}`
  }
}

function cliChatRow(route, chatId, ws, agent) {
  const agentId = normalizeAgentIdExact(agent?.agentType) || inferAgentId(agent?.agentType)
  const botName = ws?.bot ? String(ws.bot) : null
  const wsId = ws?.worktreeId || ws?.id || null
  const workspaceName = ws?.displayName || wsId || route.label
  const host = hostMeta(route.key === 'local' ? ws?.hostId || 'local' : route.hostId)
  return {
    id: `${route.key}:${wsId || ''}::chat:${chatId}`,
    workspaceId: wsId ? String(wsId) : null,
    terminalId: null,
    chatId,
    kind: botName ? 'bot' : 'agent',
    label:
      agent?.conversationName ||
      agent?.taskTitle ||
      agent?.displayName ||
      firstLine(agent?.prompt) ||
      (botName ? `${botName} chat` : `${agentId || 'agent'} chat`),
    title: firstLine(agent?.lastAssistantMessage),
    agent: agentId || agent?.agentType || null,
    agentState: agent?.state || null,
    sessionId: chatId,
    taskTitle: agent?.taskTitle || firstLine(agent?.prompt),
    projectName: botName ? `Bot · ${botName}` : ws?.repo || route.label,
    projectId: ws?.repoId || null,
    workspaceName,
    workspaceKind: 'worktree',
    hostId: host.hostId,
    hostKind: host.hostKind,
    hostLabel: route.key === 'local' ? host.hostLabel : route.label,
    branch: shortBranch(ws?.branch),
    status: null,
    botAddress: botName,
    botOn: botName && route.key !== 'local' ? route.name || route.environment : null,
    routeKey: route.key,
    source: `cli:${route.key}`
  }
}

function firstLine(text) {
  const line = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean)
  return line ? line.slice(0, 120) : null
}

/**
 * Bots are chats first: the roster has no terminal for them, so each is listed
 * by address and mailed with `orchestration send`. A bot on a paired server
 * names it in `server.on`; without that, same-named bots on two machines collide.
 */
async function scanCliBots(routes) {
  const result = await runOrca(['bot', 'list', '--json'], { timeoutMs: 12000, lane: fleetCliLane })
  if (!result.ok) {
    return { ok: false, missing: Boolean(result.missing), error: result.error || 'failed', rows: [] }
  }
  const root = unwrapCliPayload(result.payload)
  const unreachable = Array.isArray(root?.unreachable)
    ? root.unreachable.map((server) => server?.name).filter(Boolean)
    : []
  /** @type {object[]} */
  const rows = []
  const seen = new Set()
  for (const bot of extractArray(result.payload, ['bots'])) {
    const name = bot?.name || bot?.id
    if (!name) continue
    const on = bot.server?.on ? String(bot.server.on) : null
    const id = `bot:${on || 'local'}:${name}`
    if (seen.has(id)) continue
    seen.add(id)
    const route = on
      ? routes.find((r) => r.environment === on || r.name === on || r.label === bot.server?.name)
      : null
    const host = hostMeta(on ? route?.hostId || `runtime:${on}` : 'local')
    rows.push({
      id,
      workspaceId: null,
      terminalId: null,
      chatId: null,
      kind: 'bot',
      label: String(name),
      title: bot.specialty || null,
      agent: bot.agent || null,
      agentState: bot.paused ? 'paused' : null,
      sessionId: null,
      taskTitle: firstParagraph(bot.specialty || ''),
      projectName: 'Bots',
      projectId: null,
      workspaceName: String(name),
      workspaceKind: 'bot',
      hostId: host.hostId,
      hostKind: host.hostKind,
      hostLabel: on ? bot.server?.name || route?.label || host.hostLabel : host.hostLabel,
      branch: null,
      status: null,
      botAddress: String(name),
      botOn: on,
      routeKey: 'bots',
      source: 'cli:bots'
    })
  }
  return { ok: true, error: null, rows, unreachable }
}

const groupListState = {
  unsupportedUntil: 0,
  /** environment id → unix ms; a refused or missing read is not retried every poll. */
  readBlockedUntil: new Map()
}

/**
 * Groups are not in `orca bot list`. Ask `orca bot group list` on this computer
 * and each paired server. When that command is missing, groups on this computer
 * are read from Orca's database. Remote groups are not in that file.
 */
async function scanCliGroups(routes, botRows) {
  const names = new Map()
  for (const bot of botRows || []) {
    const address = bot?.botAddress ? String(bot.botAddress) : ''
    if (address) names.set(address.toLowerCase(), address)
  }
  const now = Date.now()
  /** @type {object[]} */
  const cliRows = []
  /** @type {string[]} */
  const remoteGaps = []
  let unsupported = now < groupListState.unsupportedUntil
  let cliError = null
  let missing = false

  if (!unsupported) {
    const local = routes.find((route) => route.key === 'local') || LOCAL_ROUTE
    const first = await listGroupsViaCli(local, names)
    if (first.missing) {
      missing = true
      cliError = first.error
    } else if (first.unsupported) {
      groupListState.unsupportedUntil = now + GROUP_LIST_UNSUPPORTED_MS
      unsupported = true
    } else if (!first.ok) {
      cliError = first.error
    } else {
      cliRows.push(...first.rows)
      const remoteScans = await Promise.all(
        routes.filter((route) => route.key !== 'local').map((route) => listGroupsViaCli(route, names))
      )
      for (const scan of remoteScans) {
        if (scan.ok) cliRows.push(...scan.rows)
        else remoteGaps.push(scan.route.label || scan.route.key)
      }
    }
  }

  const sqlite = await readLocalGroupRows(names)
  /** @type {Map<string, object>} */
  const byId = new Map()
  for (const row of cliRows) byId.set(row.id, row)
  for (const row of sqlite.rows) {
    const existing = byId.get(row.id)
    if (!existing) {
      byId.set(row.id, row)
      continue
    }
    if (!existing.groupRevision && row.groupRevision) existing.groupRevision = row.groupRevision
    if (!existing.workspaceId && row.workspaceId) existing.workspaceId = row.workspaceId
    if (!existing.title && row.title) existing.title = row.title
    if (row.taskTitle && row.taskTitle.length > String(existing.taskTitle || '').length) {
      existing.taskTitle = row.taskTitle
    }
  }

  const remoteRoutes = routes.some((route) => route.key !== 'local')
  const note =
    unsupported && remoteRoutes
      ? 'Paired servers’ bot groups need `orca bot group list`, which this Orca does not have yet. Groups on this computer are still listed.'
      : remoteGaps.length
        ? `Bot groups on ${remoteGaps.slice(0, 3).join(', ')} did not list.`
        : null

  if ((missing || cliError) && !sqlite.ok && cliRows.length === 0) {
    return {
      ok: false,
      missing,
      unsupported,
      error: cliError || sqlite.error || 'bot group list failed',
      rows: [],
      note
    }
  }
  if (!sqlite.ok && unsupported && cliRows.length === 0) {
    return { ok: false, missing: false, unsupported, error: sqlite.error, rows: [], note }
  }
  return {
    ok: true,
    missing: false,
    unsupported,
    error: null,
    rows: [...byId.values()],
    note
  }
}

async function listGroupsViaCli(route, names) {
  const result = await runOrca(['bot', 'group', 'list', '--json'], {
    environment: route.environment,
    timeoutMs: 12000,
    lane: fleetCliLane
  })
  if (!result.ok) {
    return {
      ok: false,
      missing: Boolean(result.missing),
      unsupported: !result.missing && isCliUnsupported(result.error),
      error: result.error,
      route,
      rows: []
    }
  }
  const rows = extractArray(result.payload, ['groups'])
    .map((group) => decorateGroupRow(route, groupCatalogRow(route, group, names)))
    .filter(Boolean)
  return { ok: true, route, rows }
}

async function readLocalGroupRows(names) {
  const dbPath = findOrchestrationDb()
  if (!dbPath) return { ok: true, rows: [] }
  try {
    const data = await readGroupDatabase(dbPath, null)
    const rows = []
    for (const group of data.groups || []) {
      if (data.latest?.[group.id] && !group.latest) group.latest = data.latest[group.id]
      const row = decorateGroupRow(LOCAL_ROUTE, groupCatalogRow(LOCAL_ROUTE, group, names))
      if (row) rows.push(row)
    }
    return { ok: true, rows }
  } catch (error) {
    return { ok: false, error: error?.message || String(error), rows: [] }
  }
}

function decorateGroupRow(route, row) {
  if (!row) return null
  const host = hostMeta(row.hostId)
  row.hostId = host.hostId
  row.hostKind = host.hostKind
  if (route.key === 'local') row.hostLabel = host.hostLabel
  return row
}

async function listCreationWorkspaces(orca) {
  const listed = await orca.host.call('workspace.list', {})
  const workspaces = Array.isArray(listed?.workspaces) ? listed.workspaces : []
  return workspaces
    .filter((workspace) => workspace?.id)
    .map((workspace) => {
      const host = hostMeta(workspace.hostId)
      return {
        id: String(workspace.id),
        name: workspace.name || String(workspace.id),
        branch: workspace.branch || null,
        projectName: workspace.project || null,
        hostId: host.hostId,
        hostKind: host.hostKind,
        hostLabel: host.hostLabel,
        kind: workspace.kind || null
      }
    })
    .sort((a, b) => {
      if (a.hostKind !== b.hostKind) return a.hostKind === 'local' ? -1 : 1
      const host = String(a.hostLabel).localeCompare(String(b.hostLabel))
      if (host) return host
      return String(a.name).localeCompare(String(b.name))
    })
}

async function listInstalledAgents(workspace) {
  const environment = environmentFromHost(workspace.hostId)
  const args = ['agent', 'installed', '--json']
  if (workspace.id) args.push('--worktree', worktreeSelector(workspace.id))
  const result = await runOrca(args, { environment, timeoutMs: 15000 })
  if (!result.ok) return { agents: [], error: result.error || 'could not list harnesses' }
  return { agents: normalizeInstalledAgents(result.payload), error: null }
}

async function createTerminalInWorkspace(orca, workspace, title) {
  const environment = environmentFromHost(workspace.hostId)
  const args = ['terminal', 'create', '--worktree', worktreeSelector(workspace.id), '--json']
  if (title) args.push('--title', title)
  // No --focus. A headless paired server throws "No renderer window", and focus
  // would cover AgentDeck. Local interactive creates are renderer-backed, so the
  // shell starts at the window's columns instead of an 80×24 background PTY.
  const created = await runOrca(args, { environment, timeoutMs: 20000 })
  const described = created.ok ? describeLaunch(created.payload) : null
  if (described?.terminalId) {
    const surface = terminalSurface(workspace, described.terminalId, title)
    surface.freshUntil = Date.now() + CREATE_FRESH_MS
    return surface
  }
  // The CLI said it created one but we could not read the id. Don't call the
  // host API as well — that would open a second terminal.
  if (created.ok) {
    throw Object.assign(new Error('Terminal was created but Orca did not return its id'), {
      code: 'action_failed'
    })
  }
  /** @type {string | null} */
  let hostError = null
  if (!environment && orca.host.has('terminal.create')) {
    try {
      const result = await orca.host.call('terminal.create', {
        workspaceId: workspace.id,
        ...(title ? { title } : {})
      })
      const terminalId = result?.terminalId
      if (terminalId) {
        const surface = terminalSurface(workspace, terminalId, title)
        surface.freshUntil = Date.now() + CREATE_FRESH_MS
        return surface
      }
      hostError = 'terminal.create returned no terminal'
    } catch (error) {
      hostError = error?.message || String(error)
    }
  }
  const detail = [hostError, created.error || described?.detail || 'terminal create failed']
    .filter(Boolean)
    .join(' · ')
  throw Object.assign(new Error(`Could not create a terminal (${detail})`), { code: 'action_failed' })
}

async function launchAgentInWorkspace(orca, workspace, { agent, prompt }) {
  if (!agent) {
    throw Object.assign(new Error('Choose a harness'), { code: 'invalid_params' })
  }
  const environment = environmentFromHost(workspace.hostId)
  const args = [
    'agent',
    'launch',
    '--agent',
    agent,
    '--worktree',
    worktreeSelector(workspace.id),
    '--json'
  ]
  if (prompt) args.push(`--prompt=${prompt}`)
  const launched = await runOrca(args, { environment, timeoutMs: 60000 })
  let launch = launched.ok ? describeLaunch(launched.payload) : null
  /** @type {string | null} */
  let cliError = launched.ok ? null : launched.error || 'agent launch failed'
  if ((!launch?.terminalId && !launch?.chatId) && !environment && orca.host.has('agent.launch')) {
    try {
      const result = await orca.host.call('agent.launch', {
        workspaceId: workspace.id,
        agent,
        ...(prompt ? { prompt } : {})
      })
      const terminalId = result?.terminalId || result?.id
      if (terminalId) launch = { terminalId: String(terminalId), chatId: null, outcomeKind: 'terminal', detail: null }
    } catch (error) {
      if (!cliError || isHostMethodMissing(error)) cliError = error?.message || String(error)
    }
  }
  if (!launch?.terminalId && !launch?.chatId) {
    throw Object.assign(
      new Error(`Could not start ${agent} (${cliError || launch?.detail || 'no terminal or chat came back'})`),
      { code: 'action_failed' }
    )
  }
  const surface = agentSurface(workspace, agent, prompt, launch)
  surface.freshUntil = Date.now() + CREATE_FRESH_MS
  return surface
}

function isHostMethodMissing(error) {
  return /not_permitted|unknown_method|method_not_found|not permitted/i.test(
    `${error?.code || ''} ${error?.message || error}`
  )
}

// ---------------------------------------------------------------------------
// Bot pictures
//
// Orca keeps each bot's picture in its home folder: `bot.json` names a mascot,
// an emoji, or an upload stored beside it as avatar.png. Neither the host API
// nor the CLI exposes it, so this reads the files, which only works for bots
// on this computer.
// ---------------------------------------------------------------------------

const botProfiles = { at: 0, homes: '', value: {} }
/** thumb path → data URL */
const avatarThumbs = new Map()

async function loadLocalBotAvatars(extraHomes) {
  const homesKey = [...extraHomes].sort().join('|')
  if (
    botProfiles.at &&
    botProfiles.homes === homesKey &&
    Date.now() - botProfiles.at < BOT_PROFILE_TTL_MS
  ) {
    return botProfiles.value
  }
  const folders = new Set(extraHomes)
  const root = join(homedir(), '.orca', 'bots')
  for (const name of await readdir(root).catch(() => [])) folders.add(join(root, name))

  /** @type {Record<string, object>} */
  const value = {}
  for (const folder of folders) {
    let record = null
    try {
      record = JSON.parse(await readFile(join(folder, 'bot.json'), 'utf8'))
    } catch {
      continue
    }
    if (!record || typeof record.name !== 'string') continue
    const avatar = await botAvatarFromRecord(folder, record)
    if (avatar) value[`local:${record.name.toLowerCase()}`] = avatar
  }
  botProfiles.at = Date.now()
  botProfiles.homes = homesKey
  botProfiles.value = value
  return value
}

async function botAvatarFromRecord(folder, record) {
  const raw = typeof record.avatar === 'string' ? record.avatar : ''
  const color = /^#[0-9a-f]{6}$/i.test(record.avatarColor || '') ? record.avatarColor : null
  if (!raw) return null
  if (raw.startsWith('mascot:')) {
    const id = raw.slice('mascot:'.length)
    return /^[A-Z][0-9]+$/.test(id) ? { kind: 'mascot', id, color, sig: `${raw}|${color}` } : null
  }
  if (raw.startsWith('upload:')) {
    const src = await botAvatarThumb(folder, String(record.id || record.name), raw.slice(7))
    return src ? { kind: 'image', src, sig: raw } : null
  }
  // Anything else is an emoji, from before Orca had mascots.
  return { kind: 'emoji', emoji: raw.slice(0, 16), color, sig: `${raw}|${color}` }
}

/** Uploads are 512–2000 px; panes need a thumbnail, not megabytes in every catalog message. */
async function botAvatarThumb(folder, botId, version) {
  const source = join(folder, 'avatar.png')
  const info = await stat(source).catch(() => null)
  if (!info) return null
  const safe = `${botId}-${version}`.replace(/[^\w.-]+/g, '_').slice(0, 120)
  const dir = join(tmpdir(), 'agentdeck-avatars')
  const thumb = join(dir, `${safe}-${BOT_AVATAR_THUMB_PX}.png`)
  if (avatarThumbs.has(thumb)) return avatarThumbs.get(thumb)

  let bytes = await readFile(thumb).catch(() => null)
  if (!bytes && process.platform === 'darwin') {
    await mkdir(dir, { recursive: true }).catch(() => {})
    // `sips` ships with macOS; it is a small native tool, not another Orca launch.
    const resized = await runTool('/usr/bin/sips', [
      '-Z',
      String(BOT_AVATAR_THUMB_PX),
      source,
      '--out',
      thumb
    ])
    if (resized) bytes = await readFile(thumb).catch(() => null)
  }
  if (!bytes && info.size <= BOT_AVATAR_INLINE_MAX_BYTES) bytes = await readFile(source).catch(() => null)
  if (!bytes) return null
  const url = `data:image/png;base64,${bytes.toString('base64')}`
  avatarThumbs.set(thumb, url)
  return url
}

function runTool(command, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { stdio: 'ignore' })
    } catch {
      resolve(false)
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      resolve(false)
    }, timeoutMs)
    child.on('error', () => {
      clearTimeout(timer)
      resolve(false)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(code === 0)
    })
  })
}

function firstParagraph(text) {
  const t = String(text || '').trim()
  if (!t) return null
  return t.split(/\n\n/)[0].slice(0, 160)
}

/**
 * Orca CLI almost always wraps payloads as `{ ok, result }` (sometimes `data`).
 * Older AgentDeck only looked at top-level keys, so bot/host/worktree lists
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

// ---------------------------------------------------------------------------
// `orca` CLI runner
//
// The launcher is a shell script that starts a packaged Node/Electron runtime
// and loads the whole CLI, so every call costs real CPU. Calls go through small
// queues instead of all starting at once.
// ---------------------------------------------------------------------------

function createLane(max) {
  let active = 0
  /** @type {Array<{ task: () => Promise<any>, resolve: (value: any) => void }>} */
  const waiting = []
  const pump = () => {
    while (active < max && waiting.length > 0) {
      const { task, resolve } = waiting.shift()
      active += 1
      const done = (value) => {
        active -= 1
        resolve(value)
        pump()
      }
      task().then(done, (error) =>
        done({ ok: false, payload: null, error: error?.message || String(error), code: null })
      )
    }
  }
  return (task) =>
    new Promise((resolve) => {
      waiting.push({ task, resolve })
      pump()
    })
}

/**
 * Like a lane, but background tasks also share a per-minute budget so a full
 * board of busy remote panes cannot keep a core busy starting CLI processes.
 * Urgent tasks (the pane being typed in, a first paint, a forced read) start
 * at once and use up budget the background reads would otherwise get.
 */
function createPacedLane(max, perMinute) {
  let active = 0
  let timer = null
  /** @type {number[]} */
  const starts = []
  /** @type {Array<{ task: () => Promise<any>, resolve: (value: any) => void, urgent: boolean }>} */
  const waiting = []
  const start = ({ task, resolve }) => {
    active += 1
    starts.push(Date.now())
    const done = (value) => {
      active -= 1
      resolve(value)
      pump()
    }
    task().then(done, (error) =>
      done({ ok: false, payload: null, error: error?.message || String(error), code: null })
    )
  }
  const pump = () => {
    clearTimeout(timer)
    timer = null
    while (active < max && waiting.length > 0) {
      const now = Date.now()
      while (starts.length && starts[0] <= now - 60000) starts.shift()
      const urgentAt = waiting.findIndex((item) => item.urgent)
      if (urgentAt >= 0) {
        start(waiting.splice(urgentAt, 1)[0])
        continue
      }
      const budget = Math.max(1, perMinute())
      const gap = 60000 / budget
      const last = starts.length ? starts[starts.length - 1] : 0
      const waitMs = Math.max(
        starts.length >= budget ? starts[0] + 60000 - now : 0,
        last + gap - now
      )
      if (waitMs > 0) {
        timer = setTimeout(pump, waitMs + 5)
        return
      }
      start(waiting.shift())
    }
  }
  return (task, { urgent = false } = {}) =>
    new Promise((resolve) => {
      waiting.push({ task, resolve, urgent })
      pump()
    })
}

let screenCliPerMinute = SCREEN_CLI_PER_MINUTE_DEFAULT
const fleetCliLane = createLane(4)
const screenCliLane = createPacedLane(3, () => screenCliPerMinute)

/** Start times of recent spawns, for the fleet diagnostics. */
const cliSpawnTimes = []

function cliCallsPerMinute() {
  const cutoff = Date.now() - 60000
  while (cliSpawnTimes.length && cliSpawnTimes[0] < cutoff) cliSpawnTimes.shift()
  return cliSpawnTimes.length
}

let cachedOrcaBin = null
let cachedCliEnv = null

function resolveOrcaBin() {
  if (cachedOrcaBin) return cachedOrcaBin
  const explicit = [process.env.ORCA_CLI_COMMAND, process.env.ORCA_CLI, process.env.ORCA_BIN]
  for (const candidate of explicit) {
    try {
      if (candidate && candidate.includes('/') && existsSync(candidate)) {
        cachedOrcaBin = candidate
        return cachedOrcaBin
      }
    } catch {
      /* ignore */
    }
  }
  // Bare name: PATH lookup, with the usual install dirs appended in cliEnv().
  cachedOrcaBin = 'orca'
  return cachedOrcaBin
}

function cliEnv() {
  if (cachedCliEnv) return cachedCliEnv
  const home = process.env.HOME || ''
  const extra = [
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/opt/orca/bin',
    home ? `${home}/.local/bin` : '',
    home ? `${home}/.orca/bin` : ''
  ].filter(Boolean)
  cachedCliEnv = {
    ...process.env,
    PATH: [process.env.PATH || '', ...extra].filter(Boolean).join(':')
  }
  return cachedCliEnv
}

function cliErrorText(stdout, stderr, code) {
  for (const raw of [stdout, stderr]) {
    const text = String(raw || '').trim()
    if (!text.startsWith('{')) continue
    try {
      const parsed = JSON.parse(text)
      const error = parsed?.error
      if (error && typeof error === 'object') {
        return [error.code, error.message].filter(Boolean).join(': ').slice(0, 240)
      }
      if (typeof error === 'string') return error.slice(0, 240)
    } catch {
      /* not JSON */
    }
  }
  const line = String(stderr || stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean)
  return (line || `exit ${code}`).slice(0, 240)
}

function parseCliJson(raw) {
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    // Some builds print a log line before the JSON document.
    const firstObj = raw.indexOf('{')
    const firstArr = raw.indexOf('[')
    const starts = [firstObj, firstArr].filter((i) => i >= 0)
    const start = starts.length ? Math.min(...starts) : -1
    const end = Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']'))
    if (start >= 0 && end > start) {
      try {
        return { ok: true, value: JSON.parse(raw.slice(start, end + 1)) }
      } catch {
        /* fall through */
      }
    }
    return { ok: false, value: null }
  }
}

/**
 * Run one `orca … --json` call.
 * @param {string[]} args
 * @param {{ environment?: string | null, timeoutMs?: number, lane?: ((task: () => Promise<any>) => Promise<any>) | null }} [opts]
 * @returns {Promise<{ ok: boolean, payload: any, error?: string, code?: number | null, missing?: boolean, ms?: number }>}
 */
function runOrca(args, opts = {}) {
  const task = () => spawnOrca(args, opts)
  return opts.lane ? opts.lane(task, { urgent: Boolean(opts.urgent) }) : task()
}

function spawnOrca(args, opts) {
  return new Promise((resolve) => {
    const started = Date.now()
    const argv = [...args]
    // `--environment <id>` sends the call to a paired Orca server; `local` pins it here.
    if (opts.environment) argv.push('--environment', String(opts.environment))
    const timeoutMs = opts.timeoutMs || 8000
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ...result, ms: Date.now() - started })
    }

    let child
    try {
      child = spawn(resolveOrcaBin(), argv, {
        cwd: process.env.HOME || '/',
        env: cliEnv(),
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      resolve({
        ok: false,
        payload: null,
        error: `spawn failed: ${error?.message || error}`,
        code: null,
        missing: error?.code === 'ENOENT',
        ms: 0
      })
      return
    }
    cliSpawnTimes.push(started)

    const chunks = []
    const errChunks = []
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      finish({ ok: false, payload: null, error: `timed out after ${timeoutMs}ms`, code: null })
    }, timeoutMs)

    child.stdout.on('data', (d) => chunks.push(d))
    child.stderr.on('data', (d) => errChunks.push(d))
    child.on('error', (error) => {
      finish({
        ok: false,
        payload: null,
        error: error?.code === 'ENOENT' ? '`orca` not found on PATH' : error?.message || String(error),
        code: null,
        missing: error?.code === 'ENOENT'
      })
    })
    child.on('close', (code) => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      const stderr = Buffer.concat(errChunks).toString('utf8').trim()
      if (code !== 0) {
        finish({ ok: false, payload: null, error: cliErrorText(raw, stderr, code), code })
        return
      }
      if (!raw) {
        finish({ ok: false, payload: null, error: 'empty output', code })
        return
      }
      const parsed = parseCliJson(raw)
      if (!parsed.ok) {
        finish({ ok: false, payload: null, error: `unreadable output (${raw.slice(0, 60)})`, code })
        return
      }
      if (parsed.value && parsed.value.ok === false) {
        finish({ ok: false, payload: parsed.value, error: cliErrorText(raw, stderr, code), code })
        return
      }
      finish({ ok: true, payload: parsed.value, code })
    })
  })
}

function formatContextText(context) {
  const lines = [
    `AgentDeck context`,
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

// ---------------------------------------------------------------------------
// Terminal screens
//
// The host API reads a terminal's raw output stream in-process (cheap, but TUIs
// come back as stacked repaint fragments). `orca terminal read --screen` gives
// the rendered frame but costs a process spawn. So: probe the stream every
// tick, and only pay for a rendered frame when the stream actually changed.
// Terminals on a paired server are not in this runtime at all; they are read
// through the CLI with `--environment`, on a slower, backing-off cadence.
// ---------------------------------------------------------------------------

/**
 * @typedef {object} ScreenEntry
 * @property {number} rev        bumps whenever text/source change
 * @property {string | null} text
 * @property {string | null} source
 * @property {string | null} state     a chat's latest turn: working, done, …
 * @property {string | null} probe     last host stream read
 * @property {boolean} pending         stream changed since the last rendered frame
 * @property {number} changedAt
 * @property {number} cliAt            last rendered-frame attempt
 * @property {number} cliFails
 * @property {number} cliRetryAt
 * @property {boolean} noScreen        host too old for --screen
 * @property {number} nextAt           CLI-only path: next allowed read
 * @property {number} fails
 * @property {number} unchanged
 * @property {number} wantedAt
 * @property {Promise<void> | null} inflight
 * @property {(() => void) | null} onFirst
 */

/** @type {Map<string, ScreenEntry>} */
const screens = new Map()
const screenPushQueue = new Set()
let screenPushTimer = null
/** Set when the CLI binary itself is missing, so panes stop trying it for a while. */
let cliDownUntil = 0

function screenEntry(terminalId) {
  let entry = screens.get(terminalId)
  if (!entry) {
    entry = {
      rev: 0,
      text: null,
      source: null,
      state: null,
      probe: null,
      pending: false,
      changedAt: 0,
      cliAt: 0,
      cliFails: 0,
      cliRetryAt: 0,
      noScreen: false,
      nextAt: 0,
      fails: 0,
      unchanged: 0,
      wantedAt: 0,
      inflight: null,
      onFirst: null,
      aliases: []
    }
    screens.set(terminalId, entry)
  }
  return entry
}

function pruneScreens() {
  if (screens.size <= SCREEN_CACHE_MAX) return
  const cutoff = Date.now() - SCREEN_CACHE_IDLE_MS
  for (const [terminalId, entry] of screens) {
    if (entry.wantedAt < cutoff && !entry.inflight) screens.delete(terminalId)
  }
}

/** @returns {boolean} whether the visible screen changed */
function setScreen(orca, key, entry, text, source, state = null) {
  const first = entry.text == null
  if (!first && entry.text === text && entry.source === source && entry.state === state) {
    return false
  }
  entry.text = text
  entry.source = source
  entry.state = state
  entry.rev += 1
  if (entry.onFirst) {
    const notify = entry.onFirst
    entry.onFirst = null
    notify()
  }
  screenPushQueue.add(key)
  // Mirror under every alias the pane might still be keyed by (terminal vs chat:session).
  for (const alias of entry.aliases || []) {
    if (!alias || alias === key) continue
    const other = screenEntry(alias)
    other.aliases = entry.aliases
    other.wantedAt = Math.max(other.wantedAt || 0, entry.wantedAt || 0)
    if (other.text === text && other.source === source && other.state === state) continue
    other.text = text
    other.source = source
    other.state = state
    other.rev += 1
    if (other.onFirst) {
      const notify = other.onFirst
      other.onFirst = null
      notify()
    }
    screenPushQueue.add(alias)
  }
  if (!screenPushTimer) {
    screenPushTimer = setTimeout(() => {
      screenPushTimer = null
      const keys = [...screenPushQueue]
      screenPushQueue.clear()
      /** @type {Record<string, object>} */
      const payload = {}
      const cutoff = Date.now() - PANEL_ACTIVE_WINDOW_MS
      for (const id of keys) {
        const current = screens.get(id)
        if (
          current?.text != null &&
          (current.wantedAt >= cutoff || current.inflight || current.source === 'loading')
        ) {
          payload[id] = screenPayload(current)
        }
      }
      if (Object.keys(payload).length) {
        orca.panels.post('deck.screens', { screens: payload, at: Date.now() })
      }
    }, SCREEN_PUSH_BATCH_MS)
  }
  return true
}

function screenPayload(entry) {
  return { text: entry.text, source: entry.source, state: entry.state, rev: entry.rev }
}

/**
 * What a pane shows: a terminal, a chat, or a bot (its Home Chat).
 * @typedef {{ terminalId?: string | null, chatId?: string | null, sessionId?: string | null, botAddress?: string | null, botOn?: string | null, hostId?: string | null }} ScreenTarget
 */

/** Same key the panel computes for a binding. */
function screenKeyOf(target) {
  // A group room is not the hidden folder's terminal, and not a member's chat.
  if (target?.groupId) return `group:${target.botOn || 'local'}:${target.groupId}`
  // Prefer a session transcript key when we have one: agent read works for chats and
  // for named terminal agents, and does not need a live PTY on a sleepy remote.
  if (target?.chatId) return `chat:${target.chatId}`
  if (target?.sessionId) return `chat:${target.sessionId}`
  if (target?.terminalId) return String(target.terminalId)
  if (target?.botAddress) return `bot:${target.botOn || 'local'}:${target.botAddress}`
  return null
}

function normalizeTarget(raw) {
  if (!raw || typeof raw !== 'object') return null
  const target = {
    terminalId: raw.terminalId ? String(raw.terminalId) : null,
    chatId: raw.chatId
      ? String(raw.chatId).replace(/^chat:/, '').replace(SESSION_ADDRESS_PREFIX, '')
      : null,
    sessionId: raw.sessionId
      ? String(raw.sessionId).replace(/^chat:/, '').replace(SESSION_ADDRESS_PREFIX, '')
      : null,
    botAddress: raw.botAddress ? String(raw.botAddress).replace(/^bot:/, '') : null,
    botOn: raw.botOn ? String(raw.botOn) : null,
    groupId: raw.groupId ? String(raw.groupId) : null,
    groupRevision: Number(raw.groupRevision) > 0 ? Number(raw.groupRevision) : null,
    workspaceId: raw.workspaceId ? String(raw.workspaceId) : null,
    hostId: raw.hostId ? String(raw.hostId) : null,
    kind: raw.kind ? String(raw.kind) : null,
    agent: raw.agent ? String(raw.agent) : null
  }
  return screenKeyOf(target) ? target : null
}

function fleetRowForTarget(target) {
  if (!target) return null
  return [...(cliFleet.rows || []), ...(fleet.value?.catalog || [])].find(
    (r) =>
      (target.groupId &&
        r.groupId === target.groupId &&
        (r.botOn || null) === (target.botOn || null)) ||
      (target.terminalId && r.terminalId === target.terminalId) ||
      (target.sessionId && (r.sessionId === target.sessionId || r.chatId === target.sessionId)) ||
      (target.chatId && (r.chatId === target.chatId || r.sessionId === target.chatId))
  )
}

/** Attach a late sessionId, agent, and terminal from the fleet so keys and fallbacks line up. */
function resolveScreenTarget(target) {
  if (!target) return target
  const row = fleetRowForTarget(target)
  if (!row) return target
  return {
    ...target,
    terminalId: target.terminalId || row.terminalId || null,
    sessionId: target.sessionId || (!target.chatId && row.sessionId ? String(row.sessionId) : target.sessionId),
    kind: target.kind || row.kind || null,
    agent: target.agent || row.agent || null,
    groupId: target.groupId || row.groupId || null,
    groupRevision: target.groupRevision || row.groupRevision || null,
    workspaceId: target.workspaceId || row.workspaceId || null,
    botOn: target.botOn || row.botOn || null,
    hostId: target.hostId || row.hostId || null
  }
}

function sessionKeyOf(target) {
  return target?.chatId || target?.sessionId || null
}

/** Pi and other harnesses have no transcript file. A missing Claude transcript is the same. */
function wantsTerminalScreen(target) {
  if (!target?.terminalId) return false
  if (target.botAddress && !target.terminalId) return false
  const id = sessionKeyOf(target)
  if (id && transcriptMiss.has(String(id))) return true
  if (target.agent && !TRANSCRIPT_AGENTS.has(String(target.agent))) return true
  return false
}

function isNoTranscriptError(error) {
  return /agent_no_transcript|transcript missing|nothing to read here|no transcript location/i.test(
    String(error || '')
  )
}

function environmentFromHost(hostId) {
  if (typeof hostId === 'string' && hostId.startsWith('runtime:')) {
    return hostId.slice('runtime:'.length) || null
  }
  return null
}

/** Map a host id, bot `--on`, or route label to the CLI `--environment` selector (prefer id). */
function resolveCliEnvironment(...hints) {
  return pairedEnvironment(hints, cliFleet.routes?.list || [])
}

/** A terminal id that is actually in the current fleet, not a stale handle on a saved transcript. */
function liveTerminalId(explicit, target) {
  const rows = [...(cliFleet.rows || []), ...(fleet.value?.catalog || [])]
  const wanted = explicit ? String(explicit) : ''
  if (wanted && rows.some((row) => row.terminalId && String(row.terminalId) === wanted)) return wanted
  const id = target?.chatId || target?.sessionId
  // A shell has no session. Focusing it does not reopen a saved conversation.
  if (wanted && !id) return wanted
  if (!id) return null
  const hit = rows.find(
    (row) => row.terminalId && (row.sessionId === id || row.chatId === id)
  )
  return hit ? String(hit.terminalId) : null
}

/** Where `agent show` says this session is. Null when the command cannot answer. */
async function showAgentPlace(target) {
  const id = target?.chatId || target?.sessionId
  if (!id) return null
  const environment = environmentForChat(target)
  const result = await runOrca(['agent', 'show', `${SESSION_ADDRESS_PREFIX}${id}`, '--json'], {
    environment,
    timeoutMs: 8000
  })
  if (!result.ok) return null
  return interpretAgentShow(unwrapCliPayload(result.payload))
}

/** Where a chat or bot is answered from: a paired server, or null for this computer. */
function environmentForChat(target) {
  return resolveCliEnvironment(target.hostId, target.botOn)
}

/** `bot chats open` / `terminal switch` JSON: did a window actually move? */
function cliSaysFocused(payload) {
  const root = unwrapCliPayload(payload)
  if (!root || typeof root !== 'object') return null
  if (typeof root.focused === 'boolean') return root.focused
  if (root.focus && typeof root.focus.navigated === 'boolean') return root.focus.navigated
  if (root.reveal && typeof root.reveal.navigated === 'boolean') return root.reveal.navigated
  return null
}

function workspaceIdForSession(chatId) {
  const id = String(chatId || '')
  if (!id) return null
  const row = [...(cliFleet.rows || []), ...(fleet.value?.catalog || [])].find(
    (r) => r.workspaceId && (r.chatId === id || r.sessionId === id)
  )
  return row?.workspaceId ? String(row.workspaceId) : null
}

/**
 * Open a bot's chat in the Orca window this plugin is running in.
 * `bot chats open --environment` only publishes the tab on the paired server,
 * and Orca refuses to move a paired device's window from that call. Follow it
 * with a local workspace.open so this desktop switches to the bot's home.
 */
async function openBotInThisWindow(orca, target, openedWorkspace) {
  const environment = environmentForChat(target)
  const chatId =
    target.chatId ||
    (await resolveBotHomeChat(target.botAddress, environment, { urgent: true })).chatId
  if (!chatId) return { focused: false, reason: 'this bot has no open chat', openedWorkspace }
  const opened = await runOrca(
    ['bot', 'chats', 'open', chatId, '--bot', target.botAddress, '--focus', '--json'],
    { environment, timeoutMs: 10000 }
  )
  if (!opened.ok) {
    return { focused: false, reason: opened.error || 'could not open the chat', openedWorkspace }
  }
  // This computer's own bot: the CLI talks to the desktop and --focus moves it.
  if (!environment && cliSaysFocused(opened.payload) !== false) {
    return { focused: true, openedWorkspace, via: 'cli' }
  }
  let workspaceId = workspaceIdForSession(chatId)
  if (!workspaceId) {
    const shown = await runOrca(['agent', 'show', String(chatId), '--json'], {
      environment,
      timeoutMs: 10000
    })
    if (shown.ok) {
      const place = extractArray(shown.payload, ['places']).find((row) => row?.worktreeId)
      if (place?.worktreeId) workspaceId = String(place.worktreeId)
    }
  }
  if (workspaceId && orca.host.has('workspace.open')) {
    try {
      await orca.host.call('workspace.open', { workspaceId })
      return { focused: true, openedWorkspace: true, via: 'workspace' }
    } catch (error) {
      return {
        focused: false,
        reason: error?.message || String(error),
        openedWorkspace
      }
    }
  }
  return {
    focused: false,
    reason: environment
      ? 'Opened the chat on the paired server, but this Orca window did not switch to it'
      : 'could not find the workspace that holds this chat',
    openedWorkspace
  }
}

/** The paired-server environment a terminal lives on, or null for this runtime. */
function environmentForTerminal(terminalId, hostHint) {
  return resolveCliEnvironment(terminalHosts.get(String(terminalId)) || hostHint || null)
}

/** Terminals whose output changed recently share the rendered-frame budget. */
function hotScreenCount() {
  const cutoff = Date.now() - SCREEN_HOT_WINDOW_MS
  let hot = 0
  for (const entry of screens.values()) {
    if (entry.changedAt > cutoff && entry.wantedAt > cutoff) hot += 1
  }
  return hot
}

function renderedFrameInterval(priority) {
  if (priority) return SCREEN_CLI_PRIORITY_MIN_MS
  return Math.max(SCREEN_CLI_MIN_MS, (hotScreenCount() / SCREEN_CLI_BUDGET_PER_SEC) * 1000)
}

/**
 * @param {ScreenTarget} target
 * @param {{ preferCli?: boolean, force?: boolean, priority?: boolean }} [opts]
 * @returns {Promise<void>}
 */
function screenAliasesFor(target, key) {
  const aliases = new Set([key].filter(Boolean))
  if (target?.groupId) aliases.add(`group:${target.botOn || 'local'}:${target.groupId}`)
  if (target?.terminalId) aliases.add(String(target.terminalId))
  if (target?.chatId) aliases.add(`chat:${target.chatId}`)
  if (target?.sessionId) aliases.add(`chat:${target.sessionId}`)
  if (target?.botAddress) aliases.add(`bot:${target.botOn || 'local'}:${target.botAddress}`)
  return [...aliases]
}

function refreshScreen(orca, target, opts = {}) {
  const resolved = resolveScreenTarget(target)
  const key = screenKeyOf(resolved)
  const entry = screenEntry(key)
  entry.wantedAt = Date.now()
  entry.aliases = screenAliasesFor(resolved, key)
  if (entry.inflight) {
    // A send or a still-running turn arrived while a read was out. Do it again
    // when that read returns, instead of dropping the update.
    if (opts.force || opts.priority || entry.state === 'working') entry.again = opts
    return entry.inflight
  }
  // Chats and transcript-backed agents use `agent read`. Pi and a missing
  // transcript fall through to the live terminal; that is the screen Orca can show.
  const sessionChatId = resolved.chatId || resolved.sessionId || null
  const isGroup = Boolean(resolved.groupId || resolved.kind === 'group')
  const isBot = Boolean(resolved.botAddress && !resolved.terminalId)
  const isAgentKind = resolved.kind === 'agent' || resolved.kind === 'bot'
  const useAgentRead = !isGroup && !wantsTerminalScreen(resolved) && Boolean(sessionChatId || isBot)
  const work = isGroup
    ? refreshGroupScreen(orca, key, entry, resolved, opts)
    : useAgentRead
    ? refreshChatScreen(orca, key, entry, { ...resolved, chatId: sessionChatId || resolved.chatId }, opts)
    : isAgentKind && !resolved.terminalId
      ? refreshAgentTerminalScreen(orca, key, entry, resolved, opts)
      : doRefreshScreen(orca, resolved.terminalId, entry, resolved.hostId, opts)
  const run = work
    .catch((error) => orca.log(`screen read failed for ${key}: ${error?.message || error}`))
    .then(() => {
      if (entry.inflight === run) entry.inflight = null
      const again = entry.again
      entry.again = null
      if (again) void refreshScreen(orca, target, { ...again, force: true })
    })
  entry.inflight = run
  return run
}

/** Agent terminals on a sleepy remote: discover session id, then agent read — never stick on --screen. */
async function refreshAgentTerminalScreen(orca, key, entry, target, opts) {
  const environment = environmentForTerminal(target.terminalId, target.hostId)
  if (entry.text == null || entry.source === 'loading') {
    const where = environment
      ? ` on ${hostLabels.get(`runtime:${environment}`) || environment}`
      : ''
    setScreen(orca, key, entry, `… looking up session id${where}`, 'loading')
  }
  const sessionId = await lookupSessionIdForTerminal(target.terminalId, environment, opts)
  if (sessionId) {
    entry.aliases = screenAliasesFor({ ...target, sessionId }, `chat:${sessionId}`)
    await refreshChatScreen(
      orca,
      `chat:${sessionId}`,
      screenEntry(`chat:${sessionId}`),
      { ...target, sessionId, chatId: sessionId },
      opts
    )
    // Keep the terminal-keyed entry in sync for panes that have not remounted yet.
    const chatEntry = screens.get(`chat:${sessionId}`)
    if (chatEntry?.text != null) {
      setScreen(orca, key, entry, chatEntry.text, chatEntry.source, chatEntry.state)
    }
    return
  }
  // Last resort: PTY read (often unavailable on remote), then a clear error.
  await doRefreshScreen(orca, target.terminalId, entry, target.hostId, opts)
  if (entry.source === 'loading' || entry.text == null || entry.source === 'empty') {
    setScreen(
      orca,
      key,
      entry,
      `// no Orca session id for ${target.terminalId} yet\n// agent list did not report one — open/turn the agent in Orca, then refresh fleet`,
      'empty'
    )
  }
}

async function lookupSessionIdForTerminal(terminalId, environment, opts = {}) {
  const existing = resolveScreenTarget({ terminalId })
  if (existing?.sessionId) return String(existing.sessionId)
  const result = await runOrca(['agent', 'list', '--json'], {
    environment: environment || undefined,
    timeoutMs: environment ? 20000 : 10000,
    lane: screenCliLane,
    urgent: Boolean(opts.force || opts.priority)
  })
  if (!result.ok) return null
  const agents = extractArray(result.payload, ['agents'])
  const row =
    [...(cliFleet.rows || []), ...(fleet.value?.catalog || [])].find((r) => r.terminalId === terminalId) ||
    null
  for (const agent of agents) {
    if (!agent?.orcaSessionId || agent.kind === 'chat') continue
    if (row?.workspaceId && agent.worktreeId && String(agent.worktreeId) !== String(row.workspaceId)) {
      continue
    }
    if (row?.agent && agent.agent && row.agent !== agent.agent) continue
    // paneKey match when the fleet row remembered it
    if (agent.paneKey && row?.paneKey && String(agent.paneKey) !== String(row.paneKey)) continue
    const sessionId = String(agent.orcaSessionId)
    if (row) row.sessionId = sessionId
    return sessionId
  }
  // Single terminal agent on that host/worktree — take it.
  const candidates = agents.filter(
    (a) =>
      a?.orcaSessionId &&
      a.kind !== 'chat' &&
      (!row?.workspaceId || !a.worktreeId || String(a.worktreeId) === String(row.workspaceId))
  )
  if (candidates.length === 1) {
    const sessionId = String(candidates[0].orcaSessionId)
    if (row) row.sessionId = sessionId
    return sessionId
  }
  return null
}

async function doRefreshScreen(orca, terminalId, entry, hostHint, opts) {
  const environment = environmentForTerminal(terminalId, hostHint)
  if (environment) {
    await refreshScreenViaCli(orca, terminalId, entry, environment, opts, null)
    return
  }

  let probe = null
  let probeError = null
  if (orca.host.has('terminal.read')) {
    try {
      probe = coerceScreenText(
        await orca.host.call('terminal.read', { terminalId, maxLines: SCREEN_PROBE_LINES })
      )
    } catch (error) {
      probeError = error?.message || String(error)
    }
  } else {
    probeError = 'terminal.read unavailable'
  }

  if (probe == null) {
    // Not a terminal of this runtime (or it is gone); the CLI may still reach it.
    await refreshScreenViaCli(orca, terminalId, entry, null, opts, probeError)
    return
  }

  const now = Date.now()
  if (probe !== entry.probe) {
    entry.probe = probe
    entry.pending = true
    entry.changedAt = now
  }
  const streamText = probe.trim() ? probe : `// no output yet for ${terminalId}`
  const cliAllowed = opts.preferCli !== false && now >= cliDownUntil && now >= entry.cliRetryAt
  if (!cliAllowed) {
    entry.pending = false
    // The raw stream is the unwrapped scrollback (often 80 columns). Don't put it
    // back over a frame that already has the window's layout.
    if (!hasRenderedFrame(entry)) setScreen(orca, terminalId, entry, streamText, 'host-stream')
    return
  }

  const due =
    opts.force ||
    entry.cliAt === 0 ||
    (entry.pending && now - entry.cliAt >= renderedFrameInterval(opts.priority))
  if (!due) return

  if (entry.text == null) setScreen(orca, terminalId, entry, '… opening terminal', 'loading')
  entry.pending = false
  entry.cliAt = Date.now()
  const frame = await readScreenFromCli(terminalId, null, entry, isUrgentRead(entry, opts))
  entry.cliAt = Date.now()
  if (frame.ok && frame.text.trim()) {
    entry.cliFails = 0
    const source = frame.source && frame.source !== 'host-stream' ? frame.source : 'screen'
    setScreen(orca, terminalId, entry, frame.text, source)
    return
  }
  if (frame.missing) cliDownUntil = Date.now() + CLI_DOWN_BACKOFF_MS
  entry.cliFails += 1
  entry.cliRetryAt = Date.now() + Math.min(60000, 4000 * 2 ** Math.min(entry.cliFails, 4))
  if (!hasRenderedFrame(entry)) setScreen(orca, terminalId, entry, streamText, 'host-stream')
}

function hasRenderedFrame(entry) {
  if (entry?.text == null) return false
  return entry.source !== 'host-stream' && entry.source !== 'loading' && entry.source !== 'empty'
}

async function refreshScreenViaCli(orca, terminalId, entry, environment, opts, hostError) {
  const now = Date.now()
  if (!opts.force && entry.text != null && entry.source !== 'loading' && now < entry.nextAt) return
  if (now < cliDownUntil && !opts.force) {
    if (entry.text == null || entry.source === 'loading') {
      setScreen(orca, terminalId, entry, unreadableNote(terminalId, hostError, 'orca CLI not found'), 'empty')
    }
    return
  }
  if (entry.text == null || entry.source === 'loading') {
    const where = environment
      ? ` on ${hostLabels.get(`runtime:${environment}`) || environment}`
      : ''
    setScreen(orca, terminalId, entry, `… reading terminal${where}`, 'loading')
  }
  const frame = await readScreenFromCli(terminalId, environment, entry, isUrgentRead(entry, opts))
  if (frame.ok) {
    let text = frame.text.trim() ? frame.text : `// no output yet for ${terminalId}`
    let source = frame.source
    // A remote --screen can keep returning the same frame while the stream
    // (what the person is typing, or the bot just printed) has moved on.
    if (environment && (opts.priority || opts.force) && text === (entry.text || '').trim()) {
      const stream = await runOrca(
        ['terminal', 'read', '--terminal', String(terminalId), '--json'],
        { environment, timeoutMs: 9000, lane: screenCliLane, urgent: true }
      )
      if (stream.ok) {
        const streamText = coerceScreenText(stream.payload).trim()
        if (streamText && streamText !== text) {
          text = streamText
          source = 'stream'
        }
      }
    }
    const changed = setScreen(orca, terminalId, entry, text, source)
    entry.fails = 0
    entry.unchanged = changed ? 0 : entry.unchanged + 1
    if (changed) entry.changedAt = Date.now()
    const step = opts.priority ? 0 : Math.min(entry.unchanged, REMOTE_SCREEN_STEPS_MS.length - 1)
    entry.nextAt = Date.now() + (opts.priority ? 1000 : REMOTE_SCREEN_STEPS_MS[step])
    return
  }
  if (frame.missing) cliDownUntil = Date.now() + CLI_DOWN_BACKOFF_MS
  entry.fails += 1
  entry.nextAt = Date.now() + Math.min(60000, 5000 * 2 ** Math.min(entry.fails - 1, 4))
  if (
    environment &&
    !opts.skipTranscript &&
    (entry.text == null || entry.source === 'empty' || entry.source === 'loading')
  ) {
    const sessionId = await lookupSessionIdForTerminal(terminalId, environment, opts)
    if (sessionId && !transcriptMiss.has(String(sessionId))) {
      const chatKey = `chat:${sessionId}`
      const chatEntry = screenEntry(chatKey)
      chatEntry.aliases = screenAliasesFor(
        { terminalId, sessionId, hostId: hostHintFromEnv(environment) },
        chatKey
      )
      await refreshChatScreen(
        orca,
        chatKey,
        chatEntry,
        { terminalId, sessionId, chatId: sessionId, hostId: hostHintFromEnv(environment) },
        { ...opts, force: true, fromTerminal: true }
      )
      if (chatEntry.text != null && chatEntry.source !== 'loading' && chatEntry.source !== 'empty') {
        setScreen(orca, terminalId, entry, chatEntry.text, chatEntry.source, chatEntry.state)
        return
      }
    }
  }
  if (entry.text == null || entry.source === 'empty' || entry.source === 'loading') {
    setScreen(orca, terminalId, entry, unreadableNote(terminalId, hostError, frame.error), 'empty')
  }
}

function hostHintFromEnv(environment) {
  return environment ? `runtime:${environment}` : null
}

function unreadableNote(terminalId, hostError, cliError) {
  const parts = []
  if (hostError) parts.push(`host: ${hostError}`)
  if (cliError) parts.push(`cli: ${cliError}`)
  return `// cannot read ${terminalId} yet\n// ${parts.join(' · ') || 'no reader answered'}`
}

/** Reads a person is waiting on skip the background budget. */
function isUrgentRead(entry, opts) {
  return Boolean(
    opts.force ||
      opts.priority ||
      entry.text == null ||
      entry.source === 'empty' ||
      entry.source === 'loading'
  )
}

async function readScreenFromCli(terminalId, environment, entry, urgent = false) {
  const opts = {
    environment,
    timeoutMs: environment ? 9000 : 5000,
    lane: screenCliLane,
    urgent
  }
  const base = ['terminal', 'read', '--terminal', String(terminalId)]
  let result = null
  if (!entry.noScreen) {
    result = await runOrca([...base, '--screen', '--json'], opts)
    if (!result.ok && /incompatible_runtime|does not support --screen/i.test(result.error || '')) {
      entry.noScreen = true
      result = null
    }
  }
  if (!result) result = await runOrca([...base, '--json'], opts)
  if (!result.ok) {
    return { ok: false, text: '', source: null, error: result.error, missing: Boolean(result.missing) }
  }
  return {
    ok: true,
    text: coerceScreenText(result.payload),
    source: screenMeta(result.payload) || (entry.noScreen ? 'stream' : 'screen'),
    error: null,
    missing: false
  }
}

/** One fresh read, for callers that need the text itself (copy context). */
async function readTerminalScreen(orca, terminalId, hostHint) {
  const preferCli = (await getSetting(orca, 'preferScreenCli')) !== false
  const entry = screenEntry(terminalId)
  entry.wantedAt = Date.now()
  await refreshScreen(orca, { terminalId, hostId: hostHint }, { preferCli, force: true })
  return { text: entry.text || '', source: entry.source || 'empty' }
}

/**
 * Type into a terminal. The host API only reaches terminals of the focused
 * workspace, and never a paired server's, so the CLI covers the rest.
 */
async function sendToTerminal(orca, terminalId, hostHint, text, enter) {
  const environment = environmentForTerminal(terminalId, hostHint)
  let hostError = null
  if (!environment && orca.host.has('terminal.sendText')) {
    try {
      const result = await orca.host.call('terminal.sendText', { terminalId, text, enter })
      if (result?.accepted !== false) return { accepted: true, via: 'host' }
      hostError = 'not accepted'
    } catch (error) {
      hostError = error?.message || String(error)
    }
  }
  // `--text=` form: a prompt starting with `--` must not parse as a flag.
  const args = ['terminal', 'send', '--terminal', String(terminalId), `--text=${text}`]
  if (enter) args.push('--enter')
  args.push('--json')
  const sent = await runOrca(args, { environment, timeoutMs: 20000 })
  if (!sent.ok) {
    const detail = [hostError ? `host: ${hostError}` : null, `cli: ${sent.error || 'failed'}`]
      .filter(Boolean)
      .join(' · ')
    throw Object.assign(new Error(`Could not send to ${terminalId} (${detail})`), {
      code: 'action_failed'
    })
  }
  return { accepted: true, via: environment ? 'cli-remote' : 'cli' }
}

// ---------------------------------------------------------------------------
// Chats
//
// An agent started as a chat, and every bot, has no terminal: Orca keeps a
// conversation instead. `orca agent read` returns it and `orca agent send`
// types into it, on whichever Orca host runs it.
// ---------------------------------------------------------------------------

/** `<environment>:<bot name>` → the chat a message to that bot lands in. */
const botHomeChats = new Map()

function botChatIdOf(chat) {
  return chat?.id
    ? String(chat.id).replace(/^chat:/, '').replace(SESSION_ADDRESS_PREFIX, '')
    : null
}

function describeBotChat(chat) {
  if (!chat) return { chatId: null, title: null, lastSaid: null, lastAsked: null, followed: false }
  const ownerHome = Boolean(chat.home && (chat.homeOf ?? 'owner') === 'owner')
  return {
    chatId: botChatIdOf(chat),
    title: ownerHome ? 'Home Chat' : chat.title || null,
    lastSaid: chat.lastSaid ? String(chat.lastSaid) : null,
    lastAsked: chat.lastAsked ? String(chat.lastAsked) : null,
    followed: false
  }
}

async function resolveBotHomeChat(
  botAddress,
  environment,
  { force = false, urgent = false, followActivity = false } = {}
) {
  const cacheKey = `${environment || 'local'}:${String(botAddress).toLowerCase()}`
  const cached = botHomeChats.get(cacheKey)
  if (cached && !force && !followActivity) {
    const ttl = cached.chatId ? BOT_HOME_CHAT_TTL_MS : BOT_HOME_CHAT_RETRY_MS
    if (Date.now() - cached.at < ttl) return cached
  }
  const result = await runOrca(['bot', 'chats', '--bot', String(botAddress), '--json'], {
    environment,
    timeoutMs: environment ? 12000 : 8000,
    lane: screenCliLane,
    urgent
  })
  let value
  if (!result.ok) {
    // Keep a known chat through one failed lookup; the read itself will tell if it is gone.
    value = {
      chatId: cached?.chatId || null,
      title: cached?.title || null,
      lastSaid: cached?.lastSaid || null,
      lastAsked: cached?.lastAsked || null,
      followed: false,
      error: result.error || 'bot chats failed',
      missing: Boolean(result.missing),
      at: Date.now()
    }
  } else {
    const open = extractArray(result.payload, ['chats']).filter((chat) => chat?.id && !chat.closed)
    const ownerHome = open.find((chat) => chat.home && (chat.homeOf ?? 'owner') === 'owner')
    const newest = [...open].sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))[0]
    const home = ownerHome || open.find((chat) => chat.home) || newest || null
    // Home stays the send target. While a turn is in progress, a newer chat is where the
    // bot actually went (a task chat), and Home's transcript sits on "working…".
    const live =
      followActivity &&
      newest &&
      home &&
      newest !== home &&
      (newest.lastActivityAt || 0) > (home.lastActivityAt || 0)
        ? newest
        : home
    const described = describeBotChat(live)
    value = {
      ...described,
      followed: Boolean(live && home && live !== home),
      error: live ? null : 'no open chat yet',
      missing: false,
      at: Date.now()
    }
    // Cache Home, not the task chat, so a later send still lands where Orca mails the bot.
    if (home) {
      const homeDescribed = describeBotChat(home)
      botHomeChats.set(cacheKey, {
        ...homeDescribed,
        error: null,
        missing: false,
        at: Date.now()
      })
    }
    if (value.chatId) return value
  }
  if (!value.chatId) {
    const listed = await lookupBotHomeFromAgentList(botAddress, environment, { urgent })
    if (listed?.chatId) {
      value = { ...value, chatId: listed.chatId, title: listed.title || value.title, error: null }
    }
  }
  botHomeChats.set(cacheKey, value)
  return value
}

async function lookupBotHomeFromAgentList(botAddress, environment, { urgent = false } = {}) {
  const result = await runOrca(['agent', 'list', '--json'], {
    environment: environment || undefined,
    timeoutMs: environment ? 20000 : 10000,
    lane: screenCliLane,
    urgent
  })
  if (!result.ok) return null
  const name = String(botAddress).toLowerCase()
  const chats = extractArray(result.payload, ['agents']).filter(
    (a) => a?.orcaSessionId && a.kind === 'chat'
  )
  const named = chats.filter(
    (a) =>
      String(a.title || '').toLowerCase().includes(name) ||
      String(a.agent || '').toLowerCase() === name ||
      String(a.workspace || '').toLowerCase().includes(name)
  )
  const pool = named.length ? named : chats
  const home =
    pool.find((a) => /home\s*chat/i.test(String(a.title || ''))) ||
    [...pool].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] ||
    null
  if (!home?.orcaSessionId) return null
  return {
    chatId: String(home.orcaSessionId).replace(/^chat:/, '').replace(SESSION_ADDRESS_PREFIX, ''),
    title: home.title || 'Home Chat'
  }
}

async function refreshChatScreen(orca, key, entry, target, opts) {
  const now = Date.now()
  if (!opts.force && entry.text != null && entry.source !== 'loading' && now < entry.nextAt) return
  const who = target.botAddress
    ? `bot ${target.botAddress}`
    : target.sessionId || target.chatId
      ? 'this agent session'
      : 'this chat'
  if (now < cliDownUntil && !opts.force) {
    if (entry.text == null || entry.source === 'loading') {
      setScreen(orca, key, entry, `// cannot read ${who}: the orca CLI was not found`, 'empty')
    }
    return
  }
  const environment = environmentForChat(target)
  const working = entry.state === 'working'
  const urgent = isUrgentRead(entry, opts) || working || Boolean(opts.priority)
  // Immediate text so the pane is never stuck on the panel's empty placeholder while the CLI runs.
  if (entry.text == null || entry.source === 'loading') {
    const where = environment
      ? ` on ${hostLabels.get(`runtime:${environment}`) || environment}`
      : ''
    const tip = target.botAddress
      ? `… looking up ${target.botAddress}'s Home Chat${where}`
      : `… reading conversation${where}`
    if (entry.text !== tip) setScreen(orca, key, entry, tip, 'loading')
  }
  const fail = (error, missing) => {
    if (missing) cliDownUntil = Date.now() + CLI_DOWN_BACKOFF_MS
    entry.fails += 1
    // A turn that was still running must not sit on the last "working…" frame for a minute.
    entry.nextAt =
      Date.now() +
      (working ? 1500 : Math.min(60000, 5000 * 2 ** Math.min(entry.fails - 1, 4)))
    // Replace empty/loading tips; keep a real transcript that already made it onto the pane.
    if (entry.text == null || entry.source === 'empty' || entry.source === 'loading') {
      const where = environment ? ` on ${hostLabels.get(`runtime:${environment}`) || environment}` : ''
      setScreen(orca, key, entry, `// cannot read ${who}${where} yet\n// ${error}`, 'empty')
    }
  }

  let chatId = target.chatId || target.sessionId || null
  let chatTitle = null
  let chatMeta = null
  if (!chatId && target.terminalId) {
    const resolved = resolveScreenTarget(target)
    if (resolved?.sessionId) chatId = resolved.sessionId
  }
  // A bot with no chat id always resolves Home. Once that transcript is stuck on
  // "working…", look again and follow a newer task chat the bot opened.
  if (target.botAddress && (!chatId || working)) {
    chatMeta = await resolveBotHomeChat(target.botAddress, environment, {
      force: Boolean(opts.force) || entry.fails > 0 || working,
      urgent,
      followActivity: working
    })
    if (chatMeta.chatId) {
      chatId = chatMeta.chatId
      chatTitle = chatMeta.title
    } else if (!chatId) {
      fail(chatMeta.error || 'no open chat', chatMeta.missing)
      return
    }
  }
  if (!chatId) {
    fail('no session id yet — wait for agent list, or open the chat in Orca', false)
    return
  }

  const result = await runOrca(
    [
      'agent',
      'read',
      `--id=${SESSION_ADDRESS_PREFIX}${chatId}`,
      '--limit',
      String(CHAT_READ_LIMIT),
      '--json'
    ],
    { environment, timeoutMs: environment ? 20000 : 10000, lane: screenCliLane, urgent }
  )
  if (!result.ok) {
    // Pi never has a transcript. A finished remote Claude often has none either.
    // The live terminal is what Orca can still show.
    if (!opts.fromTerminal && target.terminalId && isNoTranscriptError(result.error)) {
      transcriptMiss.add(String(chatId))
      await paintTerminalInstead(orca, key, entry, target, opts)
      return
    }
    fail(result.error || 'agent read failed', result.missing)
    return
  }
  const read = unwrapCliPayload(result.payload) || {}
  const state = typeof read.state === 'string' ? read.state : null
  let text = formatChatTranscript(read, chatTitle, chatMeta?.followed ? chatTitle : null)
  text = appendUnseenReply(text, chatMeta)
  const followLive =
    target.terminalId &&
    !opts.fromTerminal &&
    (state === 'working' || entry.pending || (entry.followLiveUntil || 0) > Date.now())
  // agent read keeps the last committed turn. Keystrokes and tool output show up
  // on the PTY first. Fold that frame in, replacing the previous tail.
  if (followLive) {
    const live = await readScreenFromCli(target.terminalId, environment, entry, true)
    const frame = live.ok ? live.text.trim() : ''
    if (frame) text = mergeLiveTerminal(text, frame)
  }
  const changed = setScreen(orca, key, entry, text, 'chat', state)
  entry.pending = false
  entry.fails = 0
  entry.unchanged = changed ? 0 : entry.unchanged + 1
  if (changed) entry.changedAt = Date.now()
  const idleStep = Math.min(entry.unchanged, CHAT_IDLE_STEPS_MS.length - 1)
  entry.nextAt =
    Date.now() + (state === 'working' || opts.priority ? 1000 : CHAT_IDLE_STEPS_MS[idleStep])
}

function appendUnseenReply(text, chat) {
  const said = String(chat?.lastSaid || '').trim()
  if (!said) return text
  const probe = said.slice(0, 80)
  if (!probe || text.includes(probe)) return text
  return `${text}\n\n${said}`
}

/** When `agent read` has no transcript, show the terminal that session is attached to. */
async function paintTerminalInstead(orca, key, entry, target, opts) {
  const terminalId = target.terminalId
  const environment =
    environmentForTerminal(terminalId, target.hostId) || environmentForChat(target)
  const where = environment ? ` on ${hostLabels.get(`runtime:${environment}`) || environment}` : ''
  if (entry.text == null || entry.source === 'loading' || entry.source === 'empty') {
    setScreen(orca, key, entry, `… reading terminal${where}`, 'loading')
  }
  entry.aliases = screenAliasesFor({ ...target, terminalId }, key)
  if (!environment && orca.host.has('terminal.read')) {
    try {
      const probe = coerceScreenText(
        await orca.host.call('terminal.read', { terminalId, maxLines: SCREEN_PROBE_LINES })
      )
      if (probe && probe.trim()) {
        const changed = setScreen(orca, key, entry, probe, 'host-stream')
        entry.fails = 0
        entry.nextAt = Date.now() + (opts.priority ? 1500 : 4000)
        if (changed) entry.changedAt = Date.now()
        return
      }
    } catch {
      /* CLI below still reaches a terminal the host API does not. */
    }
  }
  const frame = await readScreenFromCli(terminalId, environment, entry, true)
  if (frame.ok && frame.text.trim()) {
    const changed = setScreen(orca, key, entry, frame.text, frame.source || 'screen')
    entry.fails = 0
    entry.unchanged = changed ? 0 : entry.unchanged + 1
    if (changed) entry.changedAt = Date.now()
    const step = opts.priority ? 0 : Math.min(entry.unchanged, REMOTE_SCREEN_STEPS_MS.length - 1)
    entry.nextAt = Date.now() + REMOTE_SCREEN_STEPS_MS[step]
    return
  }
  const who = 'this agent session'
  const detail = frame.error || 'terminal has no output'
  setScreen(
    orca,
    key,
    entry,
    `// cannot read ${who}${where} yet\n// no transcript, and the terminal did not answer\n// ${detail}`,
    'empty'
  )
  entry.fails += 1
  entry.nextAt = Date.now() + Math.min(60000, 5000 * 2 ** Math.min(entry.fails, 4))
}

/** A chat as plain text, newest at the bottom, the way a terminal pane reads. */
function formatChatTranscript(read, chatTitle, followedTitle) {
  const entries = Array.isArray(read?.entries) ? read.entries : []
  /** @type {string[]} */
  const blocks = []
  if (followedTitle) blocks.push(`— ${followedTitle} · newer than Home Chat`)
  if (read?.limited) blocks.push('… earlier messages are not shown')
  const tool = (t) => `  ⚙ ${t?.name || 'tool'}${t?.state ? ` · ${t.state}` : ''}`
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const cut = entry.shortened ? ' […]' : ''
    if (entry.kind === 'message') {
      const lines = []
      const body = String(entry.text || '').trim()
      if (body) {
        lines.push(
          entry.role === 'user'
            ? `❯ ${body}${cut}`
            : entry.role === 'assistant'
              ? `${body}${cut}`
              : `${entry.role}: ${body}${cut}`
        )
      }
      for (const t of Array.isArray(entry.tools) ? entry.tools : []) lines.push(tool(t))
      if (lines.length) blocks.push(lines.join('\n'))
    } else if (entry.kind === 'tool') {
      blocks.push(tool(entry))
    } else if (entry.kind === 'error') {
      blocks.push(`✗ ${entry.text || 'error'}${cut}`)
    } else if (entry.kind === 'approval' || entry.kind === 'question') {
      blocks.push(
        `? ${entry.text || entry.kind}${cut}${entry.pending ? '\n  ← waiting for your answer in Orca' : ''}`
      )
    }
  }
  if (!entries.length) blocks.push(`${chatTitle || 'Chat'} — no messages yet. Type below to start.`)
  if (read?.state === 'working') blocks.push('● working…')
  return blocks.join('\n\n')
}

async function refreshGroupScreen(orca, key, entry, target, opts) {
  const now = Date.now()
  if (!opts.force && entry.text != null && entry.source !== 'loading' && now < entry.nextAt) return
  const environment = environmentForChat(target)
  const row = fleetRowForTarget(target)
  const name = row?.label || target.groupId
  if (entry.text == null || entry.source === 'loading') {
    const where = environment ? ` on ${hostLabels.get(`runtime:${environment}`) || environment}` : ''
    setScreen(orca, key, entry, `… reading ${name}${where}`, 'loading')
  }
  if (!environment) {
    const dbPath = findOrchestrationDb()
    if (!dbPath) {
      setScreen(
        orca,
        key,
        entry,
        `// Orca’s group database is not on this computer\n// ${name}`,
        'empty'
      )
      entry.nextAt = Date.now() + 15000
      return
    }
    try {
      const data = await readGroupDatabase(dbPath, target.groupId)
      const formatted = formatGroupTranscript(data.messages, { name })
      const changed = setScreen(orca, key, entry, formatted.text, 'group', formatted.state)
      entry.fails = 0
      if (changed) entry.changedAt = Date.now()
      entry.nextAt = Date.now() + (formatted.state === 'working' || opts.priority ? 1000 : 4000)
    } catch (error) {
      entry.fails += 1
      if (entry.text == null || entry.source === 'loading' || entry.source === 'empty') {
        setScreen(orca, key, entry, `// cannot read this group\n// ${error?.message || error}`, 'empty')
      }
      entry.nextAt = Date.now() + 8000
    }
    return
  }

  const blockedUntil = groupListState.readBlockedUntil.get(environment) || 0
  if (now < blockedUntil) {
    paintRemoteGroupPlaceholder(orca, key, entry, target, environment, row)
    return
  }
  const result = await runOrca(['bot', 'group', 'read', '--group', target.groupId, '--json'], {
    environment,
    timeoutMs: 15000,
    lane: screenCliLane,
    urgent: Boolean(opts.force || opts.priority)
  })
  const messages = result.ok ? extractArray(result.payload, ['messages']) : []
  if (result.ok && messages.length) {
    const formatted = formatGroupTranscript(messages, { name })
    const changed = setScreen(orca, key, entry, formatted.text, 'group', formatted.state)
    entry.fails = 0
    if (changed) entry.changedAt = Date.now()
    entry.nextAt = Date.now() + (formatted.state === 'working' || opts.priority ? 1000 : 4000)
    return
  }
  if (!result.ok && (isCliUnsupported(result.error) || groupAccessDenied(result.error) || result.missing)) {
    groupListState.readBlockedUntil.set(environment, Date.now() + GROUP_LIST_UNSUPPORTED_MS)
  }
  paintRemoteGroupPlaceholder(orca, key, entry, target, environment, row)
}

function paintRemoteGroupPlaceholder(orca, key, entry, target, environment, row) {
  const where = hostLabels.get(`runtime:${environment}`) || environment
  const lines = [
    row?.label || 'Bot group',
    row?.taskTitle ? `Members: ${row.taskTitle}` : null,
    row?.title ? `Latest: ${row.title}` : null,
    `// The room transcript lives on ${where}.`,
    '// Orca only lets its own window read and post in a bot group.',
    '// ↗ opens the group when that server shares a workspace.'
  ].filter(Boolean)
  setScreen(orca, key, entry, lines.join('\n'), 'group', null)
  entry.nextAt = Date.now() + 20000
}

async function groupRevisionFor(target) {
  const known = Number(target.groupRevision) || Number(fleetRowForTarget(target)?.groupRevision) || 0
  if (known > 0) return known
  if (environmentForChat(target)) return 0
  const dbPath = findOrchestrationDb()
  if (!dbPath) return 0
  try {
    const data = await readGroupDatabase(dbPath, null)
    const group = (data.groups || []).find((item) => item.id === target.groupId)
    return Number(group?.revision) > 0 ? Number(group.revision) : 0
  } catch {
    return 0
  }
}

async function sendToGroup(orca, target, text) {
  const environment = environmentForChat(target)
  const groupId = target.groupId
  if (!groupId) {
    throw Object.assign(new Error('groupId required'), { code: 'invalid_params' })
  }
  const revision = await groupRevisionFor(target)
  const messageId = randomUUID()
  /** @type {string | null} */
  let hostError = null
  if (!environment && revision && orca.host.has('bots.groups.send')) {
    try {
      await orca.host.call('bots.groups.send', {
        groupId,
        revision,
        messageId,
        text
      })
      return { via: 'host' }
    } catch (error) {
      hostError = error?.message || String(error)
      if (!isHostMethodMissing(error) && !groupAccessDenied(error)) {
        throw Object.assign(new Error(`Could not post to the group (${hostError})`), {
          code: 'action_failed'
        })
      }
    }
  }
  const args = ['bot', 'group', 'send', '--group', groupId, `--text=${text}`, '--json']
  if (revision) args.push('--revision', String(revision))
  args.push('--message', messageId)
  const sent = await runOrca(args, { environment, timeoutMs: 20000 })
  if (sent.ok) return { via: 'cli' }
  const detail = [hostError, sent.error].filter(Boolean).join(' · ')
  const denied = groupAccessDenied(detail) || isCliUnsupported(sent.error) || isCliUnsupported(hostError)
  const where = environment ? ` on ${hostLabels.get(`runtime:${environment}`) || environment}` : ''
  throw Object.assign(
    new Error(
      denied
        ? `Orca only accepts group posts from its own window${where}. Use ↗ to open the group, then post there.`
        : `Could not post to the group (${detail || 'failed'})`
    ),
    { code: 'action_failed' }
  )
}

/** Type into a chat as its owner would; a bot with no reachable chat gets mail instead. */
async function sendToChat(orca, target, text) {
  const environment = environmentForChat(target)
  let chatId = target.chatId || target.sessionId || null
  let agentError = null
  if (!chatId && target.terminalId) {
    const resolved = resolveScreenTarget(target)
    if (resolved?.sessionId) chatId = resolved.sessionId
  }
  if (!chatId && target.botAddress) {
    chatId = (await resolveBotHomeChat(target.botAddress, environment, { urgent: true })).chatId
  }
  if (chatId) {
    // `--text=` form: a message starting with `--` must not parse as a flag.
    const sent = await runOrca(
      ['agent', 'send', `--id=${SESSION_ADDRESS_PREFIX}${chatId}`, `--text=${text}`, '--json'],
      { environment, timeoutMs: 25000 }
    )
    if (sent.ok) return { accepted: true, via: 'chat' }
    agentError = sent.error || 'agent send failed'
    if (!target.botAddress) {
      throw Object.assign(new Error(`Could not send to the chat (${agentError})`), {
        code: 'action_failed'
      })
    }
  }
  const args = [
    'orchestration',
    'send',
    '--to',
    `bot:${target.botAddress}`,
    '--type',
    'question',
    '--subject',
    'AgentDeck',
    `--body=${text}`,
    '--json'
  ]
  if (target.botOn) args.push('--on', target.botOn)
  const mailed = await runOrca(args, { timeoutMs: 25000 })
  if (!mailed.ok) {
    const detail = [agentError ? `chat: ${agentError}` : null, `mail: ${mailed.error || 'failed'}`]
      .filter(Boolean)
      .join(' · ')
    throw Object.assign(new Error(`Could not reach bot ${target.botAddress} (${detail})`), {
      code: 'action_failed'
    })
  }
  return { accepted: true, via: 'mail' }
}
