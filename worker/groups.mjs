/**
 * Bot groups.
 *
 * Orca's fleet command (`orca bot list`) does not include groups. `orca bot group list`
 * is newer than most installs, and `bots.groups.read` / `send` only accept Orca's own
 * window — a plugin worker and the CLI are refused. Listing and the room transcript
 * for a group on this computer therefore come from Orca's database, opened read-only.
 * Paired servers are asked with `orca bot group list --environment` when that command
 * exists. Nothing here writes the database or mails group members.
 */

import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const GROUP_MESSAGE_LIMIT = 40

/** @type {Map<string, object>} */
const readCache = new Map()

export function isCliUnsupported(error) {
  return /unknown command|unrecognized command|not a command|no such command|incompatible_runtime|method_not_found|unknown_method|does not support listing bot groups/i.test(
    String(error || '')
  )
}

/** Orca refused because the caller is not the desktop window that owns the room. */
export function groupAccessDenied(error) {
  return /owner|permission|not_permitted|forbidden|not allowed|paired-device|only the desktop/i.test(
    String(error || '')
  )
}

export function orchestrationDbCandidates() {
  /** @type {string[]} */
  const found = []
  const env = process.env.ORCA_USER_DATA_PATH
  if (env) found.push(join(env, 'orchestration.db'))
  const home = homedir()
  /** @type {string[]} */
  const roots = []
  if (process.platform === 'darwin') {
    roots.push(join(home, 'Library', 'Application Support'))
  } else if (process.platform === 'win32') {
    roots.push(process.env.APPDATA || join(home, 'AppData', 'Roaming'))
  } else {
    roots.push(process.env.XDG_CONFIG_HOME || join(home, '.config'))
  }
  for (const name of ['orca', 'orca-dev']) {
    for (const root of roots) found.push(join(root, name, 'orchestration.db'))
  }
  return found
}

/** The Orca process this plugin runs in, otherwise the newest database on disk. */
export function findOrchestrationDb() {
  const existing = orchestrationDbCandidates().filter((path) => {
    try {
      return existsSync(path) && statSync(path).isFile()
    } catch {
      return false
    }
  })
  if (!existing.length) return null
  // The running Orca names its own userData. Do not fall through to a dev
  // database or another profile when that file is not there yet.
  const env = process.env.ORCA_USER_DATA_PATH
  if (env) {
    const preferred = join(env, 'orchestration.db')
    return existing.includes(preferred) ? preferred : null
  }
  let best = existing[0]
  let bestStamp = dbStamp(best)
  for (const path of existing.slice(1)) {
    const stamp = dbStamp(path)
    if (stamp > bestStamp) {
      best = path
      bestStamp = stamp
    }
  }
  return best
}

function dbStamp(path) {
  try {
    const main = statSync(path).mtimeMs
    let wal = 0
    try {
      wal = statSync(`${path}-wal`).mtimeMs
    } catch {
      wal = 0
    }
    return Math.max(main, wal)
  } catch {
    return 0
  }
}

function parseJson(raw) {
  if (raw == null || raw === '') return null
  if (typeof raw === 'object') return raw
  try {
    return JSON.parse(String(raw))
  } catch {
    return null
  }
}

function missingTable(error) {
  return /no such table/i.test(String(error?.message || error))
}

/**
 * @param {string} dbPath
 * @param {string | null} groupId messages for one group, or null to list groups
 */
export async function readGroupDatabase(dbPath, groupId) {
  const stamp = dbStamp(dbPath)
  const key = `${dbPath}\0${groupId || ''}\0${stamp}`
  const cached = readCache.get(key)
  if (cached) return cached
  let value
  try {
    const mod = await import('node:sqlite')
    value = readGroupDatabaseNode(mod.DatabaseSync, dbPath, groupId)
  } catch {
    value = await readGroupDatabasePython(dbPath, groupId)
  }
  readCache.clear()
  readCache.set(key, value)
  return value
}

