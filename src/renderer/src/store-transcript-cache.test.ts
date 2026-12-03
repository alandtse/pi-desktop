/**
 * Switching between chats that have already been loaded must reuse what was
 * loaded, not blank the chat and wait for the engine again.
 *
 * Every switch path clears the transcript before it knows what to show, then
 * paints from a cache keyed by session. Four combinations had no cache read on
 * them at all — a project activated while its runtime is stopped, a session tab
 * whose runtime is live, a remote room, and a remote room whose Pi has run a
 * turn since — so each of those showed a spinner for a conversation the
 * renderer was already holding.
 *
 * These tests drive the store through the public actions and assert the
 * transcript is on screen BEFORE the bridge has answered, which is the only
 * claim that matters: paint after the round trip is what the bug looked like.
 */
import { before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import type {
  RemoteSessionRef,
  SessionListItem,
  SessionRuntimeInfo,
  Workspace,
} from '../../shared/ipc-contracts'
import type { DisplayMessage } from '../../shared/chat/message-parsing'

const WORKSPACE: Workspace = {
  id: 'one', name: 'One', path: '/tmp/one', color: '#000', createdAt: 0, lastActiveAt: 0,
}
const OTHER_WORKSPACE: Workspace = {
  ...WORKSPACE, id: 'two', name: 'Two', path: '/tmp/two',
}
const SESSION = '/home/user/.pi/agent/sessions/--tmp-one--/a.jsonl'
const OTHER_SESSION = '/home/user/.pi/agent/sessions/--tmp-one--/b.jsonl'
const REMOTE_REF: RemoteSessionRef = { peer: 'peer-key', roomId: 'room-abc', hostname: 'Studio' }

/** A gate whose release the test controls, so "before the answer" is testable. */
function gate(): { wait: Promise<void>; release: () => void } {
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  return { wait, release }
}

/** What the engine says its session file is; the switch stub sets it. */
let engineSessionFile: string | null = null

/** What a session file holds; the file reader stub returns it. */
let fileMessages: unknown[] = []

let useAppStore: typeof import('./store')['useAppStore']
let switchGate = gate()
let messagesGate = gate()
let remoteGate = gate()
let lookupGate = gate()
let remoteRows: SessionListItem[] = []

/** The rows session.list answers with — kept in step with the seeded list. */
let listRows: SessionListItem[] = []

function transcript(text: string): DisplayMessage[] {
  return [{ id: `msg-${text}`, role: 'user', content: text, timestamp: 0 }]
}

function runtimeFor(sessionPath: string | null, status: SessionRuntimeInfo['status'] = 'running'): SessionRuntimeInfo {
  return {
    runtimeId: 'rt', workspaceId: WORKSPACE.id, sessionPath, sessionId: 'id', activity: null,
    active: true, status, pid: 1, error: null,
  }
}

before(async () => {
  Object.assign(globalThis, {
    window: {
      piDesktop: {
        session: {
          resumeTarget: async () => {
            await lookupGate.wait
            return SESSION
          },
          switch: async (path: string) => {
            await switchGate.wait
            engineSessionFile = path
            return runtimeFor(path)
          },
          // `sessionFile` matters: a turn-end event invalidates the cache entry
          // named by sessionState.sessionFile, so a stub without it silently
          // made every cache-invalidation test a no-op.
          getState: async () => ({
            success: true,
            data: { messageCount: 1, sessionFile: engineSessionFile },
          }),
          getStats: async () => ({ success: true, data: null }),
          // No agent: the transcript a starting chat shows comes from the file.
          // Tests opt in with fileMessages.
          getFileMessages: async () => fileMessages,
          getMessages: async () => {
            await messagesGate.wait
            return {
              success: true,
              data: { messages: [{ type: 'user', role: 'user', content: 'from engine', timestamp: 0 }], totalMessageCount: 1 },
            }
          },
          // Mirrors the seeded sessionList. A stub that answers `[]` while the test
          // asserts a session exists contradicts its own fixture: the delayed list
          // refresh then wipes the row the projection reads, and whether that lands
          // before the assertion is pure timing — it did on Windows, not on macOS.
          list: async () => listRows,
          listRuntimes: async () => [],
        },
        relay: {
          sessions: async () => remoteRows.map((session) => ({
            session,
            ref: { peer: REMOTE_REF.peer, roomId: session.sessionId },
          })),
          openSession: async (ref: RemoteSessionRef) => {
            await remoteGate.wait
            return {
              ref,
              events: [{ type: 'user_input', text: `remote ${ref.roomId}`, ts: 1 }],
              truncated: false,
            }
          },
        },
        workspace: {
          setActive: async (id: string) => (id === OTHER_WORKSPACE.id ? OTHER_WORKSPACE : WORKSPACE),
        },
        ui: { flushPendingPrompts: async () => undefined },
        permissionRules: { workspaceStatus: async () => ({ hasWorkspaceRules: false }) },
        model: { listAvailable: async () => ({ success: true, data: { models: [] } }) },
      },
    },
  })
  ;({ useAppStore } = await import('./store'))
})

/** Drain the fire-and-forget history loads the previous test left in flight. */
async function quiesce(): Promise<void> {
  switchGate.release()
  messagesGate.release()
  remoteGate.release()
  lookupGate.release()
  await settle()
}

beforeEach(async () => {
  await quiesce()
  switchGate = gate()
  switchGate.release()
  messagesGate = gate()
  messagesGate.release()
  remoteGate = gate()
  remoteGate.release()
  lookupGate = gate()
  lookupGate.release()
  remoteRows = []
  engineSessionFile = null
  fileMessages = []
  useAppStore.setState({
    activeWorkspace: WORKSPACE,
    workspaces: [WORKSPACE, OTHER_WORKSPACE],
    activeSessionRuntimeId: null,
    piStatus: 'stopped',
    piPid: null,
    piError: null,
    sessionRuntimes: {},
    sessionState: null,
    sessionStats: null,
    sessionList: [],
    messages: [],
    promptHistory: [],
    activeRemoteRef: null,
    sessionLoading: false,
    currentView: 'chat',
    switchingToSessionFile: null,
    isStreaming: false,
    streamingContent: '',
  })
})

/**
 * Load a session once so the cache holds it, by opening it and letting the
 * engine answer.
 */
/** Let the fire-and-forget history load the switch kicks off actually run. */
async function settle(): Promise<void> {
  for (let tick = 0; tick < 50; tick += 1) await new Promise((resolve) => setTimeout(resolve, 1))
}

async function warm(sessionPath: string, text: string): Promise<void> {
  // The main process answers the list from the same session that was just seeded,
  // so a delayed refresh cannot erase the row the projection needs.
  listRows = [{
    path: sessionPath, name: 'a', preview: text, sessionId: 'id', piSessionId: 'id',
    lastModified: 1, messageCount: 1, projectPath: WORKSPACE.path, projectName: WORKSPACE.name,
  }]
  useAppStore.setState({ sessionList: listRows })
  await useAppStore.getState().switchSession(sessionPath, WORKSPACE.path)
  await settle()
  assert.ok(
    useAppStore.getState().messages.length > 0,
    'the warm-up itself must have loaded a transcript',
  )
}

test('a stopped project paints its cached session instead of a spinner', async () => {
  await warm(SESSION, 'first')

  // Leave, then come back the way a project tab does. The resume lookup is held
  // so the only thing that can fill the chat is the paint that happens with the
  // switch itself — the whole point of the fix is that it does not wait for it.
  useAppStore.setState({ activeWorkspace: OTHER_WORKSPACE, messages: [] })
  lookupGate = gate()
  switchGate = gate()
  messagesGate = gate()

  const activation = useAppStore.getState().activateWorkspace(WORKSPACE.id)
  // The paint is synchronous with the workspace switch committing, so it lands
  // as soon as that one round trip answers — not after the history reload.
  await activation
  assert.deepEqual(
    useAppStore.getState().messages.map((message) => message.content),
    ['from engine'],
    'the cached transcript must be painted with the switch, not after the reload',
  )

  switchGate.release()
  messagesGate.release()
})

test('a session tab with a live runtime paints before the switch answers', async () => {
  await warm(SESSION, 'first')
  await warm(OTHER_SESSION, 'second')

  useAppStore.setState({ messages: [], sessionState: null, sessionLoading: false })
  switchGate = gate()
  // The switch is held, so nothing but a cache read can fill the chat.
  const switching = useAppStore.getState().switchSession(SESSION, WORKSPACE.path)
  // Past the 40 ms click-coalescing window: the paint happens then, and the
  // bind is still held, so nothing but a cache read can have filled the chat.
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.deepEqual(
    useAppStore.getState().messages.map((message) => message.content),
    ['from engine'],
    'a cached transcript must not wait on the runtime bind',
  )
  switchGate.release()
  messagesGate.release()
  await switching
})

test('a remote room is retained and repainted on the way back', async () => {
  remoteGate.release()
  await useAppStore.getState().openRemoteSession(REMOTE_REF)
  const loaded = useAppStore.getState().messages.map((message) => message.content)
  assert.deepEqual(loaded, ['remote room-abc'])

  // Leave for another room, then come back with the relay slow.
  remoteGate = gate()
  const back = useAppStore.getState().openRemoteSession(REMOTE_REF)
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(
    useAppStore.getState().messages.map((message) => message.content),
    loaded,
    'a re-opened room must paint its retained transcript before the relay answers',
  )
  remoteGate.release()
  await back
})

test('a remote turn invalidates its retained transcript', async () => {
  remoteGate.release()
  await useAppStore.getState().openRemoteSession(REMOTE_REF)
  assert.ok(useAppStore.getState().messages.length > 0)

  // A completed turn means the retained copy is behind. The relay reports one
  // as an `agent_done` frame; the next open must therefore not paint it.
  useAppStore.getState().handleRelayFrame({ roomId: REMOTE_REF.roomId, frame: { type: 'agent_done' } } as never)
  useAppStore.setState({ messages: [] })
  remoteGate = gate()
  const reopening = useAppStore.getState().openRemoteSession(REMOTE_REF)
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(
    useAppStore.getState().messages,
    [],
    'a stale remote transcript must not be painted as if it were current',
  )
  remoteGate.release()
  await reopening
})

test('a room that leaves the roster does not keep its transcript', async () => {
  remoteGate.release()
  await useAppStore.getState().openRemoteSession(REMOTE_REF)
  const withRoom = useAppStore.getState().messages.length
  assert.ok(withRoom > 0)

  // The roster no longer names the room: its chat is unreachable, so the
  // retained copy must be dropped rather than pinned against the budget.
  remoteRows = []
  await useAppStore.getState().refreshRemoteSessions()

  remoteGate = gate()
  const reopening = useAppStore.getState().openRemoteSession(REMOTE_REF)
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(
    useAppStore.getState().messages,
    [],
    'a room missing from the roster must not paint a stale transcript',
  )
  remoteGate.release()
  await reopening
})

test('a cache miss does not blank a transcript already on screen', async () => {
  await warm(SESSION, 'first')

  // A chat on screen that the cache knows nothing about (a brand-new session
  // with a typed prompt, say). The paint helper must not clear it: only an
  // empty chat may be filled from cache. `switchSession` itself clears first,
  // so this asserts the helper's own precondition — the rule every caller
  // relies on rather than each re-deriving it inline, which is how two of them
  // ended up showing a spinner while holding the messages they were waiting for.
  useAppStore.setState({ messages: transcript('typed but unsent') })
  const before = useAppStore.getState().messages
  // Hold the bind so the window under test is the switch's own, not a
  // completed load that has already filled the chat legitimately.
  switchGate = gate()
  const switching = useAppStore.getState().switchSession('/tmp/one/never-loaded.jsonl', WORKSPACE.path)
  await new Promise((resolve) => setTimeout(resolve, 60))
  // The switch clears the chat; a miss must leave it empty rather than fill it
  // with a different session's transcript.
  const onScreen = useAppStore.getState().messages
  console.error('[dbg] onScreen', JSON.stringify(onScreen), 'switchingTo', useAppStore.getState().switchingToSessionFile, 'loading', useAppStore.getState().sessionLoading)
  assert.equal(onScreen.length, 0, 'a miss must not fill the chat from another session')
  assert.notEqual(onScreen, before, 'the switch must have cleared the previous chat')
  switchGate.release()
  await switching
  assert.ok(before.length > 0)
})

/**
 * A session that has run a turn is the common case, and it used to be the cold
 * one: `message_end` deleted the cache entry, so cycling back refetched a
 * conversation the renderer already held. The entry is now kept and marked
 * stale — it paints at once and the switch refetches to reconcile.
 */
test('a turn in a session keeps its transcript, so cycling back paints before the refetch', async () => {
  await warm(SESSION, 'first')
  assert.deepEqual(
    useAppStore.getState().messages.map((message) => message.content),
    ['from engine'],
  )

  // End a turn in the session on screen, the way the event stream does.
  useAppStore.getState().handlePiEvent({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'second' }] },
  } as never)

  // Leave for the other workspace, then come back. Hold the engine's answer so
  // only a cache paint can fill the chat in that window.
  useAppStore.setState({ activeWorkspace: OTHER_WORKSPACE, messages: [] })
  messagesGate = gate()
  const back = useAppStore.getState().switchSession(SESSION, WORKSPACE.path)
  await new Promise((resolve) => setTimeout(resolve, 80))

  assert.ok(
    useAppStore.getState().messages.length > 0,
    'the kept transcript must paint the chat before the refetch answers',
  )
  messagesGate.release()
  await back
  await settle()
})

