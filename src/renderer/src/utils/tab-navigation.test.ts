import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adjacentTabIndex, moveProjectTab, projectTabs } from './tab-navigation'
import { isTabActive, machineDisplayName, remoteProjectTabs, runtimeHasProcess, sessionTabs } from './session-tabs'
import type { RemoteSessionRef } from '../../../shared/ipc-contracts'
import type { SessionTab } from './session-tabs'
import { commandDisplayName, filterCommands } from '../../../shared/pi-command'
import type { PiCommand } from '../../../shared/pi-command'
import type { SessionListItem, SessionRuntimeInfo, Workspace } from '../../../shared/ipc-contracts'

const workspace = (id: string, createdAt: number): Workspace => ({ id, createdAt, name: id, path: `/${id}`, lastActiveAt: 0, color: '' })
const runtime = (runtimeId: string, workspaceId: string, sessionPath: string | null): SessionRuntimeInfo => ({
  runtimeId, workspaceId, sessionPath, sessionId: null, activity: null, active: false, status: 'running', pid: null, error: null,
})

test('navigation wraps in both directions and handles empty or unselected tabs', () => {
  assert.equal(adjacentTabIndex(0, 3, 'next'), 1)
  assert.equal(adjacentTabIndex(2, 3, 'next'), 0)
  assert.equal(adjacentTabIndex(2, 3, 'previous'), 1)
  assert.equal(adjacentTabIndex(0, 3, 'previous'), 2)
  for (const direction of ['previous', 'next'] as const) {
    assert.equal(adjacentTabIndex(-1, 0, direction), null)
    assert.equal(adjacentTabIndex(0, 1, direction), 0)
  }
  assert.equal(adjacentTabIndex(-1, 3, 'next'), 0)
  assert.equal(adjacentTabIndex(-1, 3, 'previous'), 2)
})

test('project order follows creation time, not recent activation, without mutating the store list', () => {
  const workspaces = [workspace('c', 3), workspace('a', 1), workspace('b', 2)]
  workspaces[0].lastActiveAt = 100
  assert.deepEqual(projectTabs(workspaces).map((tab) => tab.id), ['a', 'b', 'c'])
  assert.deepEqual(workspaces.map((tab) => tab.id), ['c', 'a', 'b'])
})

test('custom project order survives recent activation, ignores closed projects and appends new ones', () => {
  const workspaces = [workspace('newer', 5), workspace('a', 1), workspace('b', 2), workspace('new', 4)]
  const order = ['b', 'closed', 'a']
  workspaces[1].lastActiveAt = 100
  assert.deepEqual(projectTabs(workspaces, order).map((tab) => tab.id), ['b', 'a', 'new', 'newer'])
  assert.deepEqual(order, ['b', 'closed', 'a'])
})

test('moving a project inserts before or after the target in either direction without mutation', () => {
  const order = ['a', 'b', 'c', 'd']
  assert.deepEqual(moveProjectTab(order, 'a', 'c', 'before'), ['b', 'a', 'c', 'd'])
  assert.deepEqual(moveProjectTab(order, 'a', 'd', 'after'), ['b', 'c', 'd', 'a'])
  assert.deepEqual(moveProjectTab(order, 'd', 'a', 'before'), ['d', 'a', 'b', 'c'])
  assert.deepEqual(moveProjectTab(order, 'd', 'b', 'after'), ['a', 'b', 'd', 'c'])
  assert.deepEqual(order, ['a', 'b', 'c', 'd'])
  for (const placement of ['before', 'after'] as const) {
    assert.equal(moveProjectTab(order, 'a', 'a', placement), order)
    assert.equal(moveProjectTab(order, 'closed', 'a', placement), order)
    assert.equal(moveProjectTab(order, 'a', 'closed', placement), order)
  }
})