function readGroupDatabaseNode(DatabaseSync, dbPath, groupId) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    if (groupId) {
      let rows = []
      try {
        rows = db
          .prepare(
            'select record from bot_group_messages where group_id = ? order by sequence desc limit ?'
          )
          .all(groupId, GROUP_MESSAGE_LIMIT)
      } catch (error) {
        if (missingTable(error)) return { messages: [] }
        throw error
      }
      const messages = rows.map((row) => parseJson(row.record)).filter(Boolean).reverse()
      return { messages }
    }
    let groups = []
    try {
      groups = db
        .prepare('select record from bot_groups')
        .all()
        .map((row) => parseJson(row.record))
        .filter(Boolean)
    } catch (error) {
      if (missingTable(error)) return { groups: [], latest: {} }
      throw error
    }
    /** @type {Record<string, object | null>} */
    const latest = {}
    try {
      for (const row of db.prepare('select group_id, latest from bot_group_sidebar').all()) {
        latest[row.group_id] = parseJson(row.latest)
      }
    } catch (error) {
      if (!missingTable(error)) throw error
    }
    return { groups, latest }
  } finally {
    db.close()
  }
}

function readGroupDatabasePython(dbPath, groupId) {
  const script = `
import json, sqlite3, sys
from pathlib import Path
path, group_id, limit = sys.argv[1], sys.argv[2], int(sys.argv[3])
uri = Path(path).resolve().as_uri() + "?mode=ro"
conn = sqlite3.connect(uri, uri=True)
def loads(raw):
    if not raw:
        return None
    try:
        return json.loads(raw)
    except Exception:
        return None
try:
    if group_id:
        try:
            cur = conn.execute(
                "select record from bot_group_messages where group_id = ? order by sequence desc limit ?",
                (group_id, limit),
            )
            messages = [m for m in (loads(row[0]) for row in cur) if m]
            messages.reverse()
        except sqlite3.OperationalError as error:
            if "no such table" not in str(error):
                raise
            messages = []
        print(json.dumps({"messages": messages}))
    else:
        try:
            groups = [g for g in (loads(row[0]) for row in conn.execute("select record from bot_groups")) if g]
        except sqlite3.OperationalError as error:
            if "no such table" not in str(error):
                raise
            groups = []
        latest = {}
        try:
            for gid, raw in conn.execute("select group_id, latest from bot_group_sidebar"):
                latest[gid] = loads(raw)
        except sqlite3.OperationalError as error:
            if "no such table" not in str(error):
                raise
        print(json.dumps({"groups": groups, "latest": latest}))
finally:
    conn.close()
`
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-c', script, dbPath, groupId || '', String(GROUP_MESSAGE_LIMIT)], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const out = []
    const err = []
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }, 8000)
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => err.push(chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const raw = Buffer.concat(out).toString('utf8').trim()
      if (code !== 0 || !raw) {
        reject(new Error(Buffer.concat(err).toString('utf8').trim() || `group database read failed (${code})`))
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('group database returned unreadable JSON'))
      }
    })
  })
}

/**
 * One fleet row. `route.environment` is the paired server the list was asked on;
 * a group's own hostId is "local" on that server, so the route decides remote vs local.
 * @param {{ key: string, label?: string, hostId?: string, environment?: string | null, name?: string }} route
 * @param {object} group
 * @param {Map<string, string>} [names] bot id → display name
 */
export function groupCatalogRow(route, group, names = new Map()) {
  if (!group || typeof group !== 'object' || !group.id) return null
  const on = route.key === 'local' ? null : route.environment || route.name || null
  const hostId = route.key === 'local' ? 'local' : route.hostId || (on ? `runtime:${on}` : 'local')
  /** @type {string[]} */
  const memberBits = []
  for (const member of Array.isArray(group.members) ? group.members : []) {
    const id = member?.botId || member?.id || null
    const name = member?.name || (id ? names.get(String(id).toLowerCase()) : null) || id
    if (name) memberBits.push(String(name))
  }
  for (const member of Array.isArray(group.remoteMembers) ? group.remoteMembers : []) {
    const name = member?.name || member?.botId
    if (!name) continue
    memberBits.push(member.computer ? `${name} @ ${member.computer}` : String(name))
  }
  const latest = group.latest && typeof group.latest === 'object' ? group.latest : null
  const threadCount =
    Number(group.threadCount ?? (Array.isArray(group.threads) ? group.threads.length : 0)) || 0
  const memberSummary = memberBits.length ? memberBits.join(', ') : null
  const threadSummary = threadCount ? `${threadCount} thread${threadCount === 1 ? '' : 's'}` : null
  return {
    id: `group:${on || 'local'}:${group.id}`,
    workspaceId: group.folderWorkspaceId ? String(group.folderWorkspaceId) : null,
    terminalId: null,
    chatId: null,
    kind: 'group',
    label: String(group.name || group.id),
    title: latest?.text ? String(latest.text).slice(0, 160) : null,
    agent: null,
    agentState: null,
    sessionId: null,
    taskTitle: [memberSummary, threadSummary].filter(Boolean).join(' · ') || null,
    projectName: 'Bot groups',
    projectId: null,
    workspaceName: String(group.name || 'Group'),
    workspaceKind: 'group',
    hostId,
    hostKind: route.key === 'local' ? 'local' : 'runtime',
    hostLabel: route.key === 'local' ? 'Local' : route.label || on || 'Remote',
    branch: null,
    status: null,
    botAddress: null,
    botOn: on,
    groupId: String(group.id),
    groupRevision: Number(group.revision) > 0 ? Number(group.revision) : null,
    routeKey: 'groups',
    source: `groups:${route.key}`
  }
}