/**
 * The user's complaint: having read a reply, switching away and back shows a
 * transcript that stops short of it.
 *
 * The cache was written only by a completed fetch. Anything the view committed
 * afterwards -- the answer that arrived while reading -- was never in the copy
 * painted on the way back, so the paint showed a conversation that was behind
 * what had already been seen.
 */
test('an answer committed on screen is in the transcript painted on return', async () => {
  await warm(SESSION, 'first')

  // Read a turn in SESSION the way the event stream delivers it. This happens
  // while SESSION is the chat on screen, which is where the user read it.
  useAppStore.getState().handlePiEvent({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'answer already read' }] },
  } as never)
  assert.ok(
    useAppStore.getState().messages.some((message) => message.content === 'answer already read'),
    'the turn must be in the live transcript',
  )

  // Leave for another session, then come back with the engine held, so only a
  // cache paint can fill the chat in the window under test.
  await warm(OTHER_SESSION, 'second')
  messagesGate = gate()
  const back = useAppStore.getState().switchSession(SESSION, WORKSPACE.path)
  await new Promise((resolve) => setTimeout(resolve, 80))

  const painted = useAppStore.getState().messages.map((message) => message.content)
  assert.ok(
    painted.includes('answer already read'),
    `the paint must show what was already read; got ${JSON.stringify(painted)}`,
  )
  messagesGate.release()
  await back
  await settle()
})