test('session order includes only open tabs in this project, newest first', () => {
  const runtimes = {
    first: runtime('first', 'project', '/first'),
    other: runtime('other', 'other-project', '/other'),
    starting: runtime('starting', 'project', null),
    last: runtime('last', 'project', '/last'),
  }
  const rows: SessionListItem[] = [
    { path: '/first', name: 'First', preview: null, sessionId: 's1', lastModified: 0, messageCount: 0, projectPath: '/p', projectName: 'p' },
    { path: '/last', name: 'Last', preview: null, sessionId: 's2', lastModified: 0, messageCount: 0, projectPath: '/p', projectName: 'p' },
  ]
  const tabs = () => sessionTabs({ runtimes, workspaceId: 'project', sessionList: rows, newSessionFallback: 'New' })
  assert.deepEqual(tabs().map((tab) => tab.id), ['last', 'first'])
  assert.deepEqual(tabs().map((tab) => tab.title), ['Last', 'First'])
  runtimes.first.active = true
  assert.deepEqual(tabs().map((tab) => tab.id), ['last', 'first'])
  assert.deepEqual(
    sessionTabs({ runtimes, workspaceId: undefined, sessionList: rows, newSessionFallback: 'New' }).map((tab) => tab.id),
    [],
  )
})

function remoteRow(
  roomId: string,
  cwd: string,
  projectName: string,
  name: string,
  peer = 'peer',
): SessionListItem {
  return {
    path: `remote://${peer}/${roomId}`, name, preview: null, sessionId: roomId,
    lastModified: 0, messageCount: 1, projectPath: cwd, projectName,
    remote: { peer, roomId, hostname: 'mac' },
  }
}

test('a remote session is not a chat inside a local project', () => {
  // A chat in the strip belongs to the project on screen; a session on the other
  // machine belongs to a folder there, so putting it here said it was local.
  const runtimes = { local: runtime('local', 'project', '/local') }
  const rows: SessionListItem[] = [
    { path: '/local', name: 'Local chat', preview: null, sessionId: 'l1', lastModified: 0, messageCount: 0, projectPath: '/p', projectName: 'p' },
    remoteRow('room', '/Users/alandtse', 'alandtse', 'Mac chat'),
  ]
  const tabs = sessionTabs({ runtimes, workspaceId: 'project', sessionList: rows, newSessionFallback: 'New' })
  assert.deepEqual(tabs.map((tab) => tab.id), ['local'])
})

test('every session on one machine is one project tab', () => {
  // The machine is the tab: two folders on the same Pi are chats of one
  // computer, not two projects sitting beside the local ones.
  const projects = remoteProjectTabs([
    remoteRow('room-a', '/Users/alandtse', 'alandtse', 'alandtse'),
    remoteRow('room-b', '/Users/alandtse', 'alandtse', 'alandtse#2'),
    remoteRow('room-c', '/Users/alandtse/open-shaders', 'open-shaders', 'open-shaders'),
  ])
  assert.equal(projects.length, 1)
  assert.deepEqual(projects[0].rows.map((row) => row.ref.roomId), ['room-a', 'room-b', 'room-c'])
  assert.deepEqual(projects[0].paths, ['/Users/alandtse', '/Users/alandtse/open-shaders'])
})

test('a remote tab is named after the machine, not a folder', () => {
  // Naming it after a folder made one machine look like several, and made two
  // of its sessions look like a project and a folder with the same name.
  const projects = remoteProjectTabs([remoteRow('room', 'C:/work/thing', 'thing', 'thing')])
  assert.equal(projects[0].title, 'mac')
  assert.equal(projects[0].id, 'remoteMachine:peer')
})

test('a Pi that never reported a hostname is named by a labelled key', () => {
  // `pair_ok` is the only frame carrying the hostname, so an existing pairing
  // has none. A bare key prefix reads as a name; labelling it does not.
  const projects = remoteProjectTabs([{
    path: 'remote://peer/room', name: 'chat', preview: null, sessionId: 'room',
    lastModified: 0, messageCount: 1, projectPath: '/Users/x', projectName: 'x',
    remote: { peer: 'abcdefghijkl', roomId: 'room' },
  }])
  assert.equal(projects[0].title, 'Paired Pi abcdefgh')
})

