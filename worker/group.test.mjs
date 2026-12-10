import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import {
  agentSurface,
  cleanAgentId,
  describeLaunch,
  normalizeInstalledAgents,
  terminalSurface,
  worktreeSelector
} from './create-surface.mjs'
import { formatGroupTranscript, groupCatalogRow, isCliUnsupported, readGroupDatabase } from './groups.mjs'
import { normalizePane, reconcileBinding } from './main.mjs'
import { interpretAgentShow, mergeLiveTerminal, pairedEnvironment } from './surface-state.mjs'

test('worktree selector prefixes ids that contain ::', () => {
  assert.equal(worktreeSelector('repo::/tmp/app'), 'id:repo::/tmp/app')
  assert.equal(worktreeSelector('id:repo::/tmp/app'), 'id:repo::/tmp/app')
  assert.equal(worktreeSelector('plain'), 'plain')
  assert.equal(cleanAgentId('claude'), 'claude')
  assert.equal(cleanAgentId('no spaces'), null)
})

test('installed harnesses and launch results', () => {
  const agents = normalizeInstalledAgents({
    result: { agents: [{ id: 'claude', name: 'Claude', default: true }, { id: 'codex' }] }
  })
  assert.equal(agents[0].default, true)
  assert.equal(agents[1].name, 'codex')
  assert.deepEqual(describeLaunch({ result: { outcome: { kind: 'chat', chatId: 'chat-1' } } }), {
    terminalId: null,
    chatId: 'chat-1',
    outcomeKind: 'chat',
    detail: null
  })
  assert.equal(
    describeLaunch({ result: { terminal: { handle: 'term_new' } } }).terminalId,
    'term_new'
  )
  const workspace = {
    id: 'repo::/tmp/app',
    name: 'app',
    hostId: 'local',
    hostKind: 'local',
    hostLabel: 'Local'
  }
  const chat = agentSurface(workspace, 'claude', 'look at the tests', {
    chatId: 'chat-1',
    terminalId: null,
    outcomeKind: 'chat'
  })
  assert.equal(chat.kind, 'agent')
  assert.equal(chat.chatId, 'chat-1')
  assert.equal(chat.terminalId, null)
  const term = terminalSurface(workspace, 'term-9', 'Shell')
  assert.equal(term.terminalId, 'term-9')
  assert.ok(term.freshUntil > Date.now())
})

test('group transcript shows the owner, a reply, and a turn still running', () => {
  const formatted = formatGroupTranscript(
    [
      {
        author: { kind: 'owner' },
        text: 'please review',
        turns: [{ botName: 'ada', reply: 'on it' }, { botName: 'bea' }],
        remoteAsks: [{ name: 'cy', computer: 'laptop', reply: { kind: 'answer', text: 'ship it' } }]
      },
      { author: { kind: 'owner' }, text: 'in a thread', threadId: 't1', turns: [] }
    ],
    { name: 'Reviewers' }
  )
  assert.match(formatted.text, /❯ please review/)
  assert.match(formatted.text, /ada: on it/)
  assert.match(formatted.text, /● bea working…/)
  assert.match(formatted.text, /cy on laptop: ship it/)
  assert.match(formatted.text, /thread message/)
  assert.equal(formatted.state, 'working')
  assert.doesNotMatch(formatted.text, /in a thread/)
})

test('catalog row keeps a paired server on the route that listed it', () => {
  const row = groupCatalogRow(
    { key: 'runtime:env-1', label: 'Office', hostId: 'runtime:env-1', environment: 'env-1' },
    {
      id: 'grp_1',
      name: 'Reviewers',
      hostId: 'local',
      revision: 4,
      members: [{ botId: 'ada', name: 'ada' }],
      remoteMembers: [{ name: 'bea', computer: 'laptop' }],
      latest: { text: 'looks good' }
    }
  )
  assert.equal(row.kind, 'group')
  assert.equal(row.botOn, 'env-1')
  assert.equal(row.hostKind, 'runtime')
  assert.equal(row.groupRevision, 4)
  assert.match(row.taskTitle, /ada/)
  assert.match(row.taskTitle, /bea @ laptop/)
  assert.equal(isCliUnsupported('unknown command "group"'), true)
})

