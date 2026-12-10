/**
 * Turn an Orca terminal create / agent launch into a pane binding.
 * Worktree ids look like `repoId::path`; the CLI selector for those is `id:…`.
 */

export function worktreeSelector(workspaceId) {
  const id = String(workspaceId || '').trim()
  if (!id) return id
  if (/^(id|path|name|active):/.test(id)) return id
  if (id.includes('::')) return `id:${id}`
  return id
}

export function cleanAgentId(value) {
  const id = String(value || '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) return null
  return id
}

export function cleanTitle(value) {
  const title = String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return title || null
}

export function cleanPrompt(value) {
  const prompt = String(value || '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, 8000)
  return prompt || null
}

export function normalizeInstalledAgents(payload) {
  const root = unwrap(payload)
  const rows = firstArray(root, ['agents', 'installed', 'harnesses'])
  /** @type {{ id: string, name: string, default: boolean }[]} */
  const agents = []
  const seen = new Set()
  for (const row of rows) {
    if (typeof row === 'string') {
      const id = cleanAgentId(row)
      if (!id || seen.has(id)) continue
      seen.add(id)
      agents.push({ id, name: id, default: false })
      continue
    }
    if (!row || typeof row !== 'object') continue
    const id = cleanAgentId(row.id || row.agent || row.name)
    if (!id || seen.has(id)) continue
    seen.add(id)
    agents.push({
      id,
      name: String(row.name || row.title || id),
      default: Boolean(row.default)
    })
  }
  return agents
}

function unwrap(payload) {
  let current = payload
  for (let depth = 0; current && typeof current === 'object' && depth < 4; depth += 1) {
    if (current.result && typeof current.result === 'object') {
      current = current.result
      continue
    }
    if (current.data && typeof current.data === 'object' && depth === 0) {
      current = current.data
      continue
    }
    break
  }
  return current && typeof current === 'object' ? current : {}
}

function firstArray(root, keys) {
  if (Array.isArray(root)) return root
  for (const key of keys) {
    if (Array.isArray(root?.[key])) return root[key]
  }
  return []
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

/** Pull terminal / chat ids out of whatever shape `orca agent launch --json` printed. */
export function describeLaunch(payload) {
  const root = unwrap(payload)
  const outcome = root.outcome && typeof root.outcome === 'object' ? root.outcome : null
  const terminal = root.terminal && typeof root.terminal === 'object' ? root.terminal : null
  const receipt = root.receipt && typeof root.receipt === 'object' ? root.receipt : null
  return {
    terminalId: firstString(
      outcome?.terminalId,
      root.terminalId,
      terminal?.handle,
      terminal?.id,
      terminal?.terminalId
    ),
    chatId: firstString(
      outcome?.chatId,
      outcome?.sessionId,
      outcome?.orcaSessionId,
      root.chatId,
      root.sessionId,
      root.orcaSessionId
    ),
    outcomeKind: outcome?.kind === 'chat' || outcome?.kind === 'terminal' ? outcome.kind : null,
    detail: firstString(receipt?.detail, root.detail, outcome?.detail)
  }
}

function firstLine(text) {
  const line = String(text || '')
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean)
  return line ? line.slice(0, 80) : null
}

function baseSurface(workspace, label) {
  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name || null,
    projectName: workspace.projectName || null,
    branch: workspace.branch || null,
    hostId: workspace.hostId || 'local',
    hostKind: workspace.hostKind || 'local',
    hostLabel: workspace.hostLabel || 'Local',
    label,
    freshUntil: Date.now() + 20000,
    source: 'create'
  }
}

export function terminalSurface(workspace, terminalId, title) {
  const label = title || 'Terminal'
  return {
    ...baseSurface(workspace, label),
    id: `${workspace.id}::${terminalId}`,
    terminalId: String(terminalId),
    chatId: null,
    kind: 'terminal',
    agent: null,
    sessionId: null
  }
}

export function agentSurface(workspace, agent, prompt, launch) {
  const label = firstLine(prompt) || agent || 'Agent'
  const asChat = launch.outcomeKind === 'chat' || (!launch.terminalId && Boolean(launch.chatId))
  const shared = {
    ...baseSurface(workspace, label),
    kind: 'agent',
    agent: agent || null,
    taskTitle: firstLine(prompt)
  }
  if (asChat) {
    const chatId = launch.chatId
    return {
      ...shared,
      id: `chat:${chatId}`,
      terminalId: null,
      chatId,
      sessionId: chatId
    }
  }
  return {
    ...shared,
    id: `${workspace.id}::${launch.terminalId}`,
    terminalId: String(launch.terminalId),
    chatId: launch.chatId || null,
    sessionId: launch.chatId || null
  }
}
