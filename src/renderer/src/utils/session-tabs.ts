import type {
  RemoteSessionRef,
  SessionListItem,
  SessionRuntimeInfo,
} from '../../../shared/ipc-contracts'
import { pathsEqual } from '../../../shared/path-compare'

/**
 * One remote MACHINE: the paired Pi, with every session it advertises.
 *
 * The machine is the tab, not the folder. A local project tab stands for one
 * folder on one machine, but a remote Pi is a whole other computer: folding its
 * folders into the same row as local projects said a remote folder was a
 * sibling of a local one, and left two folders on the same machine looking like
 * unrelated tabs. Sessions are the chats inside it, exactly as they are inside a
 * local project.
 */
export interface RemoteProjectTab {
  /** Stable for a peer; the tab's identity across roster changes. */
  id: string
  /**
   * The machine's name as the Pi reported it at pairing time.
   *
   * `pair_ok` is the ONLY frame that carries it, so a pairing made before that
   * field existed has none and cannot learn it without pairing again. The
   * fallback says which machine by its key instead of inventing a name.
   */
  title: string
  /** Folders this machine runs sessions in, for the tab's tooltip. */
  paths: string[]
  /** Sessions on that machine, in roster order. */
  rows: { session: SessionListItem; ref: RemoteSessionRef }[]
}

/**
 * How many characters of a peer key name a machine that never reported one.
 *
 * Enough to tell two machines apart in a tab, short enough not to be a wall of
 * base64; a key is 44 characters.
 */
export const PEER_KEY_PREFIX_LENGTH = 8

/** Groups the relay's session rows by the machine each one runs on. */
export function remoteProjectTabs(
  sessionList: readonly SessionListItem[],
  // Names the user gave machines, keyed by peer key. Passed in rather than read
  // from the store so this stays a pure function.
  machineNames: Readonly<Record<string, string>> = {},
  // Every paired machine, so one that currently has no session open still gets
  // its tab. Without this a machine vanishes from the strip the moment it closes
  // its last session, which reads as an unpairing.
  pairedAgents: readonly { pubkey: string; machineName?: string }[] = [],
  // This machine's own Pi key when known. A pairing carrying it is this machine
  // paired with itself: those sessions are local ones, listed as local projects,
  // so seeding a machine tab for it would be a "This Mac" tab with no remote
  // session behind it and a count that can never mean anything.
  ownPeer: string | null = null,
): RemoteProjectTab[] {
  const groups = new Map<string, RemoteProjectTab>()
  const addMachine = (peer: string, machineName?: string): RemoteProjectTab => {
    const existing = groups.get(peer)
    if (existing) return existing
    const tab: RemoteProjectTab = {
      id: `remoteMachine:${peer}`,
      // The machine's own reported name, never a folder: this tab is the
      // computer, and a folder name here would read as a second project. The key
      // prefix is labelled so a bare token does not read as a name.
      title: machineDisplayName({
        machineAlias: machineNames[peer],
        machineName,
        peer,
      }),
      paths: [],
      rows: [],
    }
    groups.set(peer, tab)
    return tab
  }



  for (const machine of pairedAgents) {
    if (ownPeer !== null && machine.pubkey === ownPeer) continue
    addMachine(machine.pubkey, machine.machineName)
  }

  for (const session of sessionList) {
    if (!session.remote) continue
    const { peer, roomId, hostname } = session.remote
    const folder = session.projectPath || session.projectName || ''
    const tab = addMachine(peer, hostname)
    tab.rows.push({ session, ref: { peer, roomId, hostname } })
    if (folder !== '' && !tab.paths.includes(folder)) tab.paths.push(folder)
  }
  return [...groups.values()]
}

/**
 * One entry in the top strip. A tab is an open CHAT, not a running process:
 * a session on another machine has no local runtime, and filtering the strip by
 * runtime left remote sessions reachable only from the sidebar — a second-class
 * thing rather than a session you switch to the way you switch to any other.
 */
export interface SessionTab {
  /** Stable across renames and reloads; the remote ref it derives from. */
  id: string
  kind: 'local' | 'remote'
  title: string
  /** Local tabs only: drives the runtime status indicator. */
  runtime: SessionRuntimeInfo | null
  /** Remote tabs only: what opening this tab again needs. */
  ref: RemoteSessionRef | null
  /**
   * Hover text. For a remote chat this names the folder it runs in on the other
   * machine, which the label has no room for — the label is the session.
   */
  tooltip?: string
  /**
   * Whether a process is behind this chat right now.
   *
   * A local session keeps its tab after its runtime stops: the tab is a chat you
   * can reopen, not the process. That was invisible — a stopped session looked
   * exactly like a running one — so the strip now sorts on this and styles by
   * it. A remote chat is live in this sense too: its Pi runs elsewhere, and the
   * tab would otherwise read as abandoned here.
   */
  live: boolean
}