test('a remote chat hovers with its folder and its session name', () => {
  // The label is the session, so the folder has to live in the hover.
  const projects = remoteProjectTabs([remoteRow('room', '/Users/alandtse/open-shaders', 'open-shaders', 'open-shaders')])
  const tabs = sessionTabs({
    runtimes: {},
    workspaceId: undefined,
    sessionList: [],
    remoteRows: projects[0].rows,
    newSessionFallback: 'New',
  })
  assert.equal(tabs[0].title, 'open-shaders')
  assert.equal(tabs[0].tooltip, '/Users/alandtse/open-shaders (open-shaders)')
})

test('the chats of the machine on screen are session tabs beside local chats', () => {
  const runtimes = { local: runtime('local', 'project', '/local') }
  const machine = remoteProjectTabs([
    remoteRow('room-a', '/Users/alandtse', 'alandtse', 'alandtse'),
    remoteRow('room-b', '/Users/alandtse/open-shaders', 'open-shaders', 'open-shaders'),
  ])
  const tabs = sessionTabs({
    runtimes,
    workspaceId: 'project',
    sessionList: [],
    remoteRows: machine[0].rows,
    newSessionFallback: 'New',
  })
  assert.deepEqual(tabs.map((tab) => tab.id), ['remote:peer:room-a', 'remote:peer:room-b', 'local'])
  // A chat is named by its session: the folder is the same for its siblings.
  assert.deepEqual(tabs.slice(0, 2).map((tab) => tab.title), ['alandtse', 'open-shaders'])
})
test('a local chat does not stand beside the chats of a remote machine', () => {
  // The strip is the chats of the project ON SCREEN. While a remote machine is
  // on screen its rows are the whole strip; the local project is not shown, so
  // one of its chats appearing here was an extra tab that opened the wrong view.
  const runtimes = { local: runtime('local', 'project', '/local') }
  const machine = remoteProjectTabs([remoteRow('room-a', '/Users/alandtse', 'alandtse', 'alandtse')])
  const remoteOnly = sessionTabs({
    runtimes,
    workspaceId: undefined,
    sessionList: [],
    remoteRows: machine[0].rows,
    newSessionFallback: 'New',
  })
  assert.deepEqual(remoteOnly.map((tab) => tab.id), ['remote:peer:room-a'])
})

test('a machine is named the same way wherever it is shown', () => {
  // The tab and the sidebar heading drifted: the tab used the machine's hostname
  // while the heading used the Pi's agent name, which names a session and repeats
  // across a machine's sessions. Both now call this, so they cannot disagree.
  const peer = 'hKqfHH3rUAvSuwGI9yam2BkM5DCiiGlIgs53wFR+SiQ='
  assert.equal(
    machineDisplayName({ machineName: 'MacBookPro.lan', peer }),
    'MacBookPro.lan',
    'the reported hostname wins',
  )

  // A name the user typed outranks everything, because it is the only input that
  // is available even when the pairing predates the hostname field.
  assert.equal(
    machineDisplayName({ machineAlias: ' Mac ', machineName: 'MacBookPro.lan', peer }),
    'Mac',
    'a typed alias wins over the reported hostname',
  )
  assert.equal(machineDisplayName({ machineAlias: 'Mac', peer }), 'Mac', 'an alias stands alone')
  // The Pi's agent name is NOT a machine name: it names a session, and using it
  // is what made one machine show up as "open-shaders" in the sidebar.
  assert.equal(
    machineDisplayName({ agentName: 'open-shaders', peer } as never),
    'Paired Pi hKqfHH3r',
    'a session-shaped agent name is never used as the machine name',
  )
  // A name belongs to the MACHINE, so two machines can carry their own.
  const rows = [
    remoteRow('room-a', '/Users/a', 'a', 'a', 'peerA'),
    remoteRow('room-b', '/Users/b', 'b', 'b', 'peerB'),
  ]
  const projects = remoteProjectTabs(rows, { peerA: 'Studio Mac', peerB: 'Laptop' })
  assert.deepEqual(projects.map((p) => p.title).sort(), ['Laptop', 'Studio Mac'])

  // The Pi's agent name must never be used: it names a session, so one machine
  // showed up as "open-shaders" — the label the user reported as wrong.
  // A machine that has no session open still gets its tab: without this a machine
  // disappears from the strip when it closes its last chat, which reads as an
  // unpairing.
  const empties = remoteProjectTabs([], {}, [{ pubkey: 'peerC', machineName: 'Workstation' }])
  assert.deepEqual(empties.map((p) => p.title), ['Workstation'])
  assert.equal(empties[0]?.rows.length, 0)
  assert.equal(empties[0]?.id, 'remoteMachine:peerC')

  assert.equal(
    machineDisplayName({ peer }),
    'Paired Pi hKqfHH3r',
    'a pairing with no hostname falls back to the key, not the session name',
  )

  // Nothing but a key: say so rather than showing a bare token as if it were a name.
  assert.equal(machineDisplayName({}), 'remote')
})