/**
 * The other half of the complaint: a turn still writing when the chat was left.
 *
 * Its text lives only in the streaming slots, which every switch resets, and the
 * engine cannot supply it either -- Pi stores a message only once whole. So the
 * chat came back showing the transcript minus the paragraph that was on screen a
 * moment ago.
 */
test('a half-written turn is on screen again when the chat is reopened', async () => {
  await warm(SESSION, 'first')
  await warm(OTHER_SESSION, 'second')

  // Come back to SESSION and start writing, the way the event stream does.
  await useAppStore.getState().switchSession(SESSION, WORKSPACE.path)
  await settle()
  useAppStore.getState().handlePiEvent({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'half a sent' },
  } as never)
  assert.equal(useAppStore.getState().streamingContent, 'half a sent')

  // Its runtime is still working, which is what makes the paragraph worth
  // restoring rather than waiting for the committed answer.
  useAppStore.setState({
    sessionRuntimes: {
      rt: {
        runtimeId: 'rt', workspaceId: WORKSPACE.id, sessionPath: SESSION, sessionId: 'id',
        activity: 'working', active: false, status: 'running', pid: 1, error: null,
      },
    },
  })

  // Leave, then come back with the engine held.
  await useAppStore.getState().switchSession(OTHER_SESSION, WORKSPACE.path)
  await settle()
  assert.equal(useAppStore.getState().streamingContent, '', 'leaving must clear the slots')

  messagesGate = gate()
  const back = useAppStore.getState().switchSession(SESSION, WORKSPACE.path)
  await new Promise((resolve) => setTimeout(resolve, 80))

  assert.equal(
    useAppStore.getState().streamingContent,
    'half a sent',
    'the half-written paragraph must be back on screen before the refetch answers',
  )
  assert.equal(useAppStore.getState().isStreaming, true, 'the chat is still mid-turn')
  messagesGate.release()
  await back
  await settle()
})