test('read-only group database round trip', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentdeck-groups-'))
  const dbPath = join(dir, 'orchestration.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    create table bot_groups (id text primary key, record text not null);
    create table bot_group_messages (
      sequence integer primary key autoincrement,
      id text not null unique,
      group_id text not null,
      record text not null
    );
    create table bot_group_sidebar (group_id text primary key, sidebar_order integer, latest text);
  `)
  const group = {
    id: 'grp_1',
    name: 'Reviewers',
    revision: 3,
    folderWorkspaceId: 'repo::/tmp/bots/reviewers',
    members: [{ botId: 'ada' }]
  }
  db.prepare('insert into bot_groups (id, record) values (?, ?)').run(group.id, JSON.stringify(group))
  db.prepare('insert into bot_group_sidebar (group_id, sidebar_order, latest) values (?, ?, ?)').run(
    group.id,
    0,
    JSON.stringify({ authorName: 'ada', text: 'looks good', at: 1 })
  )
  db.prepare('insert into bot_group_messages (id, group_id, record) values (?, ?, ?)').run(
    'm1',
    group.id,
    JSON.stringify({
      id: 'm1',
      groupId: group.id,
      author: { kind: 'owner' },
      text: 'please review',
      turns: [{ botName: 'ada', reply: 'on it' }]
    })
  )
  db.close()

  const listed = await readGroupDatabase(dbPath, null)
  assert.equal(listed.groups.length, 1)
  assert.equal(listed.groups[0].name, 'Reviewers')
  assert.equal(listed.latest.grp_1.text, 'looks good')
  const room = await readGroupDatabase(dbPath, 'grp_1')
  assert.equal(room.messages.length, 1)
  assert.equal(room.messages[0].text, 'please review')
  const row = groupCatalogRow({ key: 'local', label: 'Local' }, { ...listed.groups[0], latest: listed.latest.grp_1 }, new Map([['ada', 'ada']]))
  assert.equal(row.workspaceId, 'repo::/tmp/bots/reviewers')
  assert.equal(row.groupRevision, 3)
  rmSync(dir, { recursive: true, force: true })
})

test('reconcile keeps a fresh terminal and a group that is still in the roster', () => {
  const fresh = {
    terminalId: 'term-new',
    workspaceId: 'repo::/tmp/app',
    kind: 'terminal',
    label: 'Shell',
    freshUntil: Date.now() + 10000
  }
  const kept = reconcileBinding(fresh, [], new Map(), {})
  assert.equal(kept.stale, null)
  assert.equal(kept.terminalId, 'term-new')

  const group = {
    groupId: 'grp_1',
    botOn: null,
    workspaceId: 'repo::/tmp/bots/reviewers',
    kind: 'group',
    label: 'Reviewers',
    hostId: 'local'
  }
  const catalog = [
    {
      id: 'repo::/tmp/bots/reviewers::term-x',
      terminalId: 'term-x',
      workspaceId: 'repo::/tmp/bots/reviewers',
      kind: 'terminal',
      label: 'shell'
    },
    {
      id: 'group:local:grp_1',
      kind: 'group',
      groupId: 'grp_1',
      groupRevision: 5,
      botOn: null,
      hostId: 'local',
      label: 'Reviewers',
      workspaceId: 'repo::/tmp/bots/reviewers',
      taskTitle: 'ada'
    }
  ]
  const byTerminal = new Map(catalog.filter((row) => row.terminalId).map((row) => [row.terminalId, row]))
  const matched = reconcileBinding(group, catalog, byTerminal, {})
  assert.equal(matched.stale.status, 'ok')
  assert.equal(matched.groupRevision, 5)
  assert.equal(matched.kind, 'group')

  const missing = reconcileBinding(group, catalog.slice(0, 1), byTerminal, {})
  assert.equal(missing.stale.status, 'missing-workspace')
  assert.match(missing.stale.reason, /Reviewers/)

  const normalized = normalizePane({
    id: 'pane-1',
    binding: { kind: 'group', groupId: 'grp_1', label: 'Reviewers', groupRevision: 2 }
  })
  assert.equal(normalized.binding.kind, 'group')
  assert.equal(normalized.binding.groupId, 'grp_1')
  assert.equal(normalized.binding.groupRevision, 2)
})

test('paired servers are not every host id, and asleep sessions are not open windows', () => {
  const routes = [{ key: 'runtime:agentbox', environment: 'agentbox', name: 'agentbox', label: 'agentbox' }]
  assert.equal(pairedEnvironment(['local'], routes), null)
  assert.equal(pairedEnvironment(['ssh:box'], routes), null)
  assert.equal(pairedEnvironment(['runtime:agentbox'], routes), 'agentbox')
  assert.equal(pairedEnvironment(['some-machine-id'], routes), null)
  assert.equal(pairedEnvironment(['agentbox'], []), 'agentbox')

  assert.deepEqual(interpretAgentShow({ places: [] }), {
    open: false,
    asleep: true,
    terminalId: null,
    workspaceId: null
  })
  assert.equal(
    interpretAgentShow({ places: [{ sleeping: true, worktreeId: 'wt' }] }).asleep,
    true
  )
  assert.equal(
    interpretAgentShow({ places: [{ terminalId: 'term_live', worktreeId: 'wt' }] }).open,
    true
  )

  const once = mergeLiveTerminal('❯ hello\n\nanswer', 'the prompt\nnew line from the shell')
  assert.match(once, /── live terminal ──/)
  assert.match(once, /new line from the shell/)
  const again = mergeLiveTerminal(once, 'the prompt\nstill typing')
  assert.equal(again.split('── live terminal ──').length, 2)
  assert.match(again, /still typing/)
  assert.doesNotMatch(again, /new line from the shell/)
})