test('a slash token finds the engine commands including skills and extensions', () => {
  // Measured against the real engine, which reports 128 commands: 86 extensions,
  // 31 skills, 11 prompts. The composer offered none of them because the catalog
  // was only loaded on a live status event, so this pins the matching behaviour
  // for the two kinds the user reported missing.
  const catalog: PiCommand[] = [
    { name: 'btw', description: 'Continue a side conversation', source: 'extension' },
    { name: 'side', description: 'Alias for /btw', source: 'extension' },
    { name: 'skill:caveman', description: 'Ultra-compressed mode', source: 'skill' },
    { name: 'skill:find-skills', description: 'Discover skills', source: 'skill' },
  ]
  assert.equal(filterCommands(catalog, '/btw')[0].name, 'btw')
  assert.equal(filterCommands(catalog, '/caveman')[0].name, 'skill:caveman', 'a skill is found by its bare name')
  assert.equal(filterCommands(catalog, '/find-skills')[0].name, 'skill:find-skills')

  // A skill shows without the redundant "skill:" prefix, which is what the
  // command list renders.
  assert.equal(commandDisplayName(catalog[2]), 'caveman')
})

test('a local chat is not active while a remote chat owns the view', () => {
  // The reported symptom: picking a remote session left the project tab and its
  // first session highlighted while the remote one was what got shown.
  const local: SessionTab = {
    id: 'local-1',
    kind: 'local',
    title: 'first',
    runtime: { runtimeId: 'rt-1' } as SessionTab['runtime'],
    ref: null,
    live: true,
  }
  const remoteRow: SessionTab = {
    id: 'remote:peerA:room-1',
    kind: 'remote',
    title: 'remote chat',
    runtime: null,
    ref: { peer: 'peerA', roomId: 'room-1' } as RemoteSessionRef,
    live: true,
  }

  // The runtime id is still populated from the local chat that was on screen
  // before the switch. That is exactly the trap.
  assert.equal(isTabActive(local, 'rt-1', { peer: 'peerA', roomId: 'room-1' } as RemoteSessionRef), false)
  assert.equal(isTabActive(remoteRow, 'rt-1', { peer: 'peerA', roomId: 'room-1' } as RemoteSessionRef), true)

  // With no remote open, the local chat is active again.
  assert.equal(isTabActive(local, 'rt-1', null), true)
  assert.equal(isTabActive(remoteRow, 'rt-1', null), false)
})