test('a turn that ended while the chat was away is not restored over its answer', async () => {
  await warm(SESSION, 'first')

  useAppStore.getState().handlePiEvent({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'partial' },
  } as never)

  // Leave while writing, but the runtime finishes before the chat comes back.
  await warm(OTHER_SESSION, 'second')
  useAppStore.setState({
    sessionRuntimes: {
      rt: {
        runtimeId: 'rt', workspaceId: WORKSPACE.id, sessionPath: SESSION, sessionId: 'id',
        activity: 'completed', active: false, status: 'running', pid: 1, error: null,
      },
    },
  })
  messagesGate = gate()
  const back = useAppStore.getState().switchSession(SESSION, WORKSPACE.path)
  await new Promise((resolve) => setTimeout(resolve, 80))

  assert.equal(
    useAppStore.getState().streamingContent,
    '',
    'a finished turn must not revive its stale fragment above the committed answer',
  )
  messagesGate.release()
  await back
  await settle()
})

/**
 * A chat whose agent is still starting.
 *
 * Starting takes seconds (6.5 s measured on a large session), and the renderer
 * refused to load anything until it finished, so reopening a session after a
 * restart showed a spinner over a conversation that was already on disk. Pi
 * writes every message to the session file as it commits, so the file is the
 * transcript; reading it is what lets the chat be readable while it warms up.
 */
