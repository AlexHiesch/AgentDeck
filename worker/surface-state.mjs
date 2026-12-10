/**
 * Pure answers for two questions the pane chrome has to get right:
 * which host id is actually a paired Orca server, and whether a session
 * is open in a window or only a transcript we can read.
 */

/** Map host ids and bot server names onto `orca --environment`. Unknown workspace host ids are not servers. */
export function pairedEnvironment(hints, routes = []) {
  const list = Array.isArray(routes) ? routes : []
  const knownRemote = list.some((route) => route?.environment)
  for (const hint of hints || []) {
    if (hint == null || hint === '') continue
    let value = String(hint)
    const explicitRuntime = value.startsWith('runtime:')
    if (explicitRuntime) value = value.slice('runtime:'.length)
    if (!value || value === 'local' || value.startsWith('ssh:')) continue
    const hit = list.find(
      (route) =>
        route?.environment === value ||
        route?.name === value ||
        route?.label === value ||
        route?.key === `runtime:${value}`
    )
    if (hit?.environment) return hit.environment
    if (explicitRuntime) return value
    // Before host list returns, a bot `--on` name is still a server.
    // A workspace host id must not be sent as --environment once servers are known.
    if (!knownRemote && !value.includes(':') && !value.includes('/')) return value
  }
  return null
}

function placeTerminalId(place) {
  if (!place || typeof place !== 'object') return null
  const terminal = place.terminal && typeof place.terminal === 'object' ? place.terminal : null
  const id =
    place.terminalId ||
    place.handle ||
    place.terminalHandle ||
    terminal?.handle ||
    terminal?.id ||
    terminal?.terminalId
  return typeof id === 'string' && id.trim() ? id.trim() : null
}

function placeIsSleeping(place) {
  if (!place || typeof place !== 'object') return false
  if (place.sleeping === true || place.asleep === true || place.open === false || place.closed === true) {
    return true
  }
  if (place.wakes != null || place.wakeWorkspaceId || place.wakesWhen) return true
  const blob = [place.availability, place.presence, place.lifecycle, place.kind, place.surface, place.state]
    .filter((part) => typeof part === 'string')
    .join(' ')
    .toLowerCase()
  return /\b(asleep|sleeping|closed|not open)\b/.test(blob)
}

/**
 * Read `orca agent show --json`.
 * `open: null` means the payload did not say. A sleeping place is not an open window.
 */
export function interpretAgentShow(root) {
  if (!root || typeof root !== 'object') {
    return { open: null, asleep: false, terminalId: null, workspaceId: null }
  }
  const places = Array.isArray(root.places) ? root.places : null
  let terminalId = null
  let workspaceId = null
  let sleeping = false
  let live = false
  if (places) {
    for (const place of places) {
      if (!place || typeof place !== 'object') continue
      const ws = place.worktreeId || place.workspaceId
      if (!workspaceId && typeof ws === 'string') workspaceId = ws
      if (placeIsSleeping(place)) {
        sleeping = true
        continue
      }
      live = true
      terminalId = terminalId || placeTerminalId(place)
    }
    if (places.length === 0 || (sleeping && !live)) {
      return { open: false, asleep: true, terminalId: null, workspaceId }
    }
    if (live) return { open: true, asleep: false, terminalId, workspaceId }
  }
  if (root.open === false || root.closed === true || root.sleeping === true || root.asleep === true) {
    return { open: false, asleep: true, terminalId: null, workspaceId }
  }
  return { open: null, asleep: false, terminalId: null, workspaceId }
}

/** Replace the previous live-terminal tail instead of stacking a new copy on every read. */
export function mergeLiveTerminal(transcript, frame) {
  const base = String(transcript || '')
    .replace(/\n*── live terminal ──\n[\s\S]*$/, '')
    .trimEnd()
  const trimmed = String(frame || '').trim()
  if (!trimmed) return base
  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const last = lines[lines.length - 1] || ''
  if (last.length > 12 && base.includes(last)) return base
  return `${base}\n\n── live terminal ──\n${trimmed}`
}