/**
 * Whether a local runtime currently has a process to answer with.
 *
 * `starting` counts: the process exists and is coming up, which is the state a
 * tab is in for the second after it is opened. `error` and `stopped` do not.
 */
export function runtimeHasProcess(runtime: SessionRuntimeInfo | null): boolean {
  return runtime !== null && (runtime.status === 'running' || runtime.status === 'starting')
}

/**
 * Hover text for a remote chat: the folder on the other machine, then the name.
 *
 * Two sessions opened in one folder share that folder, so the session name is
 * what separates them; the folder is what says where the session lives, which
 * the label has no room for. Falls back to the room id, the only thing an older
 * Pi always reports.
 */
export function describeRemoteSession(session: SessionListItem, roomId: string): string {
  const folder = session.projectPath || session.projectName
  const name = session.name || roomId
  return folder ? `${folder} (${name})` : name
}

/**
 * The chats open in ONE project, newest-first.
 *
 * A remote machine passes its sessions as `remoteRows`, so the chats of the
 * machine on screen sit in the same strip as the chats of a local project —
 * which is what makes a remote session switchable the way a local one is.
 */
export function sessionTabs(options: {
  runtimes: Record<string, SessionRuntimeInfo>
  workspaceId: string | undefined
  sessionList: readonly SessionListItem[]
  /** Sessions of the remote machine on screen, if one is. */
  remoteRows?: readonly { session: SessionListItem; ref: RemoteSessionRef }[]
  /** Fallback name for a local runtime with no session list entry yet. */
  newSessionFallback: string
}): SessionTab[] {
  const remote = (options.remoteRows ?? []).map((row): SessionTab => ({
    id: `remote:${row.ref.peer}:${row.ref.roomId}`,
    kind: 'remote',
    // A session is named by its session, not by the folder it shares with its
    // siblings: two sessions in one folder would otherwise read as one.
    title: row.session.name || row.session.preview?.trim() || row.ref.roomId,
    runtime: null,
    ref: row.ref,
    // "Folder (session)" — the folder is what tells two same-named sessions on
    // one machine apart, and the room id is the only last resort.
    tooltip: describeRemoteSession(row.session, row.ref.roomId),
    // Its agent runs on the other machine, which this one cannot observe. It is
    // not a chat whose process has gone away, so it must not be styled as one.
    live: true,
  }))

  const local = Object.values(options.runtimes)
    .filter((runtime) => runtime.workspaceId === options.workspaceId && runtime.sessionPath)
    .reverse()
    .map((runtime): SessionTab => {
      const session = options.sessionList.find(
        (item) => item.path && runtime.sessionPath && pathsEqual(item.path, runtime.sessionPath),
      )
      return {
        id: runtime.runtimeId,
        kind: 'local',
        title: session?.name || session?.preview?.trim() || options.newSessionFallback,
        runtime,
        ref: null,
        live: runtimeHasProcess(runtime),
      }
    })

  // Chats with something behind them first, so the ones you can act on without
  // waiting for a process to start sit at the left where the eye lands. Order
  // within each group is preserved, so a group still reads newest-first.
  const ordered = [...remote, ...local]
  const live = ordered.filter((tab) => tab.live)
  const idle = ordered.filter((tab) => !tab.live)
  return [...live, ...idle]
}

/** True when this tab is the chat currently on screen. */
export function isTabActive(
  tab: SessionTab,
  activeRuntimeId: string | null,
  activeRemote: RemoteSessionRef | null,
): boolean {
  // A remote chat owns the view while it is open, so no local runtime can be
  // the active one. Checking the local side first let a stale runtime id mark a
  // local chat active beside the remote it had been replaced by.
  if (activeRemote !== null) {
    return tab.kind === 'remote' && activeRemote.peer === tab.ref?.peer && activeRemote.roomId === tab.ref?.roomId
  }
  return tab.kind === 'local' && tab.runtime !== null && tab.runtime.runtimeId === activeRuntimeId
}

/**
 * How a machine is named everywhere it appears.
 *
 * The tab and the sidebar heading both name the remote machine, and they drifted:
 * the tab used the machine's reported hostname while the heading used the Pi's
 * agent name, which is the session's name and repeats across a machine's sessions.
 * One function for both is the only way they cannot disagree again.
 *
 * Order matters: a name the user typed, then the machine's own reported name,
 * then the key prefix labelled as a key so a bare token never reads as a name.
 * The Pi's agent name is deliberately NOT used: it names a session, not a
 * computer, which is why one machine showed up as "open-shaders".
 */
export function machineDisplayName(source: {
  machineAlias?: string
  machineName?: string
  peer?: string
}): string {
  // A name the user typed beats anything reported: it is the one input that is
  // always available and always what they expect to see.
  const alias = source.machineAlias?.trim()
  if (alias) return alias
  const machine = source.machineName?.trim()
  if (machine) return machine
  const peer = source.peer?.trim()
  if (peer) return `Paired Pi ${peer.slice(0, PEER_KEY_PREFIX_LENGTH)}`
  return 'remote'
}