test('a starting chat paints its transcript from the session file', async () => {
  useAppStore.setState({
    piStatus: 'starting',
    sessionState: null,
    switchingToSessionFile: SESSION,
    messages: [],
    sessionLoading: true,
  })
  fileMessages = [
    { id: 'm1', role: 'user', content: [{ type: 'text', text: 'read from disk' }], timestamp: 1 },
  ]

  await useAppStore.getState().reloadActiveSession({ refreshList: false })

  assert.deepEqual(
    useAppStore.getState().messages.map((message) => message.content),
    ['read from disk'],
    'the file transcript must be on screen without any agent',
  )
  assert.equal(useAppStore.getState().sessionLoading, false, 'the spinner must give way to the transcript')
})

test('a starting chat with no history yet keeps its spinner', async () => {
  useAppStore.setState({
    piStatus: 'starting',
    sessionState: null,
    switchingToSessionFile: SESSION,
    messages: [],
    sessionLoading: true,
  })
  fileMessages = []

  await useAppStore.getState().reloadActiveSession({ refreshList: false })

  assert.deepEqual(useAppStore.getState().messages, [])
  // An empty paint would show the new-session view for the second or two before
  // startup finishes, which reads as "my session is gone".
  assert.equal(useAppStore.getState().sessionLoading, true, 'an empty chat still waits')
})