function turnLine(turn) {
  const name = turn?.botName || 'bot'
  if (turn?.error) return { text: `✗ ${name}: ${turn.error}`, working: false }
  const reply = typeof turn?.reply === 'string' ? turn.reply.trim() : ''
  const running = turn?.reply === undefined && !turn?.outcome && !turn?.error
  if (running) return { text: `● ${name} working…`, working: true }
  if (reply) return { text: `${name}: ${reply}`, working: false }
  return { text: '', working: false }
}

function formatGroupMessage(message) {
  /** @type {string[]} */
  const lines = []
  const author = message?.author?.kind === 'bot' ? message.author.name || 'bot' : 'you'
  const text = String(message?.text || '').trim()
  if (text) lines.push(author === 'you' ? `❯ ${text}` : `${author}: ${text}`)
  for (const image of Array.isArray(message?.images) ? message.images : []) {
    if (image?.name) lines.push(`[image ${image.name}]`)
  }
  let working = false
  for (const turn of Array.isArray(message?.turns) ? message.turns : []) {
    const line = turnLine(turn)
    if (line.working) working = true
    if (line.text) lines.push(line.text)
  }
  for (const ask of Array.isArray(message?.remoteAsks) ? message.remoteAsks : []) {
    const name = ask?.name || ask?.botId || 'remote bot'
    const where = ask?.computer ? ` on ${ask.computer}` : ''
    if (ask?.reply?.kind === 'answer' && ask.reply.text) {
      lines.push(`${name}${where}: ${String(ask.reply.text).trim()}`)
    } else if (ask?.state === 'failed') {
      lines.push(`✗ ${name}${where}: ${ask.error || 'not sent'}`)
    } else if (!ask?.reply) {
      working = true
      lines.push(`● ${name}${where} working…`)
    }
  }
  if (message?.threadId && lines.length) lines.unshift('— thread')
  return { text: lines.join('\n'), working }
}

/**
 * Main room, newest at the bottom. Thread messages stay out of that room unless
 * the main room is empty.
 * @param {object[] | null | undefined} messages
 * @param {{ name?: string | null, note?: string | null }} [opts]
 */
export function formatGroupTranscript(messages, opts = {}) {
  const all = Array.isArray(messages) ? messages.filter((message) => message && typeof message === 'object') : []
  const main = all.filter((message) => !message.threadId)
  const shown = main.length ? main : all
  const hiddenThreads = main.length ? all.length - main.length : 0
  /** @type {string[]} */
  const blocks = []
  if (opts.note) blocks.push(`// ${opts.note}`)
  if (shown.length >= GROUP_MESSAGE_LIMIT) blocks.push('… earlier messages are not shown')
  if (hiddenThreads > 0) {
    blocks.push(
      `// ${hiddenThreads} thread message${hiddenThreads === 1 ? '' : 's'} not shown — this is the main room`
    )
  }
  let working = false
  if (!shown.length) {
    blocks.push(`${opts.name || 'Group'} — no messages yet. Type below to post.`)
  }
  for (const message of shown) {
    const rendered = formatGroupMessage(message)
    if (rendered.working) working = true
    if (rendered.text) blocks.push(rendered.text)
  }
  if (working) blocks.push('● working…')
  return { text: blocks.filter(Boolean).join('\n\n'), state: working ? 'working' : 'idle' }
}