test('a self-pairing gets no machine tab, an ordinary pairing still does', () => {
  const rows = [
    { session: { path: 'remote://self/aaa', name: 'self', projectPath: '/x' } as never, ref: { peer: 'self', roomId: 'aaa' } },
  ]
  const agents = [
    { pubkey: 'self', machineName: 'This Mac' },
    { pubkey: 'other', machineName: 'Windows' },
  ]

  const withOwnPeer = remoteProjectTabs(rows as never, {}, agents, 'self')
  assert.deepEqual(withOwnPeer.map((tab) => tab.title), ['Windows'])

  // Unknown identity must not drop anything: no guess is made about a pairing.
  const withoutOwnPeer = remoteProjectTabs(rows as never, {}, agents, null)
  assert.equal(withoutOwnPeer.length, 2)
})

test('a chat whose process stopped keeps its tab but sorts behind the live ones', () => {
  // A tab is an open chat, not a process: closing the runtime must not close
  // the chat, or switching back would need the sidebar again. It reads as
  // secondary instead — dimmed, hollow dot, sorted after the chats that can
  // answer immediately.
  const runtimes = {
    stopped: { ...runtime('stopped', 'project', '/stopped'), status: 'stopped' as const },
    running: runtime('running', 'project', '/running'),
    starting: { ...runtime('starting', 'project', '/starting'), status: 'starting' as const },
    failed: { ...runtime('failed', 'project', '/failed'), status: 'error' as const },
  }
  const rows: SessionListItem[] = ['stopped', 'running', 'starting', 'failed'].map((name, index) => ({
    path: `/${name}`, name, preview: null, sessionId: `s${index}`, lastModified: 0, messageCount: 0,
    projectPath: '/p', projectName: 'p',
  }))
  const tabs = sessionTabs({ runtimes, workspaceId: 'project', sessionList: rows, newSessionFallback: 'New' })
  // The live group keeps newest-first order; the idle group follows it.
  assert.deepEqual(tabs.map((tab) => tab.id), ['starting', 'running', 'failed', 'stopped'])
  assert.deepEqual(tabs.map((tab) => tab.live), [true, true, false, false])
})

test('a remote chat counts as live, and a session with no runtime is idle', () => {
  // A remote chat's agent runs on the other machine, which this one cannot
  // observe. It would be wrong to dim it as abandoned, so absence of a local
  // runtime is not evidence of a dead chat.
  const runtimes = {
    stopped: { ...runtime('stopped', 'project', '/stopped'), status: 'stopped' as const },
    running: runtime('running', 'project', '/running'),
  }
  const rows: SessionListItem[] = [{ path: '/running', name: 'Running', preview: null, sessionId: 's', lastModified: 0, messageCount: 0, projectPath: '/p', projectName: 'p' }]
  const remote: SessionListItem[] = [remoteRow('room', '/Users/a', 'a', 'Remote chat')]
  const tabs = sessionTabs({
    runtimes, workspaceId: 'project', sessionList: rows, newSessionFallback: 'New',
    remoteRows: [{ session: remote[0], ref: { peer: 'peer', roomId: 'room', hostname: 'mac' } }],
  })
  assert.deepEqual(tabs.map((tab) => tab.id), ['remote:peer:room', 'running', 'stopped'])
  assert.deepEqual(tabs.map((tab) => tab.live), [true, true, false])
})

test('a runtime with no process is idle, whatever its activity says', () => {
  // `activity` describes the last turn, and it outlives the process that ran
  // it. Only the process status says whether something is there to answer.
  assert.equal(runtimeHasProcess(null), false)
  assert.equal(runtimeHasProcess({ ...runtime('r', 'w', '/p'), status: 'stopped', activity: 'working' }), false)
  assert.equal(runtimeHasProcess({ ...runtime('r', 'w', '/p'), status: 'error', activity: 'completed' }), false)
  assert.equal(runtimeHasProcess({ ...runtime('r', 'w', '/p'), status: 'running', activity: 'completed' }), true)
  assert.equal(runtimeHasProcess({ ...runtime('r', 'w', '/p'), status: 'starting', activity: null }), true)
})