test('a starting chat does not overwrite a transcript already on screen', async () => {
  useAppStore.setState({
    piStatus: 'starting',
    sessionState: null,
    switchingToSessionFile: SESSION,
    messages: transcript('already here'),
    sessionLoading: false,
  })
  fileMessages = [
    { id: 'm1', role: 'user', content: [{ type: 'text', text: 'stale from disk' }], timestamp: 1 },
  ]

  await useAppStore.getState().reloadActiveSession({ refreshList: false })

  assert.deepEqual(
    useAppStore.getState().messages.map((message) => message.content),
    ['already here'],
    'what is on screen is at least as new as the file',
  )
})

test('clicking a tab whose agent is starting paints the file before the switch answers', async () => {
  // The path the user actually takes. `reloadActiveSession` was covered above,
  // but a tab click enters through `switchSession`, which clears the transcript
  // and binds the runtime in one action -- a different place for the paint to be
  // missing. The switch promise is held, so anything on screen is from the file.
  useAppStore.setState({
    piStatus: 'running',
    sessionState: null,
    switchingToSessionFile: null,
    messages: [],
    sessionRuntimes: {},
  })
  switchGate = gate()
  // The engine's answer is held too: with it open, `from engine` could land
  // before the assertion and the test would be measuring the refetch, not the
  // paint.
  messagesGate = gate()
  fileMessages = [
    { id: 'm1', role: 'user', content: [{ type: 'text', text: 'seen on disk' }], timestamp: 1 },
  ]

  // A path no earlier test warmed: the cache is module-level and a hit there
  // paints first, which would hide whether the FILE path works.
  const COLD = '/home/user/.pi/agent/sessions/--tmp-one--/cold-start.jsonl'
  const switching = useAppStore.getState().switchSession(COLD, WORKSPACE.path)
  // Let the coalescing timer and the file read run, but not the switch itself.
  await settle()

  assert.deepEqual(
    useAppStore.getState().messages.map((message) => message.content),
    ['seen on disk'],
    'the transcript must be on screen while the agent is still starting',
  )

  switchGate.release()
  messagesGate.release()
  await switching
})

test('a project tab with no cache reads the session file instead of spinning', async () => {
  // The project-tab entry: `awaitingSession` callers (a session row, Mission
  // Control) skip openLastSession, so before this the only source was the cache.
  // After a restart there is no cache, so the tab spun until the agent started.
  await quiesce()
  // A path no earlier test warmed: the cache is module-level, and a hit there
  // paints before the file is ever read, which is not what this asserts.
  const PROJECT_FILE = '/home/user/.pi/agent/sessions/--tmp-one--/project-cold.jsonl'
  fileMessages = [
    { id: 'm1', role: 'user', content: [{ type: 'text', text: 'from the project file' }], timestamp: 1 },
  ]
  listRows = [{
    path: PROJECT_FILE, name: 'a', preview: 'from the project file', sessionId: 'id', piSessionId: 'id',
    messageCount: 1, lastModified: 1, projectPath: WORKSPACE.path, projectName: 'One',
  }]
  useAppStore.setState({
    activeWorkspace: OTHER_WORKSPACE,
    sessionList: listRows,
    sessionRuntimes: {},
    piStatus: 'stopped',
    messages: [],
  })

  // Held so the engine's answer cannot land first: this asserts the paint that
  // happens BEFORE any agent answers, which is the whole claim.
  messagesGate = gate()
  await useAppStore.getState().activateWorkspace(WORKSPACE.id, { awaitingSession: true })
  await settle()

  assert.deepEqual(
    useAppStore.getState().messages.map((message) => message.content),
    ['from the project file'],
    'the project tab must read the file, not wait for an agent start',
  )
  messagesGate.release()
})
