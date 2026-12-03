import type { RelayActionName, WireModel } from '../../shared/relay-protocol'
import { create } from 'zustand'
import { applyThemeSettings, rememberBootTheme, setUserThemes, watchSystemTheme } from './utils/theme'
import { applyLanguageSetting } from './i18n'
import { applyUiFont } from './utils/ui-font'
import { t } from '../../shared/i18n'
import { agentEngineLabel, DEFAULT_AGENT_ENGINE_LABEL } from '../../shared/agent-engine-label'
import { buildPlanningPrompt } from '../../shared/planning-prompt'
import { composePrompt } from './utils/compose-prompt'
import {
  firstQueued,
  localQueueKey,
  pruneQueues,
  remoteQueueKey,
  withQueued,
  withoutChats,
  withoutQueue,
  withoutQueued,
  type SendQueueHold,
  type SendQueueHolds,
  type SendQueues,
} from './send-queue'
import { withEditorTerminal, withoutEditorTerminal } from './editor-terminal-state'
import type { TerminalSlot } from '../../shared/terminal-slot'
import { hiddenTabsAfterActivation, moveProjectTab, projectTabs, readHiddenProjectTabs, readProjectTabOrder, rememberHiddenProjectTabs, rememberProjectTabOrder } from './utils/tab-navigation'
import { parseAgentMessage, type DisplayAttachment, type DisplayMessage } from '../../shared/chat/message-parsing'
import { stripLeakedToolSyntax } from '../../shared/chat/leaked-tool-syntax'
import { relayEventsToDisplayMessages } from './relay-transcript'
import { appendPromptHistory, chatEventNotice, parseChatMessage, retainChatMessageIdentity } from './chat-session-state'
import { promptHistoryFrom } from './prompt-history'
import { createStaleGuard } from './utils/stale-guard'
import { formatIpcError } from './utils/ipc-error'
import { markUnansweredToolCallsRunning } from '../../shared/chat/reattached-tool-calls'
import type { SubagentProgress } from '../../shared/chat/subagent-progress'
import {
  applyMessageUpdate,
  applyToolEnd,
  applyToolStart,
  applyToolUpdate,
  applyTurnComplete,
  turnErrorText,
  type ChatStreamClock,
  type StreamingToolCall,
} from '../../shared/chat/chat-stream'
import { normalizePiCommands, type PiCommand } from '../../shared/pi-command'
import type { InterruptedReason } from '../../shared/interrupted-turn'
import { continuationPrompt } from '../../shared/interrupted-turn'
import { foldTodoEvent, todoFromMessages, type TodoSnapshot, type TodoSourceEntry } from './todo-state'
import type { SkillGroup } from '../../shared/skill-groups'
import { forkPointForUserMessage, normalizeForkMessages, type ForkPoint } from '../../shared/fork-point'
import { buildLineageTree, type LineageNode } from '../../shared/session-lineage'
import { clampSidebarWidth } from '../../shared/sidebar-width'
import { workspaceNameFromFolderPath } from '../../shared/folder-drop'
import { pathGroupKey, pathsEqual } from '../../shared/path-compare'
import { isBrowserPaneUrl } from '../../shared/browser-pane'
import { EDITED_TITLE_MAX_CHARS, sessionPreview, stripInjectedPreamble, truncateTitle } from '../../shared/session-preview'
import { validateModelsConfig, mergeModelsConfig, type ModelsConfig } from '../../shared/models-config'
import {
  applyOmpLifecycle,
  applyOmpProgress,
  applyOmpSubagentList,
  applySubagentToolEvent,
  isSubagentTool,
  PI_ASYNC_WIDGET_KEY,
  replacePiAsyncRuns,
  tasksFromPiAsyncWidget,
  type SubagentTask,
  type SubagentTaskStatus,
  type SubagentToolEvent,
} from '../../shared/subagent-task'
import {
  resolveActiveMembers,
  hasQuorum,
  buildImplementationPrompt,
  type CouncilAgentId,
  type ConsultantResult,
} from '../../shared/council-config'
import type {
  PiRpcEvent,
  PiStatus,
  AgentEngineKind,
  PiProcessStatus,
  PiStartupPhase,
  SessionState,
  SessionStats,
  SessionListItem,
  RemoteSessionRef,
  RemoteSessionRow,
  RelayFrameEvent,
  AppSettings,
  PiMessageStartEvent,
  PiMessageUpdateEvent,
  PiToolExecutionStartEvent,
  PiToolExecutionEndEvent,
  PiToolExecutionUpdateEvent,
  PiQueueUpdateEvent,
  PiAutoRetryStartEvent,
  PiAutoRetryEndEvent,
  PiCompactionEndEvent,
  PiResponseEvent,
  PiExtensionUiRequest,
  Workspace,
  LinkedTaskOptions,
  InstalledPackage,
  InstalledSkill,
  CatalogPackage,
  PackageUpdate,
  PackageUpdateProgress,
  TimelineEvent,
  PermissionMode,
  Note,
  NoteInput,
  NoteUpdate,
  UpdateCheckResult,
  CommitCheckResult,
  GitAvailability,
  PromptImage,
  CouncilArbiterRequest,
  PermissionRule,
  PermissionRulesScope,
  PendingPromptCounts,
  WorkspaceActivityMap,
  WorkflowRunSummary,
  SessionRuntimeInfo,
  SessionLaunchTaskOptions,
  SessionDeleteResult,
  ModelsFileInfo,
  ModelInfo,
  PiPromptResultEvent,
  PinnedSessionsMap,
  UnreadSessionsMap,
} from '../../shared/ipc-contracts'
import {
  BLOCKING_UI_METHODS, isRuntimeBusy, promptRanWithoutAgent, promptRefusal, promptResultRefusal, reportsNoAgentRun, reportsPromptOutcome,
} from '../../shared/ipc-contracts'

export type { DisplayAttachment, DisplayMessage } from '../../shared/chat/message-parsing'

// ─── Remote Prompt Origin ────────────────────────────────────────────────────

/**
 * Where a remote interactive prompt came from.
 *
 * Both halves are needed to answer it. The relay addresses frames by the exact
 * `(peer, room)` pair, so a response carrying only the room would go to whichever
 * machine this desktop happens to have selected — and be dropped, leaving the asking
 * turn to wait out its whole TTL.
 */
export interface RemotePromptOrigin {
  peer: string
  roomId: string
}

// ─── Preview Target ──────────────────────────────────────────────────────────

/**
 * What the side-panel preview is currently showing. `code` opens the editor
 * (with a Source/Preview toggle for markdown & HTML); `image` opens the image
 * viewer. `path` is absolute; `relativePath` (code only) drives the editor.
 */
export interface PreviewTarget {
  kind: 'code' | 'image'
  name: string
  path: string
  relativePath?: string
}

/** A secondary view in the chat's side slot. */
export type ChatSidePanel = 'files' | 'diff' | 'tasks' | 'browser'

/**
 * Whether a side panel takes the whole side slot. The chat then shows no file
 * preview beside it, so opening it unmounts the editor and its unsaved buffer.
 * The layout and the actions that open a panel read this one rule.
 */
export function sidePanelHidesPreview(panel: ChatSidePanel | null): boolean {
  return panel === 'diff' || panel === 'tasks' || panel === 'browser'
}

// ─── Composer Draft ──────────────────────────────────────────────────────────

// A staged attachment: either inlined as text or sent to Pi as an image block.
export type ComposerAttachment =
  | { kind: 'text'; name: string; path: string; content: string }
  | { kind: 'image'; name: string; path: string; image: PromptImage }

/** Unsent composer content for one workspace: its text and staged files. */
export interface ComposerDraft {
  text: string
  attachments: ComposerAttachment[]
}

export const EMPTY_COMPOSER_DRAFT: ComposerDraft = { text: '', attachments: [] }

// ─── Council Run State ───────────────────────────────────────────────────────

export type CouncilPhase = 'detecting' | 'consulting' | 'merging' | 'awaiting-approval' | 'refused'

/** The chat a council run was started in: its workspace and session runtime id. */
export interface CouncilOwner {
  workspaceId: string
  chatId: string
}

/** Which council run a state belongs to, so a cancelled or replaced run never writes over a newer one. */
interface CouncilRunIdentity {
  id: string
  owner: CouncilOwner
}

export interface CouncilRunState extends CouncilRunIdentity {
  phase: CouncilPhase
  request: string
  results: ConsultantResult[]
  // Active consultants for this run (used to render live cards while consulting).
  members?: CouncilAgentId[]
  // Live output streamed per consultant during the consulting phase.
  partials?: Record<string, string>
  // Epoch ms when the consulting phase started (drives the elapsed indicator).
  startedAt?: number
  reason?: string
  // The arbiter's consensus plan text: streamed live during 'merging', then the
  // final plan shown at 'awaiting-approval'. Produced by an isolated read-only
  // Pi subprocess, so untrusted consultant output never reaches the live session.
  consensus?: string
}

// ─── Confirmation Dialog ─────────────────────────────────────────────────────

export interface ConfirmOptions {
  title?: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  // A third, non-destructive choice shown between Cancel and confirm.
  alternativeLabel?: string
  // Style the confirm button as destructive (red).
  danger?: boolean
}

export type ConfirmChoice = 'confirm' | 'alternative' | 'cancel'

export interface ConfirmRequest extends ConfirmOptions {
  resolve: (choice: ConfirmChoice) => void
}

/** The actions that abandon the live turn, by replacing the session, leaving it, or restarting its Pi. */
export type SessionChangeAction = 'switch' | 'new' | 'fork' | 'clone' | 'workspace' | 'changeFolder' | 'permissionMode' | 'restart'

/**
 * The confirm dialog's message + confirm label for each session-change action.
 * Built at call time (never at module load) since the text is translated; the
 * enum drives explicit full-sentence keys rather than interpolating a shared
 * verb fragment, so each language can restructure the sentence.
 */
function sessionChangePrompt(action: SessionChangeAction): { message: string; confirmLabel: string } {
  switch (action) {
    case 'switch':
      return { message: t('store.confirm.switchMessage'), confirmLabel: t('store.confirm.switchAnywayLabel') }
    case 'new':
      return { message: t('store.confirm.newMessage'), confirmLabel: t('store.confirm.startAnywayLabel') }
    case 'fork':
      return { message: t('store.confirm.forkMessage'), confirmLabel: t('store.confirm.forkAnywayLabel') }
    case 'clone':
      return { message: t('store.confirm.cloneMessage'), confirmLabel: t('store.confirm.cloneAnywayLabel') }
    // Leaving a workspace does not tear the session down — each workspace has its
    // own Pi process and nothing stops it. The turn keeps running in the
    // background: its output lands in the session file and is restored on
    // switch-back, and any blocking prompt it raises while the user is away is
    // held by the main process and re-shown when this workspace is active again.
    case 'workspace':
      return { message: t('store.confirm.workspaceMessage'), confirmLabel: t('store.confirm.switchAnywayLabel') }
    // Unlike a workspace switch, this restarts the workspace's Pi (its working
    // directory is bound at spawn), so the turn does not survive in the background.
    case 'changeFolder':
      return { message: t('store.confirm.changeFolderMessage'), confirmLabel: t('store.confirm.changeAnywayLabel') }
    // mode is bound at spawn too (tool list, extension env), so the restart ends the turn
    case 'permissionMode':
      return { message: t('store.confirm.permissionModeMessage'), confirmLabel: t('store.confirm.changeAnywayLabel') }
    // The point of a restart is to reload what the process loaded at spawn
    // (extensions, models). A turn in flight dies with it — say so plainly
    // rather than borrowing the wording of a mode change.
    case 'restart':
      return { message: t('store.confirm.restartMessage'), confirmLabel: t('store.confirm.restartAnywayLabel') }
  }
}

/** Total prompts held for workspaces other than the active one (whose prompt is already on screen). */
export function countPromptsWaitingElsewhere(
  counts: PendingPromptCounts,
  activeWorkspaceId: string | null
): number {
  let total = 0
  for (const [workspaceId, count] of Object.entries(counts)) {
    if (workspaceId !== activeWorkspaceId) total += count
  }
  return total
}

/** Badge/status label for held prompts, e.g. "2 Pi prompts waiting". */
export function formatPromptsWaiting(count: number): string {
  return t('store.promptsWaiting', { count })
}

function councilErrorMessage(error: unknown): string {
  return t('store.messages.councilFailed', { detail: error instanceof Error ? error.message : String(error) })
}

/**
 * The per-turn state left behind once a turn is over. `isStreaming` otherwise
 * only clears on `agent_end` / `turn_end`, so any path that ends a turn without
 * those events has to apply this or the chat keeps a streaming bubble that no
 * incoming event can close. Built fresh each call: the tool-call map is mutable
 * and must never be shared between turns.
 */
function idleTurnState(): Pick<
  AppState,
  | 'isStreaming'
  | 'streamingContent'
  | 'streamingThinking'
  | 'streamingToolCalls'
  | 'pendingSteering'
  | 'pendingFollowUp'
  | 'reattachedMidTurn'
> {
  return {
    isStreaming: false,
    streamingContent: '',
    streamingThinking: '',
    streamingToolCalls: new Map(),
    pendingSteering: [],
    pendingFollowUp: [],
    reattachedMidTurn: false,
  }
}

/**
 * Whether a workspace's Pi is reachable right now.
 *
 * Only the runtime main marked active backs that workspace's Pi manager, so a
 * sibling still running in the background says nothing about whether a prompt
 * can be delivered. Reading any runtime here reported a live workspace whose
 * active runtime was stopped, which skipped the lazy start and lost the
 * prompt in `getActivePi()`.
 */
function workspaceHasLivePi(
  runtimes: Record<string, SessionRuntimeInfo>,
  workspaceId: string
): boolean {
  return Object.values(runtimes).some(
    (runtime) => runtime.workspaceId === workspaceId && runtime.active && runtime.status === 'running'
  )
}

/**
 * The shown session's new name, in its state and its list row, so the chat
 * header, the sidebar row and the session tab change together. `sessionFile`
 * is the session the name belongs to (null: one without a file yet); a name
 * for any other session is dropped, since the user may have switched away
 * while the rename ran.
 */
function sessionNamePatch(
  state: Pick<AppState, 'sessionState' | 'sessionList'>,
  sessionFile: string | null,
  name: string | null,
  sessionId?: string
): Partial<Pick<AppState, 'sessionState' | 'sessionList'>> {
  const current = state.sessionState
  if (!current) return {}
  const currentFile = current.sessionFile ?? null
  const sameSession = sessionFile && currentFile ? pathsEqual(currentFile, sessionFile) : sessionFile === currentFile
  if (!sameSession) return {}
  return {
    sessionState: { ...current, sessionName: name, ...(sessionId ? { sessionId } : {}) },
    ...(sessionFile
      ? { sessionList: state.sessionList.map((s) => (pathsEqual(s.path, sessionFile) ? { ...s, name } : s)) }
      : {}),
  }
}

/**
 * The session a stopped project would resume, taken from the list already on
 * screen.
 *
 * `session.list` is sorted newest-first by mtime and already hides header-only
 * files, so the first row of the project is the same file main's
 * `findLatestProjectSession` returns — without a round trip to ask. Used only to
 * choose which cached transcript to paint; the authoritative answer still comes
 * from `openLastSession`. A wrong guess costs one extra repaint, never a wrong
 * session, because `switchSession` re-paints from the real path.
 *
 * Remote rows are skipped: their `projectPath` names a folder on another
 * machine, so a path match here would pick a session this machine does not have.
 */
function newestSessionPathFor(sessionList: readonly SessionListItem[], projectPath: string): string | null {
  for (const item of sessionList) {
    if (item.remote) continue
    if (!item.projectPath || !pathsEqual(item.projectPath, projectPath)) continue
    return item.path
  }
  return null
}

// ─── Store Shape ─────────────────────────────────────────────────────────────

/**
 * The start view picks a repo set (`setId`: the one to select first); the edit
 * view changes one (`setId` null: a new set).
 */
export type LinkedTaskDialogView = { view: 'start'; setId?: string } | { view: 'edit'; setId: string | null }

interface AppState {
  // Pi process
  piStatus: PiProcessStatus
  /** Non-null only while piStatus is 'starting'. */
  piStartupPhase: PiStartupPhase | null
  piPid: number | null
  piError: string | null
  /** Which engine the live process actually is, so the UI names it correctly. */
  piEngine: AgentEngineKind

  // Session
  sessionState: SessionState | null
  sessionStats: SessionStats | null
  sessionList: SessionListItem[]
  // Live Pi runtimes keyed by runtime id. Several can share one project cwd.
  sessionRuntimes: Record<string, SessionRuntimeInfo>
  activeSessionRuntimeId: string | null
  forkMessages: ForkPoint[]

  // Messages
  messages: DisplayMessage[]
  // Shell-style recall of prompts sent this session (oldest→newest); reset per
  // session in clearMessages. Recorded raw (before attachment inlining).
  promptHistory: string[]
  streamingContent: string
  streamingThinking: string
  streamingToolCalls: Map<string, StreamingToolCall>
  isStreaming: boolean
  /**
   * History may be incomplete after a mid-turn attach or a snapshot racing
   * live output. Final message events recover individual bodies; backfill any
   * earlier history once the active run is idle.
   */
  reattachedMidTurn: boolean
  /** True while a session history load is in flight (switch/reload). */
  sessionLoading: boolean

  // Queue
  pendingSteering: string[]
  pendingFollowUp: string[]

  // UI
  currentView: 'home' | 'chat' | 'mission-control' | 'settings' | 'sessions' | 'timeline' | 'packages' | 'diff' | 'notes' | 'skills' | 'diagnostics'
  // Scope for the Sessions view: 'current' shows only the active workspace's
  // sessions, 'all' keeps every project's history visible. Entry points set it
  // (sidebar Sessions = current, View all / command palette = all); the panel's
  // toggle flips it live.
  sessionsScope: 'all' | 'current'
  workflowPanelOpen: boolean
  // When set, the workflow navigator only lists runs recorded for this Pi
  // session id (run.sessionId). null = no session scope.
  workflowPanelFilter: string | null
  // Project/workspace scope for the sidebar Activity entry. null = global.
  workflowPanelWorkspaceId: string | null
  // Bumped to request the chat scroll jump to the bottom (used when resuming a
  // session/workspace from Home). In-app session switches leave it untouched so
  // the chat restores each session's remembered scroll position instead.
  chatScrollBottomNonce: number
  // Chat side panel: which secondary view (file tree, diff, or Tasks) is open
  // in the chat workspace. Lifted into the store so it survives navigating
  // away from chat (e.g. into Settings) and back.
  chatSidePanel: ChatSidePanel | null
  sidebarOpen: boolean
  terminalOpen: boolean
  // Workspaces with a terminal editor in their editor slot, and the slot each
  // workspace's terminal panel shows (see editor-terminal-state.ts).
  editorTerminalWorkspaces: string[]
  shownTerminalSlot: Record<string, TerminalSlot>
  reviewOpen: boolean
  settings: AppSettings | null
  // Unsaved edits from the Settings panel (theme, piPath, permission mode,
  // toggles, font sizes). Overlaid on `settings` so the form reflects them on
  // reopen and they survive view switches; the terminal/editor read their font
  // sizes from here so unsaved changes apply on remount. Cleared on Save/Reset.
  settingsDraft: Partial<AppSettings>
  // Unsaved per-scope permission-rules edits from the Settings panel; survive
  // view switches like settingsDraft. null = no pending edits for that scope.
  permissionRulesDrafts: Record<PermissionRulesScope, PermissionRule[] | null>
  commands: PiCommand[]

  // Extension UI
  // Blocking dialog slot (select/confirm/input/editor). Main retains every
  // request it delivers here and replays it on demand (flushPendingPrompts),
  // so clearing this slot never loses the prompt.
  extensionUiRequest: PiExtensionUiRequest | null
  /** The task list the running chat's branch last recorded, or null when it has none. */
  todoState: TodoSnapshot | null
  /**
   * Remote request ids this desktop is answering over the relay.
   *
   * Keyed by request id and valued by the machine AND room that asked. The
   * dialog slot is shared with the local Pi, so the answer path needs to know
   * which transport a visible prompt belongs to. The machine matters as much as
   * the room: with several Pis paired, answering to the selected machine
   * instead of the asking one is dropped by the relay in silence.
   */
  remotePromptIds: Record<string, RemotePromptOrigin>

  // Fire-and-forget notify toast. Its own slot so a toast can never clobber
  // an unanswered blocking dialog (and vice versa); both can be on screen.
  extensionNotify: PiExtensionUiRequest | null
  // Blocking prompts held by main per workspace id (zero entries omitted).
  pendingPromptCounts: PendingPromptCounts
  // Per-workspace background activity derived in main (idle entries omitted).
  workspaceActivity: WorkspaceActivityMap
  // Dynamic workflow runs read from the extension's persisted run journal.
  workflowRuns: WorkflowRunSummary[]
  // Extension status entries (setStatus fire-and-forget). Keyed by statusKey.
  extensionStatuses: Record<string, string>
  // Subagent rows shared by the Tasks panel, the rail badge and the composer strip.
  subagentTasks: SubagentTask[]
  // OMP answered get_subagents: its rows come from subagent events, not tool events.
  subagentEventsSupported: boolean
  // Row open in the Tasks panel's transcript view; null shows the list.
  selectedSubagentTaskId: string | null
  // Live progress from shared chat-stream tool events; separate from OMP task lifecycle.
  subagentProgress: SubagentProgress[]

  // App-level confirmation dialog (themed replacement for window.confirm)
  confirmRequest: ConfirmRequest | null

  // Workspaces
  workspaces: Workspace[]
  projectTabOrder: string[]
  // Projects kept in the sidebar whose tab the user closed; never the active one.
  hiddenProjectTabIds: string[]
  activeWorkspace: Workspace | null

  // Timeline
  timelineEvents: TimelineEvent[]

  // Packages
  installedPackages: InstalledPackage[]
  catalogPackages: CatalogPackage[]
  packageLoading: boolean // install/remove/update operations (affects the Installed tab)
  catalogLoading: boolean // catalog crawl (Catalog tab only)
  packageNotification: PackageNotification | null
  packageUpdates: PackageUpdate[] // installed packages with a newer registry version
  packageUpdatesChecking: boolean
  /** Why the last update check failed; null when it succeeded. */
  packageUpdatesError: string | null
  /** Live state of the running package mutation; null when nothing runs. */
  packageUpdateProgress: PackageUpdateProgress | null
  /** When the running mutation started, for its elapsed-time label. */
  packageUpdateStartedAt: number | null
  /** Recent CLI output lines of the running mutation, newest last. */
  packageUpdateLines: string[]
  /** True while a restart is in flight, so the Packages page can show it. */
  packageRestarting: boolean

  // Skills
  installedSkills: InstalledSkill[]

  // Custom models config: the models file of the engine in use
  customModels: ModelsConfig | null
  customModelsError: string | null
  /** Engine and file main resolved for the custom-models editor; Save writes this file. */
  customModelsFile: ModelsFileInfo | null
  /**
   * The custom-models editor holds edits it has not saved. They keep the file
   * they were made on: a change of engine reloads the editor only without them.
   */
  customModelsEdited: boolean

  /**
   * The council run (null when none is open). One run at a time: its progress
   * events carry no run id. It belongs to the chat it was started in and is
   * kept while the user is elsewhere, so no consultant work is lost; only
   * that chat shows it (see councilRunOnScreen) and can approve its plan.
   */
  councilRun: CouncilRunState | null

  // File preview. A single target drives the side-panel preview; `kind` selects
  // the viewer (code editor with Source/Preview toggle, or image viewer). `path`
  // is absolute (readable via readAttachment / file:// even outside the
  // workspace); `relativePath` drives the code editor's language + header.
  previewTarget: PreviewTarget | null

  // Mirror of the editor pane's unsaved-changes state. The buffer itself is
  // component-local; this flag is what lets store actions that would destroy
  // it (new preview target, a side panel that hides it, workspace switch) ask
  // first.
  editorDirty: boolean

  // File search
  fileSearchOpen: boolean

  // Session tags
  sessionTags: Record<string, string[]>
  allUsedTags: string[]
  // Machine-derived tags for sessions the user hasn't tagged (sessionId → tag)
  autoTags: Record<string, string>

  // Archived sessions (GUI-only registry — Pi has no archive concept)
  archivedSessions: Record<string, number>
  showArchived: boolean

  // Pinned sessions sort to the top of their folder group (GUI-only registry)
  pinnedSessions: PinnedSessionsMap
  // Sessions whose last turn ended out of view; main owns this map
  unreadSessions: UnreadSessionsMap

  // Notes (reusable prompts / commands)
  notes: Note[]
  notePickerOpen: boolean
  /**
   * The last collapse-or-expand-all command for thinking blocks: true opens them
   * all, false closes them all, null until the first command. Each block can
   * still be toggled on its own afterwards.
   */
  allThinkingExpanded: boolean | null
  commandPaletteOpen: boolean
  taskLauncherOpen: boolean
  /** The linked task dialog on screen, or null when it is closed. */
  linkedTaskDialog: LinkedTaskDialogView | null
  // Unsent composer text and attachments per workspace id ('' when no
  // workspace is open), so switching projects never carries one project's
  // draft into another.
  composerDrafts: Record<string, ComposerDraft>
  /**
   * Stores the unsent text for one CHAT.
   *
   * Keyed by `activeChatKey`, not by workspace: two sessions in one folder
   * shared a draft box, so text typed into a remote session reappeared in the
   * local one and the composer looked like it followed the last field used.
   */
  saveComposerDraft: (chatKey: string, draft: ComposerDraft) => void
  /**
   * Messages sent while the agent was busy, per chat (session runtime id, see
   * send-queue.ts). A chat's queue shows and goes out only in that chat.
   */
  sendQueues: SendQueues
  /** Chats whose queue waits for the user, and why (see SendQueueHold). */
  heldSendQueues: SendQueueHolds
  /**
   * The queue key of the chat that was opened last.
   *
   * The key is derived from the loaded session file whenever that is known, and
   * this is what it falls back to while the state is briefly empty (mid-load, or
   * while a turn refreshes session state). Without it a queue would be filed
   * under a second key and never drained.
   */
  activeChatKey: string
  /**
   * The session file a switch is on its way to.
   *
   * `switchSession` clears `sessionState` before hydration, and the transcript
   * cache is keyed by the session file that state carries — so without this the
   * cache could never be hit on the very path it exists for. Null once the
   * runtime reports the loaded session.
   */
  switchingToSessionFile: string | null
  /**
   * The local session file a remote chat replaced, so leaving it can come back.
   *
   * `openRemoteSession` nulls `sessionState` and binds the view to a room, which
   * discards the ONLY record of which local chat was on screen. Returning to a
   * local project then had nothing to switch to: it cleared the relay binding and
   * left the remote transcript displayed under a local tab. Null while a local
   * chat is on screen.
   */
  localSessionBeforeRemote: string | null
  /**
   * How much of the remote transcript the other machine actually sent.
   *
   * `null` for a local chat. The Pi reports whether it truncated, but never how
   * many events it had in total, so the counter in the transcript header can
   * only promise `1 / N+` when `truncated` is true rather than invent a total.
   */
  remoteHistory: { shown: number; truncated: boolean } | null
  /** Writes the queue so a restart resumes it; called after every change. */
  persistSendQueues: () => void
  /** Loads what a previous run left pending. */
  restoreSendQueues: () => Promise<void>
  queuePrompt: (key: string, text: string, attachments: ComposerAttachment[]) => void
  removeQueuedPrompt: (key: string, promptId: string) => void
  /** Send one queued message at once: into the running turn, or as a new prompt when idle. */
  sendQueuedPromptNow: (key: string, promptId: string) => Promise<void>
  // Set by the diff shortcuts; the diff viewer or Git actions consume and clear it.
  diffShortcutRequest: 'review' | 'commitPush' | null
  // A prompt queued for insertion into the chat input. The nonce lets the
  // chat input re-apply the same text on repeated inserts. Attachments are
  // staged beside the text (a Browser pane pick); nothing is sent.
  pendingInsert: { text: string; nonce: number; replace?: boolean; attachments?: ComposerAttachment[] } | null
  // Set when a session opens; the chat input takes focus once it can, unless
  // the user leaves chat or focuses something else first.
  composerFocusRequested: boolean
  // Whether the model picker is open. Kept here, not in the picker, because
  // opening it can start the runtime, which remounts the composer.
  modelPickerOpen: boolean
  // Body text captured (e.g. from a message) to seed a new note in the Notes
  // panel. Non-null opens the panel's New Note form pre-filled.
  noteDraft: string | null

  // Update check (GitHub releases). Set when a newer version is available.
  updateInfo: UpdateCheckResult | null
  /**
   * Whether the binary on disk is behind the repo it was built from.
   *
   * Null until a check answers. Only meaningful for a source build: a release
   * build is described by `updateInfo` instead, because its version moves when a
   * release is published. `behind === null` means the check could not answer, and
   * is kept distinct from 0 so an unknown never reads as "current".
   */
  commitInfo: CommitCheckResult | null
  /** Dismissed the "your build is behind" banner for this result. */
  commitDismissed: boolean
  updateDismissed: boolean

  // Git check. Dismiss is memory-only, so it lasts until the next app start.
  gitAvailability: GitAvailability | null
  gitBannerDismissed: boolean
  gitCheckRunning: boolean

  // Cross-session lineage tree
  lineage: LineageNode[]
}

interface AppActions {
  // Pi lifecycle
  startPi: (options?: Record<string, unknown>) => Promise<void>
  /**
   * Show the session a start would continue for the active project: its
   * bound runtime's session or, with "Resume Last Session" on, its newest
   * session. Resolves true when a session was opened; false leaves the empty
   * new-session view, which every start then honors.
   */
  openLastSession: () => Promise<boolean>
  stopPi: () => Promise<void>
  restartPi: (options?: Record<string, unknown>) => Promise<void>
  /** Restart (or start) the active engine so it loads packages/models changed on disk. */
  restartEngine: () => Promise<void>
  /** Live phase of that restart, so the Packages page is not silent about it. */
  packageRestarting: boolean
  /**
   * Bring every live session to the saved permission mode. A session that is
   * idle restarts at once; one in the middle of a turn keeps running with its
   * old tool set until the user restarts it (see the chat panel notice).
   */
  applyPermissionModeToSessions: () => Promise<void>
  // Messages
  addMessage: (message: DisplayMessage) => void
  setMessages: (messages: DisplayMessage[]) => void
  /**
   * Tears down the chat context. `leaving` names the chat being left when the
   * caller has already cleared `sessionState` (the switch paths do, so the
   * destination can be keyed from the first frame); omit it otherwise.
   */
  clearMessages: (leaving?: string | null) => void
  recordPrompt: (text: string) => void

  // Prompts
  sendPrompt: (message: string, options?: { images?: PromptImage[]; attachments?: DisplayAttachment[] }) => Promise<void>
  sendSteer: (message: string) => Promise<void>
  sendFollowUp: (message: string) => Promise<void>
  runCouncil: (request: string) => Promise<void>
  approveCouncilPlan: () => Promise<void>
  reviseCouncilPlan: (feedback: string) => Promise<void>
  cancelCouncil: () => void
  abort: () => Promise<void>
  confirmSessionChange: (action: SessionChangeAction) => Promise<boolean>

  // Session
  createNewSession: (options?: { ownWorktree?: boolean }) => Promise<void>
  launchTask: (options: SessionLaunchTaskOptions) => Promise<boolean>
  closeSessionTab: (runtimeId: string) => Promise<void>
  switchSession: (path: string, projectPath?: string) => Promise<void>
  /**
   * Activate a specific runtime by id without a session path (Quick Chat
   * "Open in Main" on a file-less tab). Runs the same dirty-editor and
   * streaming-turn confirms as any other session change.
   */
  activateRuntime: (workspaceId: string, runtimeId: string) => Promise<boolean>
  /**
   * Open a session row from any surface (sidebar, session panel, quick
   * switcher): auto-switches or creates the owning workspace first, then
   * switches to the session and shows Chat. The previous session runtime keeps
   * running in the background while the new one hydrates.
   */
  openSessionItem: (session: SessionListItem) => Promise<void>
  reloadActiveSession: (options?: { refreshList?: boolean }) => Promise<void>
  refreshSessionState: () => Promise<void>
  refreshSubagentTasks: () => Promise<void>
  selectSubagentTask: (id: string | null) => void
  setSubagentTaskStatus: (id: string, status: SubagentTaskStatus) => void
  refreshSessionStats: () => Promise<void>
  refreshSessionList: () => Promise<void>
  /** Appends the paired Pi's sessions to the list; no-op when unpaired. */
  refreshRemoteSessions: () => Promise<void>
  /** Opens a session on another machine into the ordinary chat view. */
  openRemoteSession: (ref: RemoteSessionRef) => Promise<void>
  /** True when the chat is currently showing a remote session. */
  activeRemoteRef: RemoteSessionRef | null
  /** Applies one live frame from the paired Pi to the open chat. */
  handleRelayFrame: (event: RelayFrameEvent) => void
  setSessionName: (name: string) => Promise<void>
  loadForkMessages: () => Promise<void>
  /**
   * True once the session continues from just before the entry. False when
   * the user or an extension cancelled it, or, with the reason in the chat,
   * when the agent refused it.
   */
  forkFrom: (entryId: string) => Promise<boolean>
  /**
   * Branch from here: continue the session from just before the sent user
   * message `messageId`, the same fork as the Timeline makes. False, with the
   * reason in the chat, when the session could not branch there.
   */
  branchFromMessage: (messageId: string) => Promise<boolean>
  /**
   * Replace a sent user message: continue the session from just before it
   * (the same fork as Branch from here), then send `text`. False, with the
   * reason in the chat, when the message could not be replaced.
   */
  editAndResend: (messageId: string, text: string) => Promise<boolean>
  cloneBranch: () => Promise<void>

  // Model
  setModel: (provider: string, modelId: string) => Promise<boolean>
  saveDefaultModel: (provider: string, modelId: string) => Promise<void>
  cycleModel: () => Promise<void>
  listModels: () => Promise<ModelInfo[]>

  // Thinking
  setThinkingLevel: (level: string) => Promise<boolean>
  cycleThinkingLevel: () => Promise<void>

  // Context compaction
  compactContext: () => Promise<void>

  // UI
  setCurrentView: (view: AppState['currentView']) => void
  setSessionsScope: (scope: 'all' | 'current') => void
  setWorkflowPanelOpen: (open: boolean) => void
  openWorkflowRunsForSession: (sessionId: string) => void
  openWorkflowRunsForWorkspace: (workspaceId: string | null) => void
  refreshWorkflowRuns: () => Promise<void>
  requestChatScrollToBottom: () => void
  // Resolves false when a dirty-editor discard was declined (only a panel
  // that hides the preview asks).
  setChatSidePanel: (panel: ChatSidePanel | null) => Promise<boolean>
  toggleSidebar: () => void
  toggleTerminal: () => void
  // Show the editor slot of a workspace's terminal panel in the chat view.
  showEditorTerminal: (workspaceId: string) => void
  // The terminal editor exited: drop its slot and show the shell again.
  closeEditorTerminal: (workspaceId: string) => void
  setShownTerminalSlot: (workspaceId: string, slot: TerminalSlot) => void
  toggleReview: () => void
  loadSettings: () => Promise<void>
  setSettingsDraft: (patch: Partial<AppSettings>) => void
  clearSettingsDraft: () => void
  setPermissionRulesDraft: (scope: PermissionRulesScope, rules: PermissionRule[] | null) => void
  setPermissionMode: (mode: PermissionMode) => Promise<void>
  toggleSessionGroupCollapsed: (projectPath: string) => Promise<void>
  // Remember the last Browser pane page of a workspace (http/https only).
  saveBrowserPaneUrl: (workspacePath: string, url: string) => Promise<void>
  updateSkillGroups: (change: (groups: SkillGroup[]) => SkillGroup[]) => Promise<void>
  saveSidebarWidth: (width: number) => Promise<void>
  loadCommands: () => Promise<void>

  // Events
  handlePiEvent: (event: PiRpcEvent) => void
  handlePendingPromptCounts: (counts: PendingPromptCounts) => void
  handleWorkspaceActivity: (map: WorkspaceActivityMap) => void
  handleSessionRuntime: (runtime: SessionRuntimeInfo) => void
  /**
   * Boot/reload recovery: the dialog slot and the counts are renderer memory
   * only, while main keeps every held prompt. Pulls the counts snapshot and
   * asks main to re-broadcast the active workspace's dialog. Never rejects.
   */
  recoverPendingPrompts: () => Promise<void>

  // Extension UI
  respondExtensionUi: (id: string, response: Record<string, unknown>) => void
  /**
   * Submits a whole pi-ask flow in one response.
   *
   * pi-ask resolves a flow only when every question is answered, so this is the
   * path that must be used for anything the degraded single-select cannot
   * express: several questions, multi-select, or previews. Answers use
   * pi-ask's own camelCase keys because the Pi forwards them unchanged.
   */
  /** Runs a typed action on the paired Pi, reporting failures in the chat. */
  runRemoteAction: (name: RelayActionName, payload?: { provider?: string; modelId?: string; level?: string }) => Promise<void>
  /** The paired Pi model catalog, or an empty list when it cannot be fetched. */
  listRemoteModels: () => Promise<WireModel[]>
  respondAskFlow: (
    id: string,
    answers: Record<string, { values?: string[]; customText?: string; note?: string; optionNotes?: Record<string, string> }>,
    mode?: 'submit' | 'elaborate',
  ) => void
  /** Cancels a whole pi-ask flow, which pi-ask records as an explicit refusal. */
  cancelAskFlow: (id: string) => void
  dismissExtensionUi: () => void
  dismissExtensionNotify: () => void

  // App confirmation dialog (promise-based; resolves true on confirm)
  requestConfirm: (options: ConfirmOptions) => Promise<boolean>
  // The same dialog with a third button (options.alternativeLabel).
  requestChoice: (options: ConfirmOptions) => Promise<ConfirmChoice>
  // true = confirm, false = cancel, 'alternative' = the third button.
  resolveConfirm: (answer: boolean | 'alternative') => void

  // Shows the one-time "this workspace has its own permission rules" notice
  // and records the acknowledgment in settings.
  maybeWarnWorkspacePermissionRules: () => Promise<void>

  // Workspaces
  loadWorkspaces: () => Promise<void>
  reorderProjectTab: (sourceId: string, targetId: string, placement: 'before' | 'after') => void
  createWorkspace: (name: string, path: string) => Promise<void>
  /** Create a clean Git worktree and start it as a new independent tab. */
  createWorktreeTab: () => Promise<void>
  /**
   * Open a linked task from a repo set as a new tab and switch to it. Resolves
   * false when the editor discard was declined; rejects when the task failed
   * to start, so the dialog can show why.
   */
  createLinkedTaskTab: (options: LinkedTaskOptions) => Promise<boolean>
  /** Pick a folder and add its repository to the active linked task. */
  addRepoToLinkedTask: () => Promise<void>
  /**
   * Open a folder as a workspace (create if needed, switch into it, show Chat).
   * Used by File → Open Project and by drag-dropping a folder onto the window.
   * Resolves false if the editor discard was declined or the switch failed.
   */
  openFolderAsWorkspace: (folderPath: string) => Promise<boolean>
  /**
   * Resolves false when the editor discard was declined or the switch failed.
   * Workspace tabs keep their Pi processes running in the background.
   * Never spawns a process. awaitingSession: a switchSession follows
   * immediately — hold the loading state instead of flashing the empty
   * new-session view in between.
   */
  activateWorkspace: (workspaceId: string, options?: { awaitingSession?: boolean; skipDirtyConfirm?: boolean }) => Promise<boolean>
  removeWorkspace: (workspaceId: string) => Promise<void>
  /**
   * The project tab's close action. Asks whether to remove the project
   * (removeWorkspace) or close only its tab: the project stays in the sidebar,
   * its Pi processes keep running, and activating it shows the tab again.
   */
  closeProjectTab: (workspaceId: string) => Promise<void>
  renameWorkspace: (workspaceId: string, name: string) => Promise<void>
  changeWorkspaceFolder: (workspaceId: string, newPath: string) => Promise<void>

  // Timeline
  addTimelineEvent: (event: TimelineEvent) => void
  clearTimeline: () => void

  // Packages
  loadInstalledPackages: () => Promise<void>
  installPackage: (spec: string) => Promise<void>
  removePackage: (spec: string) => Promise<void>
  updatePackage: (spec: string) => Promise<void>
  updateAllPackages: () => Promise<void>
  cancelPackageUpdate: () => Promise<void>
  /** Fold one progress event from main into the store. */
  applyPackageUpdateProgress: (progress: PackageUpdateProgress) => void
  checkPackageUpdates: () => Promise<void>
  loadCatalog: () => Promise<void>
  clearPackageNotification: () => void

  // Skills
  loadSkills: () => Promise<void>

  // Custom models config
  loadCustomModels: () => Promise<void>
  saveCustomModels: (edited: ModelsConfig) => Promise<{ ok: boolean; errors?: string[] }>
  setCustomModelsEdited: (edited: boolean) => void

  // File preview. Resolves false when a dirty-editor discard was declined and
  // the target was left unchanged.
  setPreviewTarget: (target: PreviewTarget | null) => Promise<boolean>
  setEditorDirty: (dirty: boolean) => void
  // True when the caller may proceed to destroy the editor's unsaved buffer.
  confirmDiscardEditorChanges: () => Promise<boolean>

  // File search
  toggleFileSearch: () => void

  // Session tags
  loadTags: () => Promise<void>
  addSessionTag: (sessionId: string, tag: string) => Promise<void>
  removeSessionTag: (sessionId: string, tag: string) => Promise<void>
  getTagsForSession: (sessionId: string) => string[]
  ensureAutoTags: (sessions: Array<{ sessionId: string; path: string }>) => Promise<void>
  removeAutoTag: (sessionId: string) => Promise<void>

  // Archive / delete
  loadArchivedSessions: () => Promise<void>
  archiveSession: (sessionId: string) => Promise<void>
  unarchiveSession: (sessionId: string) => Promise<void>
  deleteSession: (session: SessionListItem) => Promise<SessionDeleteResult>
  toggleShowArchived: () => void

  // Pinned / unread
  loadPinnedSessions: () => Promise<void>
  pinSession: (sessionId: string) => Promise<void>
  unpinSession: (sessionId: string) => Promise<void>
  loadUnreadSessions: () => Promise<void>
  handleUnreadSessions: (map: UnreadSessionsMap) => void

  // Notes
  loadNotes: () => Promise<void>
  saveNote: (input: NoteInput) => Promise<void>
  updateNote: (id: string, patch: NoteUpdate) => Promise<void>
  deleteNote: (id: string) => Promise<void>
  insertPrompt: (text: string, replace?: boolean) => void
  clearPendingInsert: () => void
  // Stage a Browser pane pick in the composer of `workspaceId`. False (and
  // nothing staged) when that workspace is no longer the active one.
  stagePickedAttachments: (workspaceId: string, attachments: ComposerAttachment[]) => boolean
  setNotePickerOpen: (open: boolean) => void
  /** Collapse or expand every thinking block in the conversation at once. */
  toggleAllThinking: () => void
  setCommandPalette: (open: boolean) => void
  setTaskLauncherOpen: (open: boolean) => void
  setLinkedTaskDialog: (view: LinkedTaskDialogView | null) => void
  requestModelSelectorOpen: () => void
  startNoteFromText: (text: string) => void
  clearNoteDraft: () => void

  // Update check
  checkForUpdates: () => Promise<void>
  dismissUpdate: () => void
  dismissCommitUpdate: () => void

  // Git check
  loadGitAvailability: () => Promise<void>
  recheckGitAvailability: () => Promise<void>
  dismissGitBanner: () => void

  // Lineage
  loadLineage: () => Promise<void>
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

let messageCounter = 0
function generateId(): string {
  return `msg-${Date.now()}-${++messageCounter}`
}

/**
 * Waits briefly for the engine to answer with a command catalog.
 *
 * True once it does. False after the last attempt, so a genuinely command-less
 * engine costs a short delay once rather than a permanent retry.
 */
const COMMAND_CATALOG_RETRY_MS = 700
const COMMAND_CATALOG_ATTEMPTS = 6
async function retryCommandCatalog(): Promise<boolean> {
  for (let attempt = 0; attempt < COMMAND_CATALOG_ATTEMPTS; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, COMMAND_CATALOG_RETRY_MS))
    try {
      const listing = await window.piDesktop.piCommands.list()
      if (Array.isArray(listing) && listing.length > 0) return true
    } catch {
      // Keep waiting: a refused call means the engine is not up yet, which is the
      // condition this retry exists for.
    }
  }
  return false
}

/** Real time and ids for the shared, pure stream assembly. */
const chatClock: ChatStreamClock = { now: () => Date.now(), generateId }

/** A session registry map without one session's entry (a new object). */
function withoutSession(map: Record<string, number>, sessionId: string): Record<string, number> {
  const next = { ...map }
  delete next[sessionId]
  return next
}


// Navigation invalidates all session I/O. History and state requests also
// have their own sequence so overlapping loads of one session cannot rewind it.
/**
 * Pi events that still apply while a remote session is on screen.
 *
 * These describe the local runtime rather than turn content: the status of this
 * machine's Pi, the name of the session, and a config change. Everything else is
 * transcript for a conversation the user is not looking at, so it must not drive
 * the shared streaming state.
 */
const REMOTE_SAFE_EVENTS: ReadonlySet<string> = new Set([
  'status_change',
  'session_info_changed',
  'session_info_update',
  'config_update',
  'available_commands_update',
])

let sessionLoadGeneration = 0
let historyLoadId = 0

/**
 * Transcripts of sessions this app has already loaded, so cycling tabs does not
 * refetch a conversation the Pi has not changed.
 *
 * Cache entries are dropped when the session is written to (see
 * invalidateSessionTranscript), so a cached entry can only be stale for a
 * session whose Pi produced turns while it was off screen — which the live event
 * stream covers for the session in view and cannot cover for one it is not.
 * Bounded so a long run of distinct sessions does not keep every transcript.
 */
const MAX_CACHED_TRANSCRIPTS = 16
/**
 * Ceiling on the whole cache, in characters of retained message text.
 *
 * A count alone does not bound memory: a transcript is up to 150 messages with
 * every text/tool blob capped at 80k characters, so one entry can be over ten
 * megabytes of live JS strings and heap objects. Sixteen of those is more than
 * the renderer should hold for a convenience cache, and the eviction the count
 * alone allowed would surface as a GC stall on a tab switch rather than as a
 * miss. Chars are a cheap proxy: they are what dominates the retained size.
 */
const MAX_CACHED_CHARS = 48_000_000
interface CachedTranscript {
  messages: DisplayMessage[]
  /** Message count the Pi reported; a mismatch means the cache is behind. */
  total: number
  /** Rough retained size, so the budget above can be enforced on insert. */
  chars: number
  /**
   * A turn ran in this session after the entry was filled.
   *
   * The entry is still worth painting -- it is the conversation the user left,
   * and painting it is instant where refetching is a 10 MB round trip behind a
   * spinner. It just can no longer be trusted as current, so the switch path
   * repaints it and then refetches to reconcile, instead of taking the
   * skip-the-fetch shortcut. Deleting the entry instead (what this used to do)
   * made every session that had run a turn cold again, which is most of them.
   */
  stale?: boolean
}
const transcriptCache = new Map<string, CachedTranscript>()
// Session files are compared through the same folding the rest of the app uses,
// so a path reported with different casing still hits its own entry on Windows.
const transcriptKey = (sessionPath: string): string => pathGroupKey(sessionPath)

/**
 * Prefix of the keys under which a remote chat's transcript is retained.
 *
 * It is the same string main uses for a remote row's `path`
 * (`remote://<peer>/<roomId>`), which is what lets a room be pruned against the
 * roster without a second field to keep in step.
 */
const REMOTE_TRANSCRIPT_PREFIX = 'remote://'

/** The cache key for a remote room's transcript; mirrors main's row path. */
const remoteTranscriptKey = (ref: RemoteSessionRef): string => `${REMOTE_TRANSCRIPT_PREFIX}${ref.peer}/${ref.roomId}`

/** Retained text of one message: bodies, reasoning and tool payloads. */
function messageChars(message: DisplayMessage): number {
  let chars = message.content.length + (message.thinking?.length ?? 0)
  for (const call of message.toolCalls ?? []) {
    chars += call.arguments.length + (call.result?.length ?? 0)
  }
  return chars
}

function cacheTranscript(sessionPath: string, entry: CachedTranscript): void {
  const key = transcriptKey(sessionPath)
  // Re-inserting moves the key to the end, making eviction least-recently-used.
  transcriptCache.delete(key)
  transcriptCache.set(key, entry)
  let total = 0
  for (const cached of transcriptCache.values()) total += cached.chars
  while (transcriptCache.size > MAX_CACHED_TRANSCRIPTS || (total > MAX_CACHED_CHARS && transcriptCache.size > 1)) {
    const oldest = transcriptCache.keys().next()
    if (oldest.done) break
    const evicted = transcriptCache.get(oldest.value)
    transcriptCache.delete(oldest.value)
    total -= evicted?.chars ?? 0
  }
}

function invalidateSessionTranscript(sessionPath: string | null | undefined): void {
  if (sessionPath) transcriptCache.delete(transcriptKey(sessionPath))
}

/**
 * Keep a session's transcript for painting, but stop trusting it as current.
 *
 * Called when a turn ends in that session: the entry still shows the
 * conversation as of the last paint, which is what makes cycling back instant,
 * and the switch path refetches because `stale` rules out the shortcut.
 */
function markTranscriptStale(sessionPath: string | null | undefined): void {
  if (!sessionPath) return
  const entry = transcriptCache.get(transcriptKey(sessionPath))
  if (entry) entry.stale = true
}

/**
 * Record the transcript on screen as the session's latest known state.
 *
 * The cache used to be written only by a completed fetch, so everything the
 * view committed afterwards -- the answer that arrived, its thinking, the tool
 * results that settled -- was missing from the copy painted on the way back.
 * Switching away and back therefore showed a conversation that stopped short of
 * what had already been read.
 *
 * Only an existing entry is refreshed. A transcript that was never fetched has
 * no Pi-reported total to validate against, and inventing one from the UI's
 * message count would let the probe accept a truncated view as current. Such a
 * session keeps its original behaviour: a fetch, then an entry.
 *
 * The entry is left stale on purpose. The live view is current as far as this
 * window knows, but the Pi may already hold more (a background turn, a
 * compaction notice), so the switch must still revalidate -- it just no longer
 * has to wait to show something truthful.
 */
function rememberLiveTranscript(sessionPath: string | null | undefined, messages: DisplayMessage[]): void {
  if (!sessionPath || messages.length === 0) return
  const entry = transcriptCache.get(transcriptKey(sessionPath))
  if (!entry) return
  entry.messages = messages
  entry.chars = messages.reduce((sum, message) => sum + messageChars(message), 0)
  entry.stale = true
}

/**
 * The turn a chat was still writing when it was left.
 *
 * A committed message is in `messages` and so survives a switch, but a turn in
 * flight is not: its text lives only in the three streaming slots, which every
 * switch path resets. Coming back therefore showed the transcript *minus* the
 * paragraph that was half written on screen a moment ago -- and the refetch
 * cannot supply it either, because Pi only stores a message once it is whole.
 *
 * Captured at the one place every leave path funnels through (`clearMessages`),
 * so no switch can forget it, and restored by the switch that reopens the chat.
 */
interface CapturedTurn {
  content: string
  thinking: string
  toolCalls: Map<string, StreamingToolCall>
  capturedAt: number
}
/**
 * Bounded and expiring: a chat left mid-turn and never returned to must not pin
 * a half-written answer for the life of the process. The TTL is generous because
 * the capture is small and the cost of missing it is the bug above.
 */
const liveTurns = new Map<string, CapturedTurn>()
const MAX_LIVE_TURNS = 16
const LIVE_TURN_TTL_MS = 10 * 60 * 1000

/** Record the streaming slots of the chat being left, if it was mid-turn. */
function captureLiveTurn(
  sessionPath: string | null | undefined,
  state: Pick<AppState, 'isStreaming' | 'streamingContent' | 'streamingThinking' | 'streamingToolCalls'>
): void {
  if (!sessionPath) return
  const key = transcriptKey(sessionPath)
  const { streamingContent, streamingThinking, streamingToolCalls } = state
  // Nothing written yet (a turn that has only started) is not worth showing, and
  // an empty capture must not overwrite one that did write something.
  if (!state.isStreaming || (streamingContent === '' && streamingThinking === '' && streamingToolCalls.size === 0)) {
    liveTurns.delete(key)
    return
  }
  liveTurns.delete(key)
  liveTurns.set(key, {
    content: streamingContent,
    thinking: streamingThinking,
    toolCalls: new Map(streamingToolCalls),
    capturedAt: Date.now(),
  })
  while (liveTurns.size > MAX_LIVE_TURNS) {
    const oldest = liveTurns.keys().next()
    if (oldest.done) break
    liveTurns.delete(oldest.value)
  }
}

/**
 * The turn captured for a session when it was left, if it is still worth
 * showing.
 *
 * A runtime snapshot that says the session is not working is authoritative: the
 * turn ended while the chat was away, its answer is in the session file, and the
 * refetch this switch already started will bring it. Restoring a captured
 * fragment then would show a half paragraph above the finished one, so the
 * capture is dropped instead.
 */
function restoreLiveTurn(
  sessionPath: string | null | undefined,
  runtimes: Record<string, SessionRuntimeInfo>
): CapturedTurn | undefined {
  if (!sessionPath) return undefined
  const key = transcriptKey(sessionPath)
  const captured = liveTurns.get(key)
  if (!captured) return undefined
  if (Date.now() - captured.capturedAt > LIVE_TURN_TTL_MS) {
    liveTurns.delete(key)
    return undefined
  }
  const runtime = Object.values(runtimes).find(
    (candidate) => candidate.sessionPath && pathsEqual(candidate.sessionPath, sessionPath)
  )
  if (runtime && runtime.activity !== 'working' && runtime.activity !== 'needs-approval') {
    liveTurns.delete(key)
    return undefined
  }
  return captured
}

/** Forget a captured turn: its answer has been committed or the chat was reset. */
function forgetLiveTurn(sessionPath: string | null | undefined): void {
  if (sessionPath) liveTurns.delete(transcriptKey(sessionPath))
}

/**
 * The cached transcript for a session, or undefined when it holds nothing worth
 * painting.
 *
 * Read out of the module without disturbing LRU order: a lookup is not a use,
 * and a session the user merely switched past should not outlive one they read.
 *
 * An entry with no messages is treated as absent. Some loads legitimately end
 * with none (a header-only session), and those entries must not be painted —
 * they would blank the chat they were meant to fill.
 */
function cachedMessagesFor(sessionPath: string | null | undefined): DisplayMessage[] | undefined {
  if (!sessionPath) return undefined
  const entry = transcriptCache.get(transcriptKey(sessionPath))
  if (!entry || entry.messages.length === 0) return undefined
  return entry.messages
}

/**
 * Put a cached transcript on screen before its session is revalidated.
 *
 * Every switch path used to repeat this four-line dance inline, and each one
 * had to remember to guard on the transcript being empty first. Two paths
 * forgot, so they showed a spinner while holding the very messages they were
 * waiting for. One helper, one rule: only fill an empty chat, never replace a
 * transcript the user can already see.
 *
 * `sessionPath` is the target being opened — not the session being left, whose
 * file is already gone from the store by the time most switches ask.
 *
 * A remote destination is skipped: its rows carry a placeholder message count
 * and a ref rather than a real path, so a cache entry under that key could
 * never be validated anyway.
 *
 * Returns whether anything was painted, so a caller that owes the composer a
 * target can record it only when there is a chat to attribute it to.
 */
function paintCachedTranscript(
  sessionPath: string | null | undefined,
  remote: RemoteSessionRef | null,
  set: (partial: Partial<AppState>) => void,
  messages: DisplayMessage[]
): boolean {
  if (remote || messages.length > 0) return false
  const cached = cachedMessagesFor(sessionPath)
  if (!cached) return false
  set({ messages: cached, promptHistory: promptHistoryFrom(cached) })
  return true
}

/**
 * Put the turn a chat was still writing back on screen when it is reopened.
 *
 * The captured text is not a message: it is the half-written paragraph that sat
 * under the last committed one, and it belongs in the streaming slots so the
 * same bubble renders it and the deltas that arrive next continue from its end.
 * Restoring it as a fake message instead would survive the real answer's commit
 * as a duplicate.
 *
 * Only a chat that is still working gets it back. The runtime snapshot is read
 * here rather than trusted from the capture, because a turn can end while the
 * chat is closed -- and then the answer is already in the session, so the
 * refetch this switch started will render it properly.
 */
/**
 * Paint a session's transcript from its file, so a chat whose agent is still
 * starting shows the conversation instead of a spinner.
 *
 * The file is read in one IPC call and parsed through the same chunked path the
 * agent's answer takes, so both sources produce identical messages. Nothing is
 * cached here: the cache is keyed to a count the agent reported, and an entry
 * invented from a file read would look current to the skip-the-fetch probe.
 *
 * Returns true when a transcript was painted.
 */
async function paintFromSessionFile(
  set: ZustandSet,
  get: StoreGet,
  sessionPath: string
): Promise<boolean> {
  const gen = sessionLoadGeneration
  const workspaceId = get().activeWorkspace?.id
  const painted = get().messages.length
  // Only fill an empty chat. When something is already on screen it is either a
  // cached transcript or a live turn, and either is newer than or equal to the
  // file; replacing it mid-read is how a scroll position gets thrown away.
  if (painted > 0) return false
  let raw: unknown
  try {
    raw = await window.piDesktop.session.getFileMessages(sessionPath)
  } catch {
    return false
  }
  if (!Array.isArray(raw) || raw.length === 0) return false
  // The chat the read was for can have been left in the meantime.
  if (gen !== sessionLoadGeneration || workspaceId !== get().activeWorkspace?.id) return false
  if (get().messages.length > 0) return false
  const messages = await parseMessagesChunked(raw, gen)
  if (messages === null || gen !== sessionLoadGeneration) return false
  if (get().messages.length > 0) return false
  set({
    messages,
    sessionLoading: false,
    todoState: todoFromMessages(messages),
    promptHistory: promptHistoryFrom(messages),
    activeChatKey: localQueueKey(sessionPath, get().activeSessionRuntimeId),
  })
  return true
}

function restoreLiveTurnInto(
  sessionPath: string | null | undefined,
  runtimes: Record<string, SessionRuntimeInfo>,
  set: (partial: Partial<AppState>) => void
): boolean {
  const captured = restoreLiveTurn(sessionPath, runtimes)
  if (!captured) return false
  set({
    isStreaming: true,
    reattachedMidTurn: false,
    streamingContent: captured.content,
    streamingThinking: captured.thinking,
    streamingToolCalls: captured.toolCalls,
  })
  return true
}
let sessionStateRequestId = 0
let historyLoadingRuntime: string | null = null
// Activation intents have their own sequence: a declined or superseded request
// must not invalidate the retained chat's session I/O, which is what
// sessionLoadGeneration guards. Last activation intent wins.
let activationIntentGeneration = 0
// compaction_start events of the active chat, so compactContext can tell a
// command the engine refused (no start, so no end notice either) from one
// whose outcome the compaction_end notice reports.
let compactionStarts = 0

/**
 * Texts of prompts this GUI just sent to Pi, awaiting their echo on the RPC
 * event stream. Pi emits a `message_start` for every user message added to
 * the session — both ours and ones injected inside the Pi process by
 * extensions (e.g. pi-nvim's socket bridge). Externally injected prompts must
 * be rendered from that event or they never appear in the thread; our own
 * prompts must be skipped, since sendPrompt already adds the bubble locally
 * at send time. Entries expire so a prompt whose echo never arrives (send
 * failure, process restart) cannot swallow an identical future external
 * message.
 */
const pendingLocalEchoes: { text: string; sentAt: number }[] = []
const LOCAL_ECHO_TTL_MS = 5 * 60 * 1000
const LOCAL_ECHO_MAX = 50

function recordLocalEcho(text: string): void {
  pendingLocalEchoes.push({ text, sentAt: Date.now() })
  if (pendingLocalEchoes.length > LOCAL_ECHO_MAX) pendingLocalEchoes.shift()
}

/** Consume the oldest pending local echo matching this content, if any. */
function consumeLocalEcho(text: string): boolean {
  const now = Date.now()
  for (let i = pendingLocalEchoes.length - 1; i >= 0; i--) {
    if (now - pendingLocalEchoes[i].sentAt > LOCAL_ECHO_TTL_MS) pendingLocalEchoes.splice(i, 1)
  }
  const idx = pendingLocalEchoes.findIndex((entry) => entry.text === text)
  if (idx === -1) return false
  pendingLocalEchoes.splice(idx, 1)
  return true
}

// Latest path requested for switch — rapid clicks only run the final one.
let pendingSwitchPath: string | null = null
let switchCoalesceTimer: ReturnType<typeof setTimeout> | null = null
/** Resolve for the in-flight coalesce wait — invoked immediately when superseded. */
let switchCoalesceResolve: (() => void) | null = null
// Only one get_messages/switch pipeline at a time (Pi + IPC can't keep up).
let switchPipeline: Promise<void> = Promise.resolve()
// The last-session lookup a start must wait for, so a send or a model-picker
// open during the lookup joins the resumed session instead of racing it.
let pendingLastSessionOpen: Promise<boolean> | null = null
/**
 * Sessions this app has already considered continuing, so a resumption is sent
 * at most once per session per app run. Keyed by session id because opening the
 * same session again (a start, a workspace switch) must not re-send the prompt.
 */
const resumedTurnsHandled = new Set<string>()
/**
 * Resumed sessions waiting for the open to finish before they are continued.
 *
 * Queued rather than run inline because the continuation sends a prompt, and a
 * prompt starts the agent, and starting waits for `pendingLastSessionOpen` — which
 * is the very promise the inline call would be running inside.
 */
const resumedTurnCandidates: { sessionPath: string; workspaceId: string }[] = []

// Attach backfills ride the same pipeline as session switches so their
// get_messages can never run concurrently with a switch's (each response is a
// multi-MB IPC clone, and an agent_end landing inside a switch's coalesce
// window would otherwise race it). Generation checks inside
// reloadActiveSession still drop a backfill a newer switch superseded.
function enqueueAttachBackfill(get: () => AppState & AppActions): Promise<void> {
  const gen = sessionLoadGeneration
  const workspaceId = get().activeWorkspace?.id
  const runtimeId = get().activeSessionRuntimeId
  const load = async (): Promise<void> => {
    if (gen !== sessionLoadGeneration || workspaceId !== get().activeWorkspace?.id || runtimeId !== get().activeSessionRuntimeId) return
    if (get().isStreaming) {
      useAppStore.setState({ reattachedMidTurn: true })
      return
    }
    await get().reloadActiveSession({ refreshList: false })
  }
  switchPipeline = switchPipeline.then(load, load)
  return switchPipeline
}

/**
 * A check that an async step still serves the chat it started in: no session
 * load or workspace switch happened since. Main answers for the workspace
 * active when the call went out, so a stale answer must not land on another.
 */
function captureChatScope(get: () => AppState & AppActions): () => boolean {
  const gen = sessionLoadGeneration
  const workspaceId = get().activeWorkspace?.id
  return () => gen === sessionLoadGeneration && workspaceId === get().activeWorkspace?.id
}

/**
 * Agent runs the chat on screen saw start. A prompt reads it before it is sent,
 * so its answer can tell whether a run followed it.
 */
let agentRunStarts = 0

/**
 * The prompt this window sent last: the chat it went to (its
 * sessionLoadGeneration) and agentRunStarts when it went out. A prompt_result
 * settles that prompt only while no turn has started since, because OMP
 * reports a turn's prompt after the turn's own agent_end: a late report for an
 * earlier prompt must not end a newer turn.
 */
let latestPrompt: { generation: number; runsAtSend: number } | null = null

/**
 * Continues the sessions a finished `openLastSession` queued.
 *
 * Runs after `pendingLastSessionOpen` has been cleared, so the prompt these send
 * can start the agent without waiting on the open that queued them.
 */
async function flushResumedTurnCandidates(get: () => AppState & AppActions): Promise<void> {
  const pending = resumedTurnCandidates.splice(0, resumedTurnCandidates.length)
  for (const candidate of pending) await continueInterruptedTurn(candidate.sessionPath, candidate.workspaceId, get)
}

/**
 * Reopens the chats a previous run left working that the restore did not.
 *
 * Continuation was offered only to the chat the app restored, so a quit with
 * three chats mid-turn continued at most one and nothing ever asked about the
 * rest — the "it does not fire on reboot" report. These are opened as tabs so
 * each one's claim is asked about by the same path a restored chat uses; focus
 * stays on the first chat, because reopening should not rewrite what the user
 * was looking at.
 */
export async function openOtherInterruptedChats(get: () => AppState & AppActions): Promise<void> {
  let interrupted: string[]
  try {
    interrupted = await window.piDesktop.session.interruptedChats()
  } catch (err) {
    console.warn('[continuation] could not list the interrupted chats', err)
    return
  }
  if (interrupted.length === 0) return

  const focus = get()
  const focusWorkspaceId = focus.activeWorkspace?.id
  const focusSession = focus.sessionState?.sessionFile ?? null

  for (const sessionPath of interrupted) {
    // The restored chat has already been offered its claim.
    if (focusSession && pathsEqual(sessionPath, focusSession)) continue
    const row = get().sessionList.find((item) => !item.remote && pathsEqual(item.path, sessionPath))
    if (!row) {
      // A chat whose workspace no longer exists cannot be reopened. Its claim is
      // left alone rather than spent, so a later start with the project
      // reattached can still continue it.
      console.info('[continuation] no workspace row for an interrupted chat', sessionPath)
      continue
    }
    try {
      await get().openSessionItem(row)
    } catch (err) {
      console.warn('[continuation] could not reopen an interrupted chat', sessionPath, err)
    }
  }

  // Put the user back where they were. Reopening is recovery, not navigation,
  // so the chat on screen must be the one that was on screen before. Done by
  // walking back through the same actions the reopen used, because a fresh
  // switchSession would reload a transcript that is already cached.
  if (!focusWorkspaceId || get().activeWorkspace?.id === focusWorkspaceId) return
  await get().activateWorkspace(focusWorkspaceId, { awaitingSession: true, skipDirtyConfirm: true })
  if (focusSession) {
    const projectPath = get().activeWorkspace?.path
    await get().switchSession(focusSession, projectPath)
    get().setCurrentView('chat')
  }
}

/**
 * How long to wait for the resumed session to report a model before giving up.
 *
 * A restored session reports no model until the engine has loaded it, and a
 * prompt sent before that point can be refused. Bounded so a model that never
 * arrives leaves the user with their session rather than a pending send.
 */
export const CONTINUATION_READY_TIMEOUT_MS = 30_000

/** How often the continuation path re-checks whether the resumed session is ready. */
const CONTINUATION_POLL_INTERVAL_MS = 250

/**
 * Resolves once the active session reports a model, or after `timeoutMs`.
 *
 * Returns whether it actually became ready, so the caller can decide between
 * sending and telling the user why nothing was sent.
 */
async function waitForSessionReady(
  get: () => AppState & AppActions,
  isStillCurrent: () => boolean,
  timeoutMs: number = CONTINUATION_READY_TIMEOUT_MS,
): Promise<boolean> {
  const started = Date.now()
  for (;;) {
    if (!isStillCurrent()) return false
    if (get().sessionState?.model) return true
    if (Date.now() - started >= timeoutMs) return false
    await new Promise((resolve) => setTimeout(resolve, CONTINUATION_POLL_INTERVAL_MS))
  }
}

/**
 * Whether the chat on screen is the one a continuation was decided for.
 *
 * Session identity, not workspace identity: two sessions in one workspace are
 * still two chats. Compared against sessionState.sessionFile, which is the file the
 * runtime reports for the session it has loaded — so a start that has not loaded
 * yet reads as "not the same chat" and is retried rather than typed into blindly.
 */
export function isSameSessionShown(
  state: AppState & AppActions,
  sessionPath: string,
  workspaceId: string,
): boolean {
  if (state.activeWorkspace?.id !== workspaceId) return false
  return state.sessionState?.sessionFile === sessionPath
}

/**
 * Offers to carry on a resumed session whose last turn the app's own closing cut
 * short.
 *
 * Three conditions keep this from firing when it should not: the session must
 * have ended mid-turn (main classifies the file, and a turn the user stopped
 * classifies as finished), the setting must be on, and this session must not have
 * been considered already in this app run — opening the same session again, which
 * a start or a workspace switch does, must not send a second prompt.
 *
 * The send is deliberately not awaited against the resumed transcript: the
 * prompt goes through the ordinary `sendPrompt` path, so it renders, streams and
 * errors exactly like one the user typed.
 */
async function continueInterruptedTurn(
  sessionPath: string,
  workspaceId: string,
  get: () => AppState & AppActions,
): Promise<void> {
  if (resumedTurnsHandled.has(sessionPath)) return
  resumedTurnsHandled.add(sessionPath)

  const { settings } = get()
  let reason: InterruptedReason | null
  try {
    reason = await window.piDesktop.session.interruption(sessionPath)
  } catch (err) {
    // Logged rather than swallowed: a failed probe is indistinguishable from a
    // finished turn, so the feature would silently never fire.
    console.warn('[continuation] interruption probe failed', err)
    return
  }
  // The deciding fact is the record the closing app left, not an inference from
  // the file: a turn the app's own quit cut short and one the user stopped both
  // end on an unanswered tool call, so the file alone cannot tell them apart.
  // The reason still gates it, because the file is the authority on whether
  // anything is left to resume.
  let wasMidTurn: boolean
  try {
    wasMidTurn = await window.piDesktop.session.wasMidTurnAtShutdown(sessionPath)
  } catch (err) {
    console.warn('[continuation] could not read the shutdown record', err)
    return
  }
  // Consumed per chat, never wholesale: the first restored chat used to take the
  // whole record, so every other chat the quit interrupted was told it had not
  // been interrupted and silently lost its continuation.
  try {
    await window.piDesktop.session.clearShutdownMarker(sessionPath)
  } catch (err) {
    console.warn('[continuation] could not clear the shutdown claim for this chat', err)
  }
  if (!wasMidTurn) {
    console.info('[continuation] not continued: the previous run did not close mid-turn')
    return
  }
  const prompt = continuationPrompt({
    reason,
    enabled: Boolean(settings?.resumeInterruptedTurn),
    prompt: settings?.resumeInterruptedTurnPrompt,
    alreadyHandled: false,
    wasMidTurnAtShutdown: wasMidTurn,
  })
  // The prompt belongs to the CHAT it was decided for. A workspace is not a
  // chat: starting a new session, or opening another one, keeps the same
  // workspace id, so a workspace check alone types the prompt into whatever
  // session happens to be on screen. That is how a session created moments after
  // start received a continuation meant for the session it replaced.
  if (!prompt) return
  if (!isSameSessionShown(get(), sessionPath, workspaceId)) return

  // Start the agent first, then wait for the restored session to load its model.
  // The order matters: a session reports its model only once the engine is up, so
  // waiting before starting would wait for something the wait itself prevented.
  if (get().piStatus !== 'running') {
    await get().startPi()
  }
  // Wait for THIS session to be the one loaded, not merely for the workspace to
  // be up: the ready flag flips as soon as any session in the workspace reports
  // itself, which is exactly how the wrong chat used to receive the prompt.
  const ready = await waitForSessionReady(get, () => isSameSessionShown(get(), sessionPath, workspaceId))
  if (!ready) {
    get().addMessage({
      id: generateId(),
      role: 'system',
      content: t('store.messages.continueInterruptedTurnNotReady'),
      timestamp: Date.now(),
    })
    return
  }

  // Checked again: starting the agent or waiting for it can change which chat is
  // on screen, and a continuation typed into the wrong session is worse than one
  // that never fired.
  if (!isSameSessionShown(get(), sessionPath, workspaceId)) return

  try {
    await get().sendPrompt(prompt)
  } catch (err) {
    // Surfaced rather than swallowed: a continuation that fails silently is
    // indistinguishable from one that never ran, which is how this went
    // unnoticed once already.
    get().addMessage({
      id: generateId(),
      role: 'system',
      content: t('store.messages.continueInterruptedTurnError', {
        detail: err instanceof Error ? err.message : String(err),
      }),
      timestamp: Date.now(),
    })
  }
}

/** The chat text for a prompt the engine refused, which may come with no reason. */
function refusalText(reason: string): string {
  return t('store.messages.error', { detail: reason || t('store.messages.unknownError') })
}

/**
 * A prompt that ran no agent turn: stop waiting for one. A refused prompt
 * shows the engine's reason. OMP reports one refusal twice, as an error
 * response and as a prompt_result, in either order, so only the signal that
 * still finds the turn open shows it.
 */
function endTurnWithoutAgent(set: ZustandSet, get: () => AppState & AppActions, refusal?: string): void {
  if (refusal !== undefined && get().isStreaming) {
    get().addMessage({ id: generateId(), role: 'system', content: refusalText(refusal), timestamp: Date.now() })
  }
  set(idleTurnState())
  void get().refreshSessionState()
  settleSendQueue(set, get, refusal !== undefined)
}

// ─── Send Queue ─────────────────────────────────────────────────────────────

function activeWorkspaceId(get: () => AppState & AppActions): string {
  return get().activeWorkspace?.id ?? ''
}

/**
 * Hold a chat's queue; a null/empty chat has no queue to hold. An
 * 'ended-off-screen' hold stays: an interruption after it must not let the
 * user's next send release messages older than that send.
 */
function holdSendQueue(set: ZustandSet, key: string | null, hold: SendQueueHold): void {
  if (!key) return
  set((state) => state.heldSendQueues[key] === 'ended-off-screen' || state.heldSendQueues[key] === hold
    ? state
    : { heldSendQueues: { ...state.heldSendQueues, [key]: hold } })
}

/** The user sends again: an interrupted queue may go on after this turn. */
function releaseInterruptedSendQueue(set: ZustandSet, key: string | null): void {
  set((state) => key && state.heldSendQueues[key] === 'interrupted'
    ? { heldSendQueues: withoutChats(state.heldSendQueues, [key]) }
    : state)
}

/**
 * Drops the unsent text of every chat belonging to a project that was removed.
 *
 * A chat's draft key names a session file or a runtime id, neither of which
 * mentions the project, so the project's chats are resolved from the runtimes
 * still registered for it. Without this a late composer save could keep text
 * for a project that no longer exists, which is what the workspace-keyed guard
 * used to prevent.
 */
function withoutProjectDrafts(
  drafts: Record<string, ComposerDraft>,
  removedWorkspaceId: string,
  runtimes: Record<string, SessionRuntimeInfo>,
): Record<string, ComposerDraft> {
  const next = { ...drafts }
  for (const runtime of Object.values(runtimes)) {
    if (runtime.workspaceId !== removedWorkspaceId) continue
    delete next[localQueueKey(runtime.sessionPath, runtime.runtimeId)]
    if (runtime.sessionPath) delete next[localQueueKey(runtime.sessionPath, null)]
  }
  // The project itself is not a chat, but a composer can still save under it
  // while the removal is settling; that entry must not survive.
  delete next[removedWorkspaceId]
  return next
}

/**
 * Drops the queues of every chat belonging to a project that was removed.
 *
 * A project owns several chats and a chat's key names a session file or a relay
 * room, neither of which mentions the project, so the project's chats are
 * resolved from the runtimes that are still registered for it.
 */
function withoutProjectQueues(
  queues: SendQueues,
  removedWorkspaceId: string,
  runtimes: Record<string, SessionRuntimeInfo>,
): SendQueues {
  const doomed = new Set<string>()
  // A runtime names the workspace it belongs to, and a chat's queue key names a
  // session file, so the project's queues are found through the runtimes rather
  // than by matching paths: the workspace is already gone by the time this runs.
  for (const runtime of Object.values(runtimes)) {
    if (runtime.workspaceId === removedWorkspaceId) {
      doomed.add(runtime.runtimeId)
      doomed.add(localQueueKey(runtime.sessionPath, runtime.runtimeId))
      if (runtime.sessionPath) doomed.add(localQueueKey(runtime.sessionPath, null))
    }
  }
  let next = queues
  for (const key of doomed) next = withoutQueue(next, key)
  return next
}

/**
 * The queue key of the chat on screen.
 *
 * Derived from what identifies a chat rather than stored: keeping a copy in
 * state meant it could disagree with the session actually loaded, which is how a
 * queue ended up draining into whichever chat happened to be active.
 */
export function activeQueueKey(state: {
  activeRemoteRef: RemoteSessionRef | null
  sessionState: SessionState | null
  activeSessionRuntimeId: string | null
  activeChatKey: string
}): string {
  if (state.activeRemoteRef) return remoteQueueKey(state.activeRemoteRef)
  if (state.sessionState?.sessionFile) return localQueueKey(state.sessionState.sessionFile, state.activeSessionRuntimeId)
  return state.activeChatKey || state.activeSessionRuntimeId || ''
}

/**
 * A turn is over: send that chat's oldest queued message, unless the turn
 * failed (then hold the queue: the next one would likely fail too) or the queue
 * is already held (the user stopped the turn).
 *
 * `key` names the chat whose turn ended. It is passed explicitly because a turn
 * can end in a chat that is not on screen -- the queue belongs to that chat, and
 * settling the visible one instead would send the wrong conversation's message.
 */
function settleSendQueue(set: ZustandSet, get: () => AppState & AppActions, failed: boolean, key?: string): void {
  const queueKey = key ?? activeQueueKey(get())
  if (failed) {
    holdSendQueue(set, queueKey, 'interrupted')
    return
  }
  if (!queueKey || queueKey in get().heldSendQueues) return
  const next = firstQueued(get().sendQueues, queueKey)
  if (next) void get().sendQueuedPromptNow(queueKey, next.id)
}

/**
 * A chat off screen finished its turn. The renderer never sees that turn's
 * end, so its queue cannot go out in order; hold it until the user is back
 * and sends it. A chat that only leaves the screen while idle keeps the hold
 * it has: no turn ended off screen, so an 'interrupted' hold stays.
 */
function holdQueueOfIdleBackgroundChat(set: ZustandSet, get: () => AppState & AppActions, runtime: SessionRuntimeInfo): void {
  if (runtime.active || isRuntimeBusy(runtime.activity)) return
  const candidates = [
    runtime.sessionPath ? localQueueKey(runtime.sessionPath, runtime.runtimeId) : localQueueKey(null, runtime.runtimeId),
    runtime.runtimeId,
  ]
  const queueKey = candidates.find((candidate) => candidate in get().sendQueues)
  if (!queueKey) return
  const turnEnded = isRuntimeBusy(get().sessionRuntimes[runtime.runtimeId]?.activity)
  if (!turnEnded && queueKey in get().heldSendQueues) return
  holdSendQueue(set, queueKey, 'ended-off-screen')
}

/**
 * Drop what the store keeps for chats that are gone: their queues, their holds
 * and a council run they own, whose consultants main then stops.
 */
function forgetChats(set: ZustandSet, get: StoreGet, chatIds: readonly string[]): void {
  if (chatIds.length === 0) return
  const run = get().councilRun
  const droppedRun = run && chatIds.includes(run.owner.chatId) ? run : null
  const queueKeys = new Set<string>(chatIds)
  for (const chatId of chatIds) {
    queueKeys.add(localQueueKey(null, chatId))
    const rt = get().sessionRuntimes[chatId]
    if (rt?.sessionPath) queueKeys.add(localQueueKey(rt.sessionPath, chatId))
  }
  const doomed = [...queueKeys]
  set((state) => ({
    sendQueues: withoutChats(state.sendQueues, doomed),
    heldSendQueues: withoutChats(state.heldSendQueues, doomed),
    ...(droppedRun ? { councilRun: null } : {}),
  }))
  if (droppedRun) stopCouncilRun(droppedRun)
}

// ─── Turn Activity ──────────────────────────────────────────────────────────

// When the running turn started (or this window attached to it) and when the
// agent last sent any event. Kept out of the store state: every streamed token
// updates the second one, and only the ticking activity line reads them.
let turnStartedAt = 0
let lastAgentEventAt = 0

/** The running turn's start and the agent's last event, for the activity line. */
export function turnActivityTimes(): { startedAt: number; lastEventAt: number } {
  return { startedAt: turnStartedAt, lastEventAt: lastAgentEventAt }
}

// Whether the last finished assistant message of the running turn carried an
// error. A later message (an automatic retry that worked) clears it.
let turnFailed = false

/**
 * Pi answers a prompt that an extension command or an input handler took with
 * success, and starts no run for it: no agent_start or agent_end will come.
 * The engine's state tells whether a run is going.
 */
async function endTurnUnlessRunning(
  set: ZustandSet,
  get: () => AppState & AppActions,
  isCurrent: () => boolean,
  runsAtSend: number
): Promise<void> {
  const state = await window.piDesktop.session.getState()
  if (isCurrent() && agentRunStarts === runsAtSend && reportsNoAgentRun(state)) endTurnWithoutAgent(set, get)
}

// Keeps the refusal line's React key stable across history loads.
const PROMPT_REFUSAL_ID_SUFFIX = '-prompt-refusal'

/**
 * `messages` with the line that tells why the engine refused the prompt of a
 * New Task (see SessionRuntimeInfo.promptRefusal). The refused prompt is not
 * in the session history, so each history load of that chat adds it again.
 */
function withPromptRefusal(messages: DisplayMessage[], runtime: SessionRuntimeInfo | undefined): DisplayMessage[] {
  if (runtime?.promptRefusal === undefined) return messages
  return [...messages, {
    id: `${runtime.runtimeId}${PROMPT_REFUSAL_ID_SUFFIX}`,
    role: 'system',
    content: refusalText(runtime.promptRefusal),
    timestamp: Date.now(),
  }]
}

/** The title a session shows in the list: its name, else a preview of its first prompt. */
function sessionTitleForFork(sessionName: string | null | undefined, messages: DisplayMessage[]): string | null {
  const name = sessionName?.trim()
  if (name) return name
  const firstPrompt = messages.find((message) => message.role === 'user')?.content
  return firstPrompt ? sessionPreview(stripInjectedPreamble(firstPrompt)) : null
}

// Coalesce filesystem session-list walks: rapid switches used to stack N full
// directory scans and freeze the renderer/main.
let sessionListRefreshInFlight = false
let sessionListRefreshQueued = false
let sessionListRefreshTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Adopt an active-workspace change the main process made on its own: creating a
 * workspace whose path is already registered activates the existing one, as does
 * creating the very first workspace, and removing the active one promotes
 * another. None of those go through activateWorkspace, so the renderer has to
 * resync the extension-UI surfaces here or a prompt held for the workspace now
 * on screen stays invisible — the badge counts other workspaces only — and its
 * Pi turn blocks forever.
 *
 * The stale dialog is cleared WITHOUT answering: main retains the request and
 * replays it on switch-back, while a synthesized deny would hard-block the tool
 * that asked.
 */
function adoptMainSideActivation(
  get: () => AppState & AppActions,
  set: (partial: Partial<AppState>) => void,
  previousActiveId: string | null
): void {
  const active = get().activeWorkspace
  if (active?.id === previousActiveId) return

  // The preview, the chat, and an unsaved workspace-rules draft belong to the
  // workspace that just disappeared or was activated by main. Reset them
  // before attaching the replacement manager; otherwise closing the active tab
  // leaves the old conversation on screen, and Save writes the draft into the
  // promoted workspace's rules file.
  sessionLoadGeneration += 1
  get().setPermissionRulesDraft('workspace', null)
  set({
    extensionUiRequest: null,
    todoState: null,
    previewTarget: null,
    editorDirty: false,
    sessionState: null,
    sessionStats: null,
    activeSessionRuntimeId: null,
    timelineEvents: [],
    piStatus: 'stopped',
    piStartupPhase: null,
    piPid: null,
    piError: null,
    ...idleTurnState(),
  })
  if (!active) return

  void window.piDesktop.ui.flushPendingPrompts(active.id)
  // A main-side activation is used by workspace removal and first-workspace
  // creation, neither of which goes through activateWorkspace's session open.
  // Start the promoted workspace when there was a previous active workspace;
  // the first-workspace open flow starts it through its regular switch path.
  if (previousActiveId !== null) {
    void get().openLastSession().then((opened) => {
      if (!opened && get().activeWorkspace?.id === active.id) void get().startPi()
    })
  }
}

/** A burst of session changes reloads the session list once it settles. */
export const SESSION_LIST_REFRESH_DELAY_MS = 250

/**
 * Whether the session lists hold the active session. A new session is missing
 * until a list reload after its first prompt, and its first turn can run for
 * minutes, so a prompt and a turn start list it when it is missing.
 */
function isActiveSessionListed(state: AppState): boolean {
  const sessionFile = state.sessionState?.sessionFile
  return !!sessionFile && state.sessionList.some((item) => item.path === sessionFile)
}

/**
 * Re-reads the paired machine's sessions after a roster change.
 *
 * The relay pushes `room_announced`, `room_meta_updated` and `room_ended` per
 * session, so the row list goes stale the moment the paired machine opens or
 * closes one. Coalesced because a machine opening several sessions at once
 * pushes one frame each.
 */
let remoteListRefreshTimer: ReturnType<typeof setTimeout> | null = null
export function scheduleRemoteSessionRefresh(
  get: () => AppState & AppActions,
  rooms: readonly { room_id: string }[],
  connected: boolean,
): void {
  // An empty roster is only believable when the socket says it is connected and
  // holding a roster. Before that — `idle`, `connecting`, or a dropped socket —
  // the empty list means "not asked yet", and acting on it would erase rows the
  // user can see every time the connection flaps.
  if (rooms.length === 0 && !connected) return
  const key = rooms.map((room) => room.room_id).sort().join(',')
  // Only a changed roster is worth a round trip: status also fires for
  // connection state, pairing, and room selection, most of which leave the set
  // of sessions exactly as it was.
  if (key === lastRemoteRoomKey) return
  lastRemoteRoomKey = key
  if (remoteListRefreshTimer) clearTimeout(remoteListRefreshTimer)
  remoteListRefreshTimer = setTimeout(() => {
    remoteListRefreshTimer = null
    // The key is committed only once the refresh lands, so a failed fetch is
    // not remembered as done: the next push retries instead of assuming the
    // rows are current.
    void get()
      .refreshRemoteSessions()
      .catch(() => {
        lastRemoteRoomKey = null
      })
  }, SESSION_LIST_REFRESH_DELAY_MS)
}
// The room set the row list was last built from. Module-level because it
// describes what is already on screen, not what this render wants.
let lastRemoteRoomKey: string | null = null

function scheduleSessionListRefresh(get: () => AppState & AppActions): void {
  if (sessionListRefreshTimer) clearTimeout(sessionListRefreshTimer)
  sessionListRefreshTimer = setTimeout(() => {
    sessionListRefreshTimer = null
    void get().refreshSessionList()
  }, SESSION_LIST_REFRESH_DELAY_MS)
}

/**
 * Show the chat as loading a different session. The runtime being left keeps
 * running in the background; only the renderer's pointers to it are cleared.
 */
function beginSessionLoad(set: ZustandSet, get: StoreGet, extraState: Partial<AppState> = {}): void {
  set({
    sessionLoading: true,
    sessionState: null,
    sessionStats: null,
    activeSessionRuntimeId: null,
    // The dialog belongs to the runtime being left. Main retains its
    // origin and replays it when the user switches back.
    extensionUiRequest: null,
    ...extraState,
  })
  get().clearMessages()
}

/** Point the chat at the runtime main activated and start its hydration. */
function applyActivatedRuntime(
  set: ZustandSet,
  get: StoreGet,
  runtime: SessionRuntimeInfo | null,
  workspaceId: string | undefined,
  extraState: Partial<AppState> = {}
): void {
  set({
    composerFocusRequested: true,
    sessionLoading: runtime?.status !== 'running',
    ...(runtime ? {
      activeSessionRuntimeId: runtime.runtimeId,
      piStatus: runtime.status,
      piPid: runtime.pid,
      piEngine: runtime.engine ?? 'pi',
      piError: runtime.error,
    } : {}),
    ...extraState,
  })
  // Main retains a pending dialog until the renderer asks for it, and a
  // runtime swap inside one workspace emits no workspace-change replay.
  if (workspaceId) void window.piDesktop.ui.flushPendingPrompts(workspaceId)
  if (isRuntimeBusy(runtime?.activity)) set({ isStreaming: true, reattachedMidTurn: true })
  // A runtime still starting is hydrated by handleSessionRuntime on its running event.
  void get().reloadActiveSession({ refreshList: false })
  scheduleSessionListRefresh(get)
}

function failSessionLoad(set: ZustandSet, get: StoreGet, content: string): void {
  set({ sessionLoading: false, ...idleTurnState() })
  get().addMessage({ id: generateId(), role: 'system', content, timestamp: Date.now() })
}

function reportSessionSwitchError(set: ZustandSet, get: StoreGet, gen: number, err: unknown): void {
  if (gen !== sessionLoadGeneration) return
  failSessionLoad(set, get, t('store.messages.switchSessionError', { detail: err instanceof Error ? err.message : String(err) }))
}

const PARSE_CHUNK = 50

/** Parse history in chunks, yielding to the event loop so the UI can paint. */
async function parseMessagesChunked(
  raw: unknown[],
  gen: number
): Promise<DisplayMessage[] | null> {
  const out: DisplayMessage[] = []
  for (let i = 0; i < raw.length; i += PARSE_CHUNK) {
    if (gen !== sessionLoadGeneration) return null
    const end = Math.min(i + PARSE_CHUNK, raw.length)
    for (let j = i; j < end; j++) {
      const parsed = parseChatMessage(raw[j])
      if (parsed) out.push(parsed)
    }
    // Yield so Windows doesn't mark the window "Not Responding".
    await new Promise<void>((r) => setTimeout(r, 0))
  }
  if (gen !== sessionLoadGeneration) return null
  return out
}

/**
 * Walk the timeline backwards, find the most recent event matching the
 * predicate that still has status 'running', and close it with the given
 * status (recording duration). Returns a new array (or the same array if
 * nothing matched).
 */
function closeMostRecentRunning(
  events: TimelineEvent[],
  match: (event: TimelineEvent) => boolean,
  status: 'success' | 'error' | 'cancelled'
): TimelineEvent[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.status !== 'running') continue
    if (!match(e)) continue
    const next = events.slice()
    next[i] = { ...e, status, duration: Date.now() - e.timestamp }
    return next
  }
  return events
}

// ─── Store ───────────────────────────────────────────────────────────────────

type StoreGet = () => AppState & AppActions
type StoreSet = (partial: Partial<AppState & AppActions>) => void

interface ArbiterStepBase {
  request: string
  results: ConsultantResult[]
}

type CouncilRunStep = Omit<CouncilRunState, keyof CouncilRunIdentity>

/**
 * Tell main to stop the consultant and arbiter processes of a run the store
 * dropped, so it spends no more model credits. Main ignores a run that is
 * already over, and the run is gone from the store either way.
 */
function stopCouncilRun(run: CouncilRunIdentity): void {
  void window.piDesktop.council.cancel({ runId: run.id }).catch(() => undefined)
}

/** Show a step of that council run, unless it was cancelled or replaced meanwhile. */
function showCouncilStep(get: StoreGet, set: StoreSet, identity: CouncilRunIdentity, step: CouncilRunStep): void {
  if (get().councilRun?.id !== identity.id) return
  set({ councilRun: { ...identity, ...step } })
}

/** Whether the chat on screen is the one that owns the council run. */
function isCouncilOwnerOnScreen(state: AppState, owner: CouncilOwner): boolean {
  return owner.workspaceId === state.activeWorkspace?.id && owner.chatId === state.activeSessionRuntimeId
}

/** The council run of the chat on screen; a run another chat owns stays out of sight. */
export function councilRunOnScreen(state: AppState): CouncilRunState | null {
  const run = state.councilRun
  return run && isCouncilOwnerOnScreen(state, run.owner) ? run : null
}

/**
 * Drive one arbiter round (merge or revise) through the isolated read-only Pi
 * subprocess, streaming its output live into councilRun.consensus. Returns the
 * final plan text, or an error string if the arbiter failed. Callers own the
 * resulting phase transition.
 */
async function runArbiterStep(
  payload: CouncilArbiterRequest,
  base: ArbiterStepBase,
  identity: CouncilRunIdentity,
  get: StoreGet,
  set: StoreSet,
): Promise<{ plan?: string; error?: string }> {
  showCouncilStep(get, set, identity, { phase: 'merging', request: base.request, results: base.results, consensus: '' })
  const unsubscribe = window.piDesktop.council.onProgress(({ runId, chunk }) => {
    const run = get().councilRun
    if (runId !== identity.id || !run || run.id !== identity.id || run.phase !== 'merging') return
    set({ councilRun: { ...run, consensus: (run.consensus ?? '') + chunk } })
  })
  try {
    const { plan } = await window.piDesktop.council.arbiter(payload)
    return { plan }
  } catch (err) {
    return { error: t('store.messages.arbiterFailed', { detail: err instanceof Error ? err.message : String(err) }) }
  } finally {
    unsubscribe()
  }
}

/** Keep the pin map main returns; a failure becomes a system message. */
async function applyPinChange(
  set: StoreSet,
  get: StoreGet,
  change: () => Promise<PinnedSessionsMap>,
  errorText: (detail: string) => string,
): Promise<void> {
  try {
    set({ pinnedSessions: await change() })
  } catch (err) {
    get().addMessage({
      id: generateId(),
      role: 'system',
      content: errorText(err instanceof Error ? err.message : String(err)),
      timestamp: Date.now(),
    })
  }
}

/** Put the reason an action failed in the chat as a system message. */
function reportChatError(get: StoreGet, errorText: (detail: string) => string, err: unknown): void {
  get().addMessage({ id: generateId(), role: 'system', content: errorText(formatIpcError(err)), timestamp: Date.now() })
}

/** The reply of a session command (fork, clone) the agent can refuse. */
interface SessionCommandResult {
  success?: boolean
  error?: string
  data?: { cancelled?: boolean }
}

/**
 * Run a session command (fork, clone). A refusal (`{ success: false, error }`)
 * or a failed call (no agent running, for example) puts the reason in the
 * chat and gives null.
 */
async function runSessionCommand(
  get: StoreGet,
  command: () => Promise<unknown>,
  errorText: (detail: string) => string,
): Promise<SessionCommandResult | null> {
  try {
    const result = (await command()) as SessionCommandResult | null
    if (!result?.success) throw new Error(result?.error ?? t('store.messages.unknownError'))
    return result
  } catch (err) {
    reportChatError(get, errorText, err)
    return null
  }
}

/** The fork point of the sent user message `messageId`; throws when the saved session does not hold it. */
async function forkPointOfMessage(get: StoreGet, messageId: string): Promise<ForkPoint> {
  await get().loadForkMessages()
  const point = forkPointForUserMessage(get().messages, messageId, get().forkMessages)
  if (!point) throw new Error(t('store.messages.messageNotInSession'))
  return point
}

/** Keep a git check result unless a newer check started meanwhile. */
async function applyLatestGitAvailability(set: StoreSet, read: () => Promise<GitAvailability>): Promise<void> {
  const isLatest = gitAvailabilityLoads.begin()
  try {
    const gitAvailability = await read()
    if (isLatest()) set({ gitAvailability })
  } catch {
    // Best effort, like the update check: the banner stays as it was
  }
}

/**
 * A package result shown above the Installed tab.
 *
 *  records whether packages on disk actually moved, which is what
 * decides whether the banner offers a restart: the message cannot carry that
 * meaning on its own, and parsing the sentence back into a decision would
 * break the moment the wording is translated.
 */
export interface PackageNotification {
  type: 'success' | 'error'
  message: string
  changed?: boolean
}

/**
 * Run one package install/remove/update under the Installed tab's shared
 * loading flag and notification banner. The list refreshes even on failure:
 * a multi-package update can fail after changing some packages.
 *
 * Progress arrives as its own stream (`applyPackageUpdateProgress`), so this
 * only has to clear the previous run and settle the result.
 */
async function runPackageMutation(
  get: StoreGet,
  set: StoreSet,
  mutation: () => Promise<{ success: boolean; output: string }>,
  successMessage: string,
  failureMessage: string,
): Promise<void> {
  set({
    packageLoading: true,
    packageNotification: null,
    packageUpdateProgress: null,
    packageUpdateStartedAt: Date.now(),
    packageUpdateLines: [],
  })
  try {
    const result = await mutation()
    await get().loadInstalledPackages()
    // Re-check the registry against what is now on disk. Without this the
    // "N updates available" badge and the per-row version arrows kept the
    // pre-update answer until the user pressed Check updates by hand. Done on a
    // partial failure too: one package may have updated before another failed.
    await get().checkPackageUpdates()
    set({
      packageNotification: result.success
        ? { type: 'success', message: successMessage, changed: true }
        : { type: 'error', message: result.output || failureMessage },
    })
  } catch (err) {
    set({ packageNotification: { type: 'error', message: err instanceof Error ? err.message : String(err) } })
  } finally {
    set({ packageLoading: false, packageUpdateStartedAt: null })
  }
}

// Only the newest update check may write its result: a check started before an
// update finished would otherwise overwrite the fresh one with stale versions.
let latestPackageUpdateCheck = 0

/** Enough to show what the CLI is doing without letting the panel grow unbounded. */
const PACKAGE_UPDATE_LOG_LINES = 60

// Engine changes can start reads of two models files at once; the last one wins.
const customModelsLoads = createStaleGuard()
// The startup check can end after a Check again; only the newest result is kept.
const gitAvailabilityLoads = createStaleGuard()

export const useAppStore = create<AppState & AppActions>((set, get) => ({
  // ─── Initial State ────────────────────────────────────────────────────

  piStatus: 'stopped',
  piStartupPhase: null,
  piPid: null,
  piError: null,
  piEngine: 'pi',

  sessionState: null,
  sessionStats: null,
  sessionList: [],
  // Which remote session the chat view is bound to, if any. Null means the chat
  // is showing a local session (or nothing), which is the unchanged default.
  activeRemoteRef: null,
  sessionRuntimes: {},
  activeSessionRuntimeId: null,
  forkMessages: [],

  messages: [],
  promptHistory: [],
  streamingContent: '',
  streamingThinking: '',
  streamingToolCalls: new Map(),
  isStreaming: false,
  reattachedMidTurn: false,
  sessionLoading: false,

  pendingSteering: [],
  pendingFollowUp: [],

  // Default to the Home/launcher view; useInitialize switches to 'chat' when
  // the openToHomeOnLaunch setting is off (legacy boot-into-chat behavior).
  currentView: 'home',
  sessionsScope: 'all',
  workflowPanelOpen: false,
  workflowPanelFilter: null,
  workflowPanelWorkspaceId: null,
  chatScrollBottomNonce: 0,
  chatSidePanel: null,
  sidebarOpen: true,
  terminalOpen: false,
  editorTerminalWorkspaces: [],
  shownTerminalSlot: {},
  reviewOpen: false,
  settings: null,
  settingsDraft: {},
  permissionRulesDrafts: { global: null, workspace: null },
  commands: [],

  extensionUiRequest: null,
  todoState: null,
  extensionNotify: null,
  remotePromptIds: {},

  pendingPromptCounts: {},
  workspaceActivity: {},
  workflowRuns: [],
  extensionStatuses: {},
  subagentTasks: [],
  subagentEventsSupported: false,
  selectedSubagentTaskId: null,
  subagentProgress: [],
  confirmRequest: null,

  workspaces: [],
  projectTabOrder: readProjectTabOrder(),
  hiddenProjectTabIds: readHiddenProjectTabs(),
  activeWorkspace: null,

  timelineEvents: [],

  installedPackages: [],
  catalogPackages: [],
  packageLoading: false,
  catalogLoading: false,
  packageNotification: null,
  packageUpdates: [],
  packageUpdatesChecking: false,
  packageUpdatesError: null,
  packageUpdateProgress: null,
  packageUpdateStartedAt: null,
  packageUpdateLines: [],
  packageRestarting: false,

  installedSkills: [],

  customModels: null,
  customModelsError: null,
  customModelsFile: null,
  customModelsEdited: false,
  councilRun: null,

  previewTarget: null,
  editorDirty: false,

  fileSearchOpen: false,

  sessionTags: {},
  autoTags: {},
  allUsedTags: [],

  archivedSessions: {},
  showArchived: false,

  pinnedSessions: {},
  unreadSessions: {},

  notes: [],
  notePickerOpen: false,
  allThinkingExpanded: null,
  commandPaletteOpen: false,
  taskLauncherOpen: false,
  linkedTaskDialog: null,
  composerDrafts: {},
  saveComposerDraft: (chatKey, draft) => set((state) => {
    const composerDrafts = { ...state.composerDrafts }
    const hasContent = draft.text !== '' || draft.attachments.length > 0
    // A chat key names a session file or a relay room, so it never matches a
    // workspace id — but the composer also saves on unmount after its project
    // was removed, and a key that names a project that is gone keeps nothing.
    const namesRemovedProject =
      chatKey !== '' && !state.workspaces.some((workspace) => workspace.id === chatKey)
    if (hasContent && !namesRemovedProject) composerDrafts[chatKey] = draft
    else delete composerDrafts[chatKey]
    return { composerDrafts }
  }),
  sendQueues: {},
  heldSendQueues: {},
  activeChatKey: '',
  switchingToSessionFile: null,
  localSessionBeforeRemote: null,
  remoteHistory: null,
  persistSendQueues: () => {
    // Fire-and-forget: the queue in memory is the truth. Persisting is a
    // convenience, so a write that cannot happen must never fail the action that
    // triggered it -- losing a turn to a full disk would be the worse outcome.
    void window.piDesktop.sendQueue?.save(get().sendQueues)?.catch(() => undefined)
  },
  restoreSendQueues: async () => {
    const stored = await window.piDesktop.sendQueue?.load()?.catch(() => ({})) ?? {}
    if (Object.keys(stored).length === 0) return
    // A queue restored for a chat this run cannot reach would sit there forever,
    // so it is pruned against the chats that are actually open or listed.
    const known = new Set<string>(Object.keys(get().sendQueues))
    const activeRemote = get().activeRemoteRef
    if (activeRemote) known.add(remoteQueueKey(activeRemote))
    for (const session of get().sessionList) {
      if (session.remote) known.add(remoteQueueKey(session.remote))
      else if (session.path) known.add(localQueueKey(session.path, null))
    }
    const restored = pruneQueues(stored, known)
    if (Object.keys(restored).length === 0) return
    set({ sendQueues: { ...restored, ...get().sendQueues } })
  },
  queuePrompt: (key, text, attachments) => {
    set((state) => ({ sendQueues: withQueued(state.sendQueues, key, { id: generateId(), text, attachments }) }))
    get().persistSendQueues()
  },
  removeQueuedPrompt: (key, promptId) => {
    set((state) => {
      const sendQueues = withoutQueued(state.sendQueues, key, promptId)
      // A hold on an emptied queue holds nothing; the next queued message starts fresh.
      return key in sendQueues
        ? { sendQueues }
        : { sendQueues, heldSendQueues: withoutChats(state.heldSendQueues, [key]) }
    })
    get().persistSendQueues()
  },
  sendQueuedPromptNow: async (key, promptId) => {
    // sendPrompt reaches the chat on screen only. A queued message for another
    // chat is left where it is: sending it here would put its text into this
    // conversation, which is what an earlier workspace-keyed queue did.
    if (key !== activeQueueKey(get())) return
    const queued = get().sendQueues[key]?.find((prompt) => prompt.id === promptId)
    if (!queued) return
    get().removeQueuedPrompt(key, promptId)
    const { message, options } = composePrompt(queued.text, queued.attachments)
    await get().sendPrompt(message, options)
  },
  diffShortcutRequest: null,
  pendingInsert: null,
  composerFocusRequested: false,
  modelPickerOpen: false,
  noteDraft: null,
  updateInfo: null,
  commitInfo: null,
  commitDismissed: false,
  updateDismissed: false,
  gitAvailability: null,
  gitBannerDismissed: false,
  gitCheckRunning: false,

  lineage: [],

  // ─── Pi Lifecycle ─────────────────────────────────────────────────────

  startPi: async (options) => {
    if (pendingLastSessionOpen) await pendingLastSessionOpen
    // Don't start if already running
    if (get().piStatus === 'running') return
    const isCurrent = captureChatScope(get)

    try {
      // The renderer starts only what the chat shows. A resumed session is
      // already bound to its runtime (its --session outranks this flag), so an
      // unbound start is always the empty new-session view and must never
      // pick up an earlier conversation through --continue.
      const status = await window.piDesktop.pi.start({ continueSession: false, ...options })
      if (!isCurrent()) return
      set({ piStatus: status.status, piStartupPhase: status.startupPhase ?? null, piPid: status.pid, piError: status.error, piEngine: status.engine ?? 'pi' })

      if (status.status === 'running') {
        await get().refreshSessionState()
        if (!isCurrent()) return
        await get().refreshSessionStats()
        if (!isCurrent()) return
        await get().refreshSessionList()
        if (!isCurrent()) return
        await get().maybeWarnWorkspacePermissionRules()
      }
    } catch (err) {
      if (!isCurrent()) return
      set({ piStatus: 'error', piStartupPhase: null, piError: err instanceof Error ? err.message : String(err) })
    }
  },

  openLastSession: async () => {
    const workspace = get().activeWorkspace
    if (!workspace) return false
    const gen = sessionLoadGeneration
    const isCurrent = (): boolean => gen === sessionLoadGeneration && workspace.id === get().activeWorkspace?.id
    const open = async (): Promise<boolean> => {
      // Hold the empty new-session view back while the lookup runs; showing
      // it and then swapping in the resumed history would flash.
      set({ sessionLoading: true })
      let sessionPath: string | null = null
      try {
        sessionPath = await window.piDesktop.session.resumeTarget(workspace.path)
      } catch {
        // A failed lookup leaves the empty chat, and starts then match it.
      }
      if (!isCurrent()) return false
      if (!sessionPath) {
        set({ sessionLoading: false })
        return false
      }
      // The workspace switch cleared the transcript before main said which
      // session this project resumes, so arriving at a project tab showed a
      // spinner for the whole history load. Paint the conversation we already
      // hold for that session first: switchSession below revalidates it.
      paintCachedTranscript(sessionPath, get().activeRemoteRef, set, get().messages)
      restoreLiveTurnInto(sessionPath, get().sessionRuntimes, set)
      // switchSession leaves the composer keyed to the chat being LEFT until its
      // click-coalescing window closes (~40 ms). Record the target as soon as
      // there is a transcript to attribute to it, so a draft typed during the
      // wait belongs to the chat being opened.
      if (get().messages.length > 0) set({ switchingToSessionFile: sessionPath })
      await get().switchSession(sessionPath, workspace.path)
      // After the swap, not inside the lookup promise: `startPi` waits on
      // `pendingLastSessionOpen`, and the continuation's own `sendPrompt` starts
      // the agent, so continuing from inside would wait on itself forever.
      resumedTurnCandidates.push({ sessionPath, workspaceId: workspace.id })
      return true
    }
    const lookup = open()
    pendingLastSessionOpen = lookup
    let opened: boolean
    try {
      opened = await lookup
    } finally {
      if (pendingLastSessionOpen === lookup) pendingLastSessionOpen = null
    }
    // After the guard is released, not before: the continuation sends a prompt,
    // and a prompt that starts the agent waits on `pendingLastSessionOpen`.
    if (opened) await flushResumedTurnCandidates(get)
    if (opened) await openOtherInterruptedChats(get)
    return opened
  },

  stopPi: async () => {
    try {
      const status = await window.piDesktop.pi.stop()
      set({ piStatus: status.status, piStartupPhase: status.startupPhase ?? null, piPid: status.pid, piError: status.error, piEngine: status.engine ?? 'pi' })
    } catch (err) {
      set({ piStatus: 'error', piStartupPhase: null, piError: err instanceof Error ? err.message : String(err) })
    }
  },

  restartPi: async (options) => {
    // Main restarts the workspace active when the call starts and answers
    // with that workspace's status; a chat switched to meanwhile is not it.
    const isCurrent = captureChatScope(get)
    try {
      const status = await window.piDesktop.pi.restart(options as Record<string, unknown> | undefined)
      if (isCurrent()) await adoptRestartedPi(set, get, status, isCurrent)
    } catch (err) {
      if (!isCurrent()) return
      set({ piStatus: 'error', piStartupPhase: null, piError: err instanceof Error ? err.message : String(err) })
    }
  },

  /**
   * Restart the active session's engine so it loads what changed on disk:
   * freshly installed or updated packages, and custom models. The Packages view
   * tells the user to restart; without this there was nothing to click.
   *
   * A stopped engine is started rather than restarted — `pi:restart` requires a
   * live runtime and throws otherwise.
   */
  restartEngine: async () => {
    if (!(await get().confirmSessionChange('restart'))) return
    // A restart takes a few seconds and kills the engine the whole UI talks to;
    // without this the Packages page looked like the button did nothing (the
    // only visible sign was the Sessions tab).
    set({ packageRestarting: true })
    try {
      if (get().piStatus === 'stopped' || get().piStatus === 'error') {
        await get().startPi()
      } else {
        await get().restartPi()
      }
      set({ packageNotification: null })
    } finally {
      set({ packageRestarting: false })
    }
  },

  applyPermissionModeToSessions: async () => {
    const isCurrent = captureChatScope(get)
    const restartedRuntimeIds = await window.piDesktop.pi.applyPermissionMode()
    if (!isCurrent()) return
    const activeRuntime = Object.values(get().sessionRuntimes).find((runtime) => runtime.active)
    if (activeRuntime && restartedRuntimeIds.includes(activeRuntime.runtimeId)) {
      const status = await window.piDesktop.pi.getStatus()
      if (isCurrent()) await adoptRestartedPi(set, get, status, isCurrent)
    }
  },

  // ─── Messages ─────────────────────────────────────────────────────────

  addMessage: (message) =>
    set((state) => ({
      messages: [...state.messages, message],
    })),

  setMessages: (messages) => set({ messages }),

  // Tears down the whole chat context. The turn being left behind ends with it,
  // so its streaming state and queue counters go too — otherwise the newly
  // loaded session inherits a stuck spinner and a stale "queued steers" badge.
  clearMessages: (leaving) => {
    historyLoadId += 1
    historyLoadingRuntime = null
    // Capture the turn the chat being left was still writing, before the slots
    // that hold it are cleared. Every leave path funnels through here, which is
    // why the capture lives here rather than in each of them. `leaving` is
    // supplied by callers that null `sessionState` before calling, because
    // `switchingToSessionFile` by then names the destination, not the source.
    captureLiveTurn(leaving ?? get().sessionState?.sessionFile, get())
    set({
      messages: [],
      // promptHistory is recomputed from the new transcript by whoever loads it.
      promptHistory: [],
      subagentTasks: [],
      subagentEventsSupported: false,
      selectedSubagentTaskId: null,
      subagentProgress: [],
      ...idleTurnState(),
    })
  },

  recordPrompt: (text) => set((state) => ({ promptHistory: appendPromptHistory(state.promptHistory, text) })),

  // ─── Prompts ──────────────────────────────────────────────────────────

  sendPrompt: async (message, options) => {
    // A remote session is driven over the relay, not the local Pi process. The
    // bubble, the turn state and the streaming UI are the same; only the send
    // differs, so nothing else in the composer has to know which it is on.
    const remote = get().activeRemoteRef
    if (remote) {
      // A prompt sent while a turn is streaming is injected into that turn rather
      // than queued behind it: the user is interrupting, not lining up. Read the
      // flag before this block marks the turn streaming.
      const steer = get().isStreaming
      get().addMessage({ id: generateId(), role: 'user', content: message, timestamp: Date.now() })
      set({ isStreaming: true, streamingContent: '', streamingThinking: '', streamingToolCalls: new Map() })
      try {
        await window.piDesktop.relay.sendPrompt(message, {
          ...(options?.images?.length
            ? { images: options.images.map((image) => ({ data: image.data, mime: image.mimeType })) }
            : {}),
          ...(steer ? { steer: true } : {}),
        })
      } catch (err) {
        set({ isStreaming: false })
        get().addMessage({
          id: generateId(),
          role: 'system',
          content: t('store.messages.sendError', { detail: err instanceof Error ? err.message : String(err) }),
          timestamp: Date.now(),
        })
      }
      return
    }

    const trimmed = message.trim().toLowerCase()
    if (trimmed === '/workflow' || trimmed === '/workflows') {
      // Route through the action so a session-scoped filter can never leak
      // into the global view opened from chat.
      get().setWorkflowPanelOpen(true)
      return
    }
    if (trimmed.startsWith('/workflows run ')) get().setWorkflowPanelOpen(true)

    // A stopped runtime starts on the first prompt: the bound session when
    // the chat shows one, otherwise a new session for the empty chat.
    if (get().piStatus !== 'running') {
      await get().startPi()
      // A start that did not reach 'running' used to drop the prompt silently:
      // the user's text simply vanished. Hold the queue for this chat instead, so
      // the prompt goes out when the runtime does become ready, and say why
      // nothing has been sent yet. `holdSendQueue` is the same gate a failed turn
      // uses, so a later turn completes the release path rather than a new one.
      if (get().piStatus !== 'running') {
        const queueKey = activeQueueKey(get())
        holdSendQueue(set, queueKey, 'interrupted')
        // Keep the TEXT, not the attachments: the queued-prompt type carries
        // composer attachments, while this point already holds display ones, and
        // silently re-shaping one into the other would drop the image content.
        // The text is what the user would otherwise lose.
        if (message.trim() !== '') get().queuePrompt(queueKey, message, [])
        get().addMessage({
          id: generateId(),
          role: 'system',
          content: t('store.messages.promptHeldUntilReady'),
          timestamp: Date.now(),
        })
        return
      }
    }
    releaseInterruptedSendQueue(set, activeQueueKey(get()))

    const { sessionState, settings } = get()

    // Extract #tags from message
    const tagMatches = message.match(/#([a-z0-9_-]+)/gi)
    if (tagMatches && sessionState?.sessionId) {
      for (const match of tagMatches) {
        const tag = match.slice(1).toLowerCase()
        await get().addSessionTag(sessionState.sessionId, tag)
      }
    }

    const { isStreaming } = get()
    // Add user message immediately
    get().addMessage({
      id: generateId(),
      role: 'user',
      content: message,
      timestamp: Date.now(),
      attachments: options?.attachments,
    })

    if (!isStreaming) {
      set({ isStreaming: true, streamingContent: '', streamingThinking: '', streamingToolCalls: new Map() })
      if (!isActiveSessionListed(get())) scheduleSessionListRefresh(get)
    }

    try {
      if (isStreaming) {
        // Queue as steering during streaming, carrying any image attachments.
        recordLocalEcho(message)
        await window.piDesktop.commands.steer(message, options?.images)
      } else {
        const prompt = settings?.permissionMode === 'plan-readonly'
          ? buildPlanningPrompt(message)
          : message
        // Record the text actually sent (plan mode wraps it), not the text
        // displayed — Pi's message_start echo carries the sent form.
        recordLocalEcho(prompt)
        const gen = sessionLoadGeneration
        const workspaceId = get().activeWorkspace?.id
        // The answer belongs to the chat the prompt was sent from.
        const isCurrent = (): boolean => gen === sessionLoadGeneration && workspaceId === get().activeWorkspace?.id
        const runsAtSend = agentRunStarts
        // Set before the prompt goes out: OMP can report the outcome before its answer.
        latestPrompt = { generation: gen, runsAtSend }
        const response = await window.piDesktop.commands.prompt(prompt, options)
        if (!isCurrent()) return
        // None of these answers starts a turn, so no agent_end will end the stream.
        const refusal = promptRefusal(response)
        if (refusal) endTurnWithoutAgent(set, get, refusal.reason)
        // OMP answers a local slash command (`/context`) in the response itself.
        else if (promptRanWithoutAgent(response)) endTurnWithoutAgent(set, get)
        // OMP's prompt_result settles a prompt that runs no turn (see the event below).
        else if (agentRunStarts === runsAtSend && !reportsPromptOutcome(get().piEngine)) {
          await endTurnUnlessRunning(set, get, isCurrent, runsAtSend)
        }
      }
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.error', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
      if (!isStreaming) set({ isStreaming: false })
    }
  },

  sendSteer: async (message) => {
    try {
      // Steers are intentionally not rendered as bubbles; record the echo so
      // the message_start handler does not render one as an external prompt.
      recordLocalEcho(message)
      await window.piDesktop.commands.steer(message)
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.steerError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  sendFollowUp: async (message) => {
    try {
      // Same as sendSteer: suppress the echo-rendered external bubble.
      recordLocalEcho(message)
      await window.piDesktop.commands.followUp(message)
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.followUpError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  runCouncil: async (request) => {
    const { piStatus, settings, activeWorkspace, activeSessionRuntimeId: chatId } = get()
    if (piStatus !== 'running' || !request.trim() || !activeWorkspace || chatId === null) return
    const config = settings?.council
    if (!config) return
    // One run at a time, and a run another chat owns is that chat's work:
    // replacing it from here would throw its consultants' plans away.
    const openRun = get().councilRun
    if (openRun && !isCouncilOwnerOnScreen(get(), openRun.owner)) {
      get().addMessage({ id: generateId(), role: 'system', content: t('store.messages.councilOpenElsewhere'), timestamp: Date.now() })
      return
    }

    const identity: CouncilRunIdentity = { id: generateId(), owner: { workspaceId: activeWorkspace.id, chatId } }
    set({ councilRun: { ...identity, phase: 'detecting', request, results: [] } })
    const show = (step: CouncilRunStep): void => showCouncilStep(get, set, identity, step)

    try {
      const detectResult = await window.piDesktop.council.detect()
      const detected = { pi: false, claude: false, codex: false } as Record<CouncilAgentId, boolean>
      for (const a of detectResult.agents) detected[a.id] = a.found
      // Cancelled or replaced while detecting: start no consultant for it.
      if (get().councilRun?.id !== identity.id) return

      const resolution = resolveActiveMembers(config, detected)
      if (!resolution.canRun) {
        show({ phase: 'refused', request, results: [], reason: resolution.reason })
        return
      }

      show({
        phase: 'consulting',
        request,
        results: [],
        members: resolution.active,
        partials: {},
        startedAt: Date.now(),
      })

      // Stream live consultant output into councilRun.partials while consulting.
      const unsubscribe = window.piDesktop.council.onProgress(({ runId, id, chunk }) => {
        const run = get().councilRun
        if (runId !== identity.id || !run || run.id !== identity.id || run.phase !== 'consulting') return
        const partials = { ...(run.partials ?? {}) }
        partials[id] = (partials[id] ?? '') + chunk
        set({ councilRun: { ...run, partials } })
      })

      let results: ConsultantResult[]
      try {
        ;({ results } = await window.piDesktop.council.runConsultants({
          runId: identity.id,
          workspaceId: identity.owner.workspaceId,
          request,
          members: resolution.active,
          timeoutSeconds: config.timeoutSeconds,
          consensusMode: config.consensusMode,
        }))
      } finally {
        unsubscribe()
      }
      if (get().councilRun?.id !== identity.id) return

      if (!hasQuorum(results)) {
        show({
          phase: 'refused',
          request,
          results,
          reason: t('store.messages.councilNoQuorum'),
        })
        return
      }

      // The arbiter runs in an isolated read-only Pi subprocess. Consultant plans
      // are untrusted input, so they are never fed to the live (writable) session —
      // only the vetted consensus plan is, and only after the user approves it.
      const merged = await runArbiterStep(
        { kind: 'merge', runId: identity.id, workspaceId: identity.owner.workspaceId, request, results, timeoutSeconds: config.timeoutSeconds },
        { request, results },
        identity,
        get,
        set,
      )
      if (merged.error) {
        show({ phase: 'refused', request, results, reason: merged.error })
        return
      }
      show({ phase: 'awaiting-approval', request, results, consensus: merged.plan })
    } catch (error) {
      show({ phase: 'refused', request, results: [], reason: councilErrorMessage(error) })
    }
  },

  approveCouncilPlan: async () => {
    // Only the chat that started the run may send its plan: the plan was made
    // for that workspace, and sendPrompt reaches the chat on screen.
    const run = councilRunOnScreen(get())
    if (!run || run.phase !== 'awaiting-approval' || !run.consensus?.trim()) return
    const plan = run.consensus
    set({ councilRun: null })
    // Only the approved plan crosses into the writable session — never raw
    // consultant output — so it cannot drive tools before this approval gate.
    await get().sendPrompt(buildImplementationPrompt(plan))
  },

  reviseCouncilPlan: async (feedback) => {
    const run = councilRunOnScreen(get())
    if (!run || run.phase !== 'awaiting-approval' || !feedback.trim() || !run.consensus) return
    const { request, results, consensus, id, owner } = run
    const identity: CouncilRunIdentity = { id, owner }
    const config = get().settings?.council
    if (!config) return
    const revised = await runArbiterStep(
      { kind: 'revise', runId: id, workspaceId: owner.workspaceId, request, plan: consensus, feedback, timeoutSeconds: config.timeoutSeconds },
      { request, results },
      identity,
      get,
      set,
    )
    if (revised.error) {
      // Keep the previous plan at the approval gate and surface the failure.
      showCouncilStep(get, set, identity, { phase: 'awaiting-approval', request, results, consensus, reason: revised.error })
      return
    }
    showCouncilStep(get, set, identity, { phase: 'awaiting-approval', request, results, consensus: revised.plan })
  },

  cancelCouncil: () => {
    const run = get().councilRun
    if (!run) return
    set({ councilRun: null })
    stopCouncilRun(run)
  },

  abort: async () => {
    // The user stopped this turn: its end must not send the next queued message.
    holdSendQueue(set, activeQueueKey(get()), 'interrupted')
    const remote = get().activeRemoteRef
    if (remote) {
      // A remote turn runs on the other machine, so stopping the local Pi would
      // leave it generating. The local Pi is not even involved in this turn.
      try {
        await window.piDesktop.relay.cancel()
      } catch {
        // The connection may already be gone; the turn is over either way.
      }
      set({ isStreaming: false })
      return
    }
    try {
      await window.piDesktop.commands.abort()
      set({ isStreaming: false })
    } catch {
      // Abort may fail if nothing is running
    }
  },

  // Gate destructive actions that still replace or discard work in the active
  // runtime. Session navigation itself is deliberately not included: every
  // session owns a separate Pi process, so leaving it running is safe.
  //
  // Must be consulted BEFORE anything calls clearMessages(): that resets
  // `isStreaming`, which is the signal this gate reads.
  confirmSessionChange: async (action) => {
    if (!get().isStreaming) return true
    const { message, confirmLabel } = sessionChangePrompt(action)
    return get().requestConfirm({
      title: t('store.confirm.stillWorkingTitle'),
      message,
      confirmLabel,
      cancelLabel: t('store.confirm.keepWorkingLabel'),
      // Discards work in progress, so the confirm button reads as destructive and
      // "Keep working" takes the initial focus.
      danger: true,
    })
  },

  // ─── Session ──────────────────────────────────────────────────────────

  createNewSession: async (options) => {
    // A remote session's "new" is the paired Pi's, not this machine's: asking the
    // local Pi would open a blank local session and silently leave the relay one
    // running. The Pi resets its own view and broadcasts a replacement history.
    if (get().activeRemoteRef) {
      await get().runRemoteAction('session_new')
      return
    }
    const gen = ++sessionLoadGeneration
    try {
      // A new session owns a new Pi process. Never stop or warn about the
      // session the user is leaving; it continues working in the background.
      const result = await window.piDesktop.session.createNew(options) as SessionRuntimeInfo | { success?: boolean; error?: string } | null
      if (gen !== sessionLoadGeneration) return
      if (result && 'success' in result && result.success === false) {
        get().addMessage({
          id: generateId(),
          role: 'system',
          content: result.error ?? t('store.messages.cannotCreateSession'),
          timestamp: Date.now(),
        })
        set(idleTurnState())
        return
      }
      get().clearMessages()
      const runtime = result && 'runtimeId' in result ? result : null
      set({
        currentView: 'chat',
        sessionState: null,
        sessionStats: null,
        composerFocusRequested: true,
        // A new session has no history to wait for. Show the empty chat
        // immediately; the runtime event hydrates its generated session path
        // when Pi is ready, while piStatus still communicates startup.
        sessionLoading: false,
        ...(runtime ? {
          activeSessionRuntimeId: runtime.runtimeId,
          piStatus: runtime.status === 'stopped' ? 'starting' : runtime.status,
          piPid: runtime.pid,
          piEngine: runtime.engine ?? 'pi',
          piError: runtime.error,
        } : {}),
      })
      // The runtime start is intentionally asynchronous. Its runtime event
      // hydrates this empty chat once Pi is ready.
      scheduleSessionListRefresh(get)
    } catch (err) {
      if (gen !== sessionLoadGeneration) return
      const detail = err instanceof Error ? err.message : String(err)
      // A chat that asked for its own worktree and landed in a folder that is
      // not a repository must say so, not fail with a raw git message.
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: /not a git repository/i.test(detail)
          ? t('store.messages.notGitRepository')
          : t('store.messages.newSessionError', { detail }),
        timestamp: Date.now(),
      })
    }
  },

  launchTask: async (options) => {
    const prompt = options.prompt.trim()
    if (!prompt) return false
    let workspaceId = options.workspaceId
    let gen = 0
    try {
      if (get().activeWorkspace?.id !== workspaceId) {
        if (!(await get().activateWorkspace(workspaceId, { awaitingSession: true }))) return false
      }
      let reusedWorktree = false
      if (options.isolated) {
        const label = prompt.split(/\r?\n/, 1)[0]?.trim().slice(0, 60) || t('store.messages.defaultTaskLabel')
        const knownWorkspaceIds = new Set(get().workspaces.map((workspace) => workspace.id))
        const workspace = await window.piDesktop.workspace.createTab({
          name: label,
          sourceWorkspaceId: workspaceId,
          taskPrompt: prompt,
          startPi: false,
        })
        reusedWorktree = knownWorkspaceIds.has(workspace.id) || workspace.managed === false
        await get().loadWorkspaces()
        if (!(await get().activateWorkspace(workspace.id, { awaitingSession: true }))) return false
        workspaceId = workspace.id
      }

      gen = ++sessionLoadGeneration
      const runtime = await window.piDesktop.session.launchTask({
        workspaceId,
        prompt,
      })
      if (gen !== sessionLoadGeneration) return false
      get().clearMessages()
      set({
        currentView: 'chat',
        sessionState: null,
        sessionStats: null,
        sessionLoading: true,
        activeSessionRuntimeId: runtime.runtimeId,
        piStatus: runtime.status === 'stopped' ? 'starting' : runtime.status,
        piPid: runtime.pid,
        piEngine: runtime.engine ?? 'pi',
        piError: runtime.error,
      })
      if (reusedWorktree) {
        get().addMessage({
          id: generateId(),
          role: 'system',
          content: t('store.messages.reusedWorktree'),
          timestamp: Date.now(),
        })
      }
      scheduleSessionListRefresh(get)
      return true
    } catch (err) {
      if (gen !== 0 && gen !== sessionLoadGeneration) return false
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.taskLaunchError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
      set({ sessionLoading: false })
      return false
    }
  },

  closeSessionTab: async (runtimeId) => {
    const runtime = get().sessionRuntimes[runtimeId]
    if (!runtime) return

    if (isRuntimeBusy(runtime.activity)) {
      const confirmed = await get().requestConfirm({
        title: t('store.confirm.closeSessionTabTitle'),
        message: t('store.confirm.closeSessionTabMessage'),
        confirmLabel: t('store.confirm.closeTabLabel'),
        cancelLabel: t('store.confirm.keepWorkingLabel'),
        danger: true,
      })
      if (!confirmed) return
    }

    const wasActive = runtimeId === get().activeSessionRuntimeId || runtime.active
    try {
      const result = await window.piDesktop.session.closeRuntime(runtimeId)
      if (!result) return

      // The main process broadcasts the closed marker, but remove locally too
      // so a renderer that races that event cannot leave a ghost tab behind.
      forgetChats(set, get, [runtimeId])
      set((state) => {
        const { [runtimeId]: _closed, ...remaining } = state.sessionRuntimes
        return {
          sessionRuntimes: remaining,
          ...(state.activeSessionRuntimeId === runtimeId ? { activeSessionRuntimeId: null } : {}),
        }
      })

      if (wasActive) {
        const replacementPath = result.replacementSessionPath
        if (replacementPath) {
          await get().switchSession(replacementPath, get().activeWorkspace?.path)
        } else {
          get().clearMessages()
          set({
            sessionState: null,
            sessionStats: null,
            sessionLoading: false,
            activeSessionRuntimeId: null,
            piStatus: 'stopped',
            piPid: null,
            piError: null,
          })
        }
      }
      void get().refreshSessionList()
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.closeSessionError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  switchSession: async (path, projectPath) => {
    // Already on this session — avoid a full history reload. The explicit
    // sessionLoading check still handles a fast workspace switch that cleared
    // the view before the target runtime was bound.
    if (
      get().sessionState?.sessionFile === path &&
      !get().sessionLoading &&
      get().messages.length > 0
    ) {
      // A focus request outside chat is dropped, so open chat with it.
      set({ currentView: 'chat', composerFocusRequested: true })
      return
    }

    // Coalesce rapid clicks: only the last target starts hydration.
    pendingSwitchPath = path
    const gen = ++sessionLoadGeneration
    if (switchCoalesceTimer) {
      clearTimeout(switchCoalesceTimer)
      switchCoalesceTimer = null
    }
    if (switchCoalesceResolve) {
      const prev = switchCoalesceResolve
      switchCoalesceResolve = null
      prev()
    }
    await new Promise<void>((resolve) => {
      switchCoalesceResolve = resolve
      switchCoalesceTimer = setTimeout(() => {
        switchCoalesceTimer = null
        switchCoalesceResolve = null
        resolve()
      }, 40)
    })
    if (gen !== sessionLoadGeneration || pendingSwitchPath !== path) return

    const run = async (): Promise<void> => {
      if (gen !== sessionLoadGeneration || pendingSwitchPath !== path) return
      // The chat being left, read before the set() below replaces both fields
      // that name it. clearMessages needs it to capture a half-written turn.
      const leavingSession = get().sessionState?.sessionFile ?? null
      try {
        // Binding a different session is safe: its Pi process continues in the
        // background. Render the new target immediately; only hydration waits.
        set({
          sessionLoading: true,
          sessionState: null,
          sessionStats: null,
          activeSessionRuntimeId: null,
          // The cache is keyed by the session file, and the line above clears the
          // field that carries it. Remember the target here so the transcript can
          // be painted from cache before the round-trip answers.
          switchingToSessionFile: path,
          // The chat on screen is now the destination, so the composer must key
          // its draft and its queue to THAT chat from the first frame. Waiting
          // for the history to land left the box owned by the chat being left,
          // and the text typed during the wait was written to its draft and then
          // replaced when the landing re-keyed the box -- typing looked ignored.
          activeChatKey: localQueueKey(path, null),
          // Moving to a local session ends the relay binding. Without this the
          // composer would keep routing prompts to the other machine while the
          // transcript on screen belongs to a session on this one.
          activeRemoteRef: null,
          // The relay depth belongs to the chat being left; a local one has no cap.
          remoteHistory: null,
          // The dialog belongs to the runtime being left. Main retains its
          // origin and replays it when the user switches back.
          extensionUiRequest: null,
          todoState: null,
        })
        get().clearMessages(leavingSession)
        // Paint the transcript we already hold BEFORE binding the runtime. The
        // cache used to be consulted inside reloadActiveSession, which only runs
        // after this round-trip answers — so a cached chat still showed a spinner
        // for the whole bind, and switching felt as slow as a cold load.
        paintCachedTranscript(path, get().activeRemoteRef, set, get().messages)
        // The paragraph this chat was still writing when it was left goes back
        // into the streaming slots, so the chat looks exactly as it was rather
        // than as of its last committed message. Only a chat whose runtime is
        // still working gets it; see restoreLiveTurn.
        restoreLiveTurnInto(path, get().sessionRuntimes, set)
        // Nothing cached and no agent yet: read the session file. Without this a
        // chat whose process is still starting showed a spinner for a
        // conversation that was already on disk.
        if (get().messages.length === 0) await paintFromSessionFile(set, get, path)
        const result = await window.piDesktop.session.switch(path, projectPath) as SessionRuntimeInfo | { success?: boolean; error?: string } | null
        if (gen !== sessionLoadGeneration) return
        if (result && 'success' in result && result.success === false) {
          failSessionLoad(set, get, result.error ?? t('store.messages.cannotActivateSession'))
          return
        }
        const runtime = result && 'runtimeId' in result ? result : null
        applyActivatedRuntime(set, get, runtime, get().activeWorkspace?.id, { currentView: 'chat' })
      } catch (err) {
        reportSessionSwitchError(set, get, gen, err)
      }
    }

    switchPipeline = switchPipeline.then(run, run)
    await switchPipeline
  },

  /**
   * Activate a runtime by id. A file-less session has no path for
   * switchSession, so Quick Chat's "Open in Main" comes here.
   */
  activateRuntime: async (workspaceId, runtimeId) => {
    const intent = ++activationIntentGeneration
    const loadGen = sessionLoadGeneration
    const superseded = (): boolean => intent !== activationIntentGeneration || loadGen !== sessionLoadGeneration
    if (!(await get().confirmDiscardEditorChanges()) || superseded()) return false
    // A workspace switch keeps the old turn running in the background; only a
    // swap inside one workspace abandons it.
    const sameWorkspace = get().activeWorkspace?.id === workspaceId
    if (sameWorkspace && !(await get().confirmSessionChange('switch'))) return false
    if (superseded()) return false
    // The catch reads gen, so it is declared outside the try.
    let gen = 0
    try {
      if (!sameWorkspace) {
        if (!(await get().activateWorkspace(workspaceId, { awaitingSession: true, skipDirtyConfirm: true }))) return false
        if (intent !== activationIntentGeneration) return false
      }
      gen = ++sessionLoadGeneration
      const workspace = get().activeWorkspace
      if (!workspace || workspace.id !== workspaceId) return false
      beginSessionLoad(set, get, { currentView: 'chat' })
      const runtime = await window.piDesktop.session.activateRuntime(workspaceId, runtimeId)
      if (gen !== sessionLoadGeneration || !runtime) return false
      applyActivatedRuntime(set, get, runtime, workspaceId)
      return true
    } catch (err) {
      reportSessionSwitchError(set, get, gen, err)
      return false
    }
  },

  reloadActiveSession: async (options) => {
    const gen = sessionLoadGeneration
    const refreshList = options?.refreshList ?? true

    // A runtime that has not finished starting cannot answer get_messages —
    // its 'running' event re-runs this. Ending the loading state here would
    // flash the empty new-session view between the click and startup.
    //
    // The transcript is still available without it: Pi writes each message to
    // the session file as it commits, so a starting chat can show the history it
    // already holds instead of a spinner. That is the difference between a
    // restart reading as "the conversation is gone" and reading as "it is here,
    // the composer is not ready yet".
    if (get().piStatus !== 'running') {
      const pending = get().switchingToSessionFile ?? get().sessionState?.sessionFile
      // A remote chat's transcript lives on the other machine; only a local file
      // can be read here. The paint only ends the loading state when it found
      // something: a chat with no history yet keeps its spinner rather than
      // flashing the empty new-session view before startup finishes.
      if (pending && !get().activeRemoteRef) await paintFromSessionFile(set, get, pending)
      return
    }

    const loadId = ++historyLoadId
    const runtimeId = get().activeSessionRuntimeId
    const workspaceId = get().activeWorkspace?.id
    // Paint the transcript we already have before asking for it again: a tab
    // being cycled back to has almost always not changed, and waiting on the
    // round-trip is what made switching feel slow.
    const currentSessionFile = get().switchingToSessionFile ?? get().sessionState?.sessionFile
    const cached = currentSessionFile ? transcriptCache.get(transcriptKey(currentSessionFile)) : undefined
    // A cached entry records the count the Pi reported when it was filled. A
    // remote row reports a placeholder count rather than the real one, so its
    // cache can never be validated and must always refetch.
    const cachedIsLocal = !get().activeRemoteRef
    if (cached && cached.messages.length > 0 && get().messages.length === 0) {
      set({ messages: cached.messages })
    }
    const messagesAtStart = get().messages
    historyLoadingRuntime = runtimeId
    const isCurrent = (): boolean => loadId === historyLoadId && gen === sessionLoadGeneration &&
      runtimeId === get().activeSessionRuntimeId && workspaceId === get().activeWorkspace?.id
    set({ sessionLoading: true })
    void get().refreshSessionStats()

    // Skip the expensive fetch when the Pi has not moved on. get_messages ships
    // every body for the last MAX_MESSAGES_FOR_UI turns, and the renderer then
    // re-parses all of it in chunks; get_state ships a number. Trimming is a
    // pure function of the total count, so equal counts mean the same window.
    //
    // Asked directly rather than read from the store, and deliberately not
    // awaited before the store's own refresh: the switch path depends on that
    // refresh and the history fetch overlapping, and resolving it first makes
    // later broadcasts mistake a settled load for a pending one.
    //
    // Anything uncertain (no cached count, a remote row, a live turn) falls
    // through to the fetch, which stays the correctness path.
    let cacheIsCurrent = false
    if (cachedIsLocal && cached && cached.messages.length > 0 && !get().isStreaming &&
        !cached.stale &&
        typeof cached.total === 'number' && cached.total > 0) {
      try {
        const probe = await window.piDesktop.session.getState() as
          { success?: boolean; data?: { messageCount?: unknown } } | null
        if (!isCurrent()) return
        const probeCount = probe?.success ? probe.data?.messageCount : undefined
        cacheIsCurrent = typeof probeCount === 'number' && probeCount === cached.total
      } catch {
        // No answer is not an answer: fall through to the fetch.
        cacheIsCurrent = false
      }
    }
    if (cacheIsCurrent && cached) {
      set({
        messages: cached.messages,
        sessionLoading: false,
        promptHistory: promptHistoryFrom(cached.messages),
        activeChatKey: localQueueKey(currentSessionFile ?? null, runtimeId),
        switchingToSessionFile: null,
        localSessionBeforeRemote: null,
      })
      // The switch cleared sessionState, and that is where the model lives: the
      // picker reads sessionState.model, and assistant messages fall back to it
      // when an event omits its own. Skipping the fetch must not skip the state,
      // or the tab comes back showing no model at all.
      void get().refreshSessionState()
      if (refreshList) scheduleSessionListRefresh(get)
      if (loadId === historyLoadId) historyLoadingRuntime = null
      return
    }

    // Missed the cache: refill the session state as before, then fetch.
    void get().refreshSessionState()
    try {
      const response = await window.piDesktop.session.getMessages()
      if (!isCurrent()) return

      if (response && typeof response === 'object') {
        const resp = response as {
          success?: boolean
          data?: {
            messages?: unknown[]
            truncatedFromStart?: boolean
            totalMessageCount?: number
          }
        }
        if (resp.success && resp.data?.messages) {
          const rawMessages = resp.data.messages as unknown[]
          const shippedCount = rawMessages.length
          const loaded = await parseMessagesChunked(rawMessages, gen)
          if (loaded === null || !isCurrent()) return
          // A snapshot taken before a live commit must never replace that commit.
          // Recover missing pre-attach history at the next idle boundary instead.
          if (get().messages !== messagesAtStart || (get().isStreaming && messagesAtStart.length > 0)) {
            set({ sessionLoading: false, reattachedMidTurn: get().isStreaming })
            if (!get().isStreaming) void enqueueAttachBackfill(get)
            return
          }
          const truncated = resp.data.truncatedFromStart === true
          const total = typeof resp.data.totalMessageCount === 'number' ? resp.data.totalMessageCount : shippedCount
          // Surface a one-line notice when older turns were dropped for perf.
          // Use the raw shipped count (not parse survivors) for "latest N of M".
          if (truncated && shippedCount > 0) {
            loaded.unshift({
              id: generateId(),
              role: 'system',
              content: t('store.messages.truncatedHistory', { count: shippedCount, total }),
              timestamp: Date.now(),
            })
          }
          const messages = retainChatMessageIdentity(loaded, messagesAtStart)
          // Back in a turn that is still running: its unanswered tools are running.
          const reattached = get().isStreaming && get().reattachedMidTurn
          const finalMessages = withPromptRefusal(
            reattached ? markUnansweredToolCallsRunning(messages) : messages,
            runtimeId ? get().sessionRuntimes[runtimeId] : undefined
          )
          // Prefer the target recorded when the switch began: `sessionState`
          // was nulled at that point and only comes back once the engine
          // answers, so deriving the chat's identity from it here would collapse
          // the composer key (and every draft and queue behind it) to
          // `local-rt:unknown` whenever that answer had not landed yet.
          const sessionFile = get().switchingToSessionFile ?? get().sessionState?.sessionFile
          if (sessionFile) {
            const chars = finalMessages.reduce((sum, message) => sum + messageChars(message), 0)
            cacheTranscript(sessionFile, { messages: finalMessages, total, chars })
          }
          // Recall belongs to the chat, so it comes from the chat's own turns.
          set({
            messages: finalMessages,
            sessionLoading: false,
            // The task list lives on the branch stream, which a switched-to session
            // never replays, so a tab switch used to blank it. Its snapshots are also
            // in the todo tool results this transcript already holds, which is why it
            // can be recovered here without asking the engine for anything.
            todoState: todoFromMessages(finalMessages),
            promptHistory: promptHistoryFrom(finalMessages),
            activeChatKey: localQueueKey(sessionFile ?? null, get().activeSessionRuntimeId),
            // The switch has landed, so the pending target is no longer needed.
            switchingToSessionFile: null,
            // A local chat is on screen again, so there is nothing left to return
            // to. Clearing it is what stops a stale file resurrecting an older
            // chat the next time a remote session is opened.
            localSessionBeforeRemote: null,
          })
        } else {
          set({ sessionLoading: false })
        }
      } else {
        set({ sessionLoading: false })
      }
      if (refreshList) scheduleSessionListRefresh(get)
    } catch {
      if (isCurrent()) set({ sessionLoading: false })
    } finally {
      if (loadId === historyLoadId) historyLoadingRuntime = null
    }
  },

  openSessionItem: async (session) => {
    // A row marked remote lives on another machine: its `path` is a folder on
    // that machine, so opening it locally would either fail or, worse, match an
    // unrelated local folder. Its own marker is what distinguishes it — the
    // project-switch logic below assumes both sides share a filesystem.
    if (session.remote) {
      await get().openRemoteSession(session.remote)
      return
    }

    // Auto-switch workspace if the session is from a different project. Skip
    // the resume+history load — switchSession below loads the target session
    // once. Paths are compared the way main compares them (case-insensitive on
    // Windows): a casing mismatch here would route an existing workspace down
    // the create path, which main turns into a silent activation.
    const { activeWorkspace, workspaces } = get()
    const projectPath = session.projectPath
    if (projectPath && !(activeWorkspace && pathsEqual(activeWorkspace.path, projectPath))) {
      const matchingWs = workspaces.find((w) => pathsEqual(w.path, projectPath))
      if (matchingWs) {
        if (!(await get().activateWorkspace(matchingWs.id, { awaitingSession: true }))) return
      } else {
        await get().createWorkspace(session.projectName, projectPath)
        const newWs = get().workspaces.find((w) => pathsEqual(w.path, projectPath))
        if (newWs && !(await get().activateWorkspace(newWs.id, { awaitingSession: true }))) return
      }
    }
    // switchSession's working-workspace guard covers the live-turn cases from
    // here on: the turn's own session re-attaches instead of switching, and
    // opening a different session of a mid-turn workspace warns first.
    await get().switchSession(session.path, projectPath)
    // Bring the chat into view (may be on Settings/Notes/etc.). In-app
    // switches keep their remembered scroll position, so no force-to-bottom.
    get().setCurrentView('chat')
  },

  refreshSessionState: async () => {
    const requestId = ++sessionStateRequestId
    const gen = sessionLoadGeneration
    const runtimeId = get().activeSessionRuntimeId
    const workspaceId = get().activeWorkspace?.id
    try {
      const response = await window.piDesktop.session.getState()
      if (requestId !== sessionStateRequestId || gen !== sessionLoadGeneration ||
        runtimeId !== get().activeSessionRuntimeId || workspaceId !== get().activeWorkspace?.id) return
      if (response && typeof response === 'object') {
        const resp = response as { success?: boolean; data?: SessionState }
        if (resp.success && resp.data) {
          set({ sessionState: resp.data })
          void get().refreshSubagentTasks()
        }
      }
    } catch {
      // Silent failure
    }
  },

  // Seed OMP's running subagents and learn whether OMP reports them by event.
  // Called with every session-state refresh, so a chat switch re-seeds it.
  refreshSubagentTasks: async () => {
    const gen = sessionLoadGeneration
    const runtimeId = get().activeSessionRuntimeId
    if (!runtimeId) return
    try {
      const result = await window.piDesktop.subagents.list(runtimeId)
      if (gen !== sessionLoadGeneration || runtimeId !== get().activeSessionRuntimeId) return
      set((state) => ({
        subagentEventsSupported: result.supported,
        subagentTasks: result.supported ? applyOmpSubagentList(state.subagentTasks, result.tasks) : state.subagentTasks,
      }))
    } catch {
      // No list: the rows the events and tools gave stay as they are.
    }
  },

  selectSubagentTask: (id) => set({ selectedSubagentTaskId: id }),

  setSubagentTaskStatus: (id, status) =>
    set((state) => ({
      subagentTasks: state.subagentTasks.map((task) =>
        task.id === id && task.status !== status ? { ...task, status, currentTool: undefined } : task
      ),
    })),

  refreshSessionStats: async () => {
    try {
      const response = await window.piDesktop.session.getStats()
      if (response && typeof response === 'object') {
        const resp = response as { success?: boolean; data?: SessionStats }
        if (resp.success && resp.data) {
          set({ sessionStats: resp.data })
        }
      }
    } catch {
      // Silent failure
    }
  },

  refreshSessionList: async () => {
    if (sessionListRefreshInFlight) {
      sessionListRefreshQueued = true
      return
    }
    sessionListRefreshInFlight = true
    try {
      const list = await window.piDesktop.session.list()
      const sessionState = get().sessionState
      const activeWorkspace = get().activeWorkspace
      // A prompt on screen counts: the engine may not have recorded it yet.
      const activeHasContent =
        (sessionState?.messageCount ?? 0) > 0 || get().messages.some((message) => message.role === 'user')
      const hasActiveSession = activeHasContent && sessionState?.sessionFile
        ? list.some((item) => item.path === sessionState.sessionFile || item.sessionId === sessionState.sessionId)
        : false

      const sessionList = hasActiveSession
        ? list
        : activeHasContent && sessionState?.sessionFile
        ? [
            {
              path: sessionState.sessionFile,
              name: sessionState.sessionName,
              // The engine may not have written the file yet, so the preview is
              // the first prompt on screen until a list refresh reads the file.
              preview: get().messages.find((message) => message.role === 'user')?.content ?? null,
              sessionId: sessionState.sessionId,
              piSessionId: sessionState.sessionId,
              lastModified: Date.now(),
              messageCount: sessionState.messageCount,
              projectPath: activeWorkspace?.path ?? '',
              projectName: activeWorkspace?.name ?? '',
            },
            ...list,
          ]
        : list

      set({ sessionList })
    } catch {
      // Silent failure
    } finally {
      sessionListRefreshInFlight = false
      if (sessionListRefreshQueued) {
        sessionListRefreshQueued = false
        void get().refreshSessionList()
      }
    }
    // Remote sessions are appended AFTER the local list settles. They are not
    // files on this disk and their enumeration can take a round trip to the
    // relay, so failing or stalling there must never hide the local sessions.
    void get().refreshRemoteSessions().catch(() => undefined)
  },

  /**
   * Appends the paired Pi's sessions to the local list.
   *
   * Kept separate from `refreshSessionList` so a relay that is idle, unpaired,
   * or slow cannot delay or break local listing. The rows are ordinary
   * `SessionListItem`s carrying a `remote` marker, so the sidebar renders one
   * list and the user sees remote sessions in the same place as local ones.
   */
  refreshRemoteSessions: async () => {
    let rows: RemoteSessionRow[]
    try {
      rows = await window.piDesktop.relay.sessions()
    } catch (error) {
      // A failed refresh must not erase rows the user can see. The relay drops a
      // repeated `rooms_check` reply, so a transient timeout here is normal and
      // says nothing about the sessions still running on the paired Pi.
      console.warn('[relay] session refresh failed', error)
      // Rethrown so the caller can tell a failed refresh from an empty one: a
      // swallowed failure would look like "this machine has no sessions".
      throw error
    }
    const remote = rows.map((row) => row.session)
    // A room that dropped out of the roster is gone for good — the relay only
    // lists rooms that are live right now, and a reopened session gets a new
    // room id. Holding its transcript would pin a chat the user can no longer
    // reach against the cache budget. Local transcripts are untouched: they are
    // keyed by file paths and never appear here.
    const liveRooms = new Set(remote.map((row) => row.path))
    for (const key of [...transcriptCache.keys()]) {
      if (key.startsWith(REMOTE_TRANSCRIPT_PREFIX) && !liveRooms.has(key)) transcriptCache.delete(key)
    }
    set((state) => ({
      sessionList: [...state.sessionList.filter((item) => !item.remote), ...remote],
    }))
  },

  openRemoteSession: async (ref) => {
    if (!ref) return
    const gen = ++sessionLoadGeneration
    set({
      currentView: 'chat',
      sessionLoading: true,
      sessionState: null,
      sessionStats: null,
      activeSessionRuntimeId: null,
      extensionUiRequest: null,
    todoState: null,
      activeRemoteRef: ref,
      // Captured before `sessionState` is dropped below: leaving a remote chat for
      // a local project had no other record of which chat to restore, so the local
      // tab simply kept showing the remote transcript.
      //
      // Current chat first, remembered one last: remote→remote keeps the local chat
      // the user actually came from, while local→remote records the one on screen.
      localSessionBeforeRemote:
        get().switchingToSessionFile ??
        get().sessionState?.sessionFile ??
        get().localSessionBeforeRemote ??
        null,
    })
    get().clearMessages()
    // A remote chat is keyed the way its row is keyed: by the room it came
    // from. Cycling between two remote tabs went through a full re-sync every
    // time because nothing was retained for them; the transcript is exactly as
    // worth keeping as a local one, and the same budget covers both.
    paintCachedTranscript(remoteTranscriptKey(ref), null, set, get().messages)
    try {
      const result = await window.piDesktop.relay.openSession(ref)
      if (gen !== sessionLoadGeneration) return
      const remoteMessages = relayEventsToDisplayMessages(result.events)
      if (result.truncated) {
        // The Pi caps a sync at its own REMOTE_PI_SYNC_LIMIT (30 by default) and
        // the client cannot lift it: asking for more only earns the clamp. Say so
        // once, here, because an unexplained short transcript reads as data loss.
        remoteMessages.unshift({
          id: generateId(),
          role: 'system',
          content: t('store.messages.remoteHistoryTruncated', { count: result.events.length }),
          timestamp: Date.now(),
        })
      }
      // Remember what this room looked like so switching back is instant. A
      // truncated sync is cached too: it is what the Pi was willing to send, and
      // refetching would only earn the same clamp.
      cacheTranscript(remoteTranscriptKey(result.ref), {
        messages: remoteMessages,
        total: result.events.length,
        chars: remoteMessages.reduce((sum, message) => sum + messageChars(message), 0),
      })
      set({
        sessionLoading: false,
        activeRemoteRef: result.ref,
        messages: remoteMessages,
        promptHistory: promptHistoryFrom(remoteMessages),
        activeChatKey: remoteQueueKey(result.ref),
        remoteHistory: { shown: result.events.length, truncated: result.truncated },
        composerFocusRequested: true,
      })
    } catch (err) {
      if (gen !== sessionLoadGeneration) return
      set({ sessionLoading: false, ...idleTurnState() })
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.switchSessionError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  setSessionName: async (name) => {
    const sessionFile = get().sessionState?.sessionFile ?? null
    try {
      const response = await window.piDesktop.session.setName(name) as { success?: boolean } | null
      // Pi also emits `session_info_changed` for the new name; OMP sends no
      // event, so a confirmed rename is applied here. Both carry the same name.
      if (response?.success !== true) return
      set((state) => sessionNamePatch(state, sessionFile, name))
    } catch {
      // Silent failure
    }
  },

  loadForkMessages: async () => {
    try {
      const raw = await window.piDesktop.session.getForkMessages()
      set({ forkMessages: normalizeForkMessages(raw) })
    } catch {
      set({ forkMessages: [] })
    }
  },

  forkFrom: async (entryId) => {
    if (!(await get().confirmSessionChange('fork'))) return false
    const result = await runSessionCommand(get, () => window.piDesktop.session.fork(entryId),
      (detail) => t('store.messages.forkError', { detail }))
    if (!result) return false
    await get().reloadActiveSession()
    // An extension can cancel the fork; the session then stays where it was.
    return result.data?.cancelled !== true
  },

  branchFromMessage: async (messageId) => {
    let point: ForkPoint
    try {
      point = await forkPointOfMessage(get, messageId)
    } catch (err) {
      reportChatError(get, (detail) => t('store.messages.forkError', { detail }), err)
      return false
    }
    return get().forkFrom(point.entryId)
  },

  editAndResend: async (messageId, text) => {
    try {
      const point = await forkPointOfMessage(get, messageId)
      const title = sessionTitleForFork(get().sessionState?.sessionName, get().messages)
      if (!(await get().forkFrom(point.entryId))) return false
      // The fork starts with the same first message, so unnamed it would list
      // under the same title as the session it came from.
      if (title) {
        await get().setSessionName(t('store.messages.editedSessionName', { title: truncateTitle(title, EDITED_TITLE_MAX_CHARS) }))
      }
    } catch (err) {
      reportChatError(get, (detail) => t('store.messages.editResendError', { detail }), err)
      return false
    }
    await get().sendPrompt(text)
    return true
  },

  cloneBranch: async () => {
    if (!(await get().confirmSessionChange('clone'))) return
    const result = await runSessionCommand(get, () => window.piDesktop.session.clone(),
      (detail) => t('store.messages.cloneError', { detail }))
    if (result) await get().reloadActiveSession()
  },

  // ─── Model ────────────────────────────────────────────────────────────

  setModel: async (provider, modelId) => {
    // A remote session runs the other machine's model; the local picker would
    // retune this PC's Pi and silently leave the visible turn unchanged.
    if (get().activeRemoteRef) {
      await get().runRemoteAction('model_set', { provider, modelId })
      return true
    }
    try {
      // The runtime stopped after the picker listed: keep the choice for the next start.
      if (get().piStatus !== 'running') {
        await get().saveDefaultModel(provider, modelId)
        return true
      }
      const response = await window.piDesktop.model.set(provider, modelId) as { success?: boolean; error?: string } | null
      if (!response?.success) throw new Error(response?.error ?? t('store.messages.unknownError'))
      try {
        await get().saveDefaultModel(provider, modelId)
      } catch {
        // Non-fatal — model still applied for this session.
      }
      set({ composerFocusRequested: true })
      get().refreshSessionState()
      return true
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.modelError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
      return false
    }
  },

  // Remember for next Pi start / home composer (settings defaults).
  saveDefaultModel: async (provider, modelId) => {
    const updated = await window.piDesktop.settings.save({
      defaultProvider: provider,
      defaultModel: modelId,
    })
    set({ settings: updated })
  },

  cycleModel: async () => {
    try {
      await window.piDesktop.model.cycle()
      get().refreshSessionState()
    } catch {
      // Silent failure
    }
  },

  listModels: async () => {
    // With a remote session open the catalog belongs to the other machine; the
    // local list would offer models that Pi cannot run. Mapped into the same
    // ModelInfo shape so the picker renders either source identically.
    if (get().activeRemoteRef) {
      const remote = await get().listRemoteModels()
      return remote.map((model) => ({
        id: model.id,
        name: model.name || model.id,
        api: 'relay',
        provider: model.provider,
        baseUrl: '',
        reasoning: model.reasoning === true,
        input: ['text'],
        thinking: { efforts: [] },
        contextWindow: model.context_window ?? 0,
        maxTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }))
    }
    const isCurrent = captureChatScope(get)
    // The picker is also usable on a fresh composer. Starting the runtime
    // discovers the engine's real catalog without sending a prompt; like every
    // renderer start it opens what the chat shows (see startPi).
    if (get().piStatus !== 'running') await get().startPi()
    if (!isCurrent() || get().piStatus !== 'running') {
      throw new Error(t('models.selector.loadFailed'))
    }
    const response = (await window.piDesktop.model.listAvailable()) as {
      success?: boolean
      data?: { models?: ModelInfo[] }
    } | null
    if (!isCurrent() || !response?.success || !Array.isArray(response.data?.models)) {
      throw new Error(t('models.selector.loadFailed'))
    }
    return response.data.models
  },

  // ─── Thinking ─────────────────────────────────────────────────────────

  setThinkingLevel: async (level) => {
    if (get().activeRemoteRef) {
      // The local slider must not retune a Pi on another machine.
      await get().runRemoteAction('thinking_set', { level })
      return true
    }
    try {
      const response = await window.piDesktop.thinking.setLevel(level) as { success?: boolean } | null
      if (!response?.success) return false
    } catch {
      return false
    }
    try {
      set({ settings: await window.piDesktop.settings.save({ defaultThinkingLevel: level }) })
    } catch {
      // The level applied; only saving it as the default failed.
    }
    await get().refreshSessionState()
    return true
  },

  cycleThinkingLevel: async () => {
    try {
      const response = await window.piDesktop.thinking.cycleLevel() as { success?: boolean } | null
      if (!response?.success) return
      const state = await window.piDesktop.session.getState() as { success?: boolean; data?: SessionState } | null
      if (state?.success && state.data?.thinkingLevel) {
        try {
          const updated = await window.piDesktop.settings.save({ defaultThinkingLevel: state.data.thinkingLevel })
          set({ settings: updated })
        } finally {
          await get().refreshSessionState()
        }
      }
    } catch {
      // Silent failure
    }
  },

  compactContext: async () => {
    // Compacting the local Pi while viewing a remote session would shrink the
    // wrong machine's context and leave the visible transcript untouched.
    if (get().activeRemoteRef) {
      await get().runRemoteAction('session_compact')
      return
    }
    const runtimeId = get().activeSessionRuntimeId
    const startsBefore = compactionStarts
    // Spin at once: the engine's compaction_start can take a moment to arrive.
    setCompacting(set, true)
    let failure: string | null = null
    try {
      const response = (await window.piDesktop.session.compact()) as PiResponseEvent | null
      if (response?.success === false) failure = response.error || t('store.messages.unknownError')
    } catch (err) {
      failure = formatIpcError(err)
    }
    if (runtimeId !== get().activeSessionRuntimeId) return
    // After a compaction_start, compaction_end owns the spinner and the notice
    // (a timed-out command means the compaction still runs). Without one, the
    // engine refused the command, or it reports compaction only in its reply.
    if (compactionStarts === startsBefore) {
      setCompacting(set, false)
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: failure ? t('store.messages.error', { detail: failure }) : t('store.messages.contextCompacted'),
        timestamp: Date.now(),
      })
    }
    void get().refreshSessionState()
    void get().refreshSessionStats()
  },

  // ─── UI ───────────────────────────────────────────────────────────────

  setCurrentView: (view) => set({ currentView: view }),
  // Lifted into the store so the scope survives SessionPanel remounts (it
  // unmounts on every navigation) and so sidebar entry points can set it.
  setSessionsScope: (scope) => set({ sessionsScope: scope }),
  // A direct global entry point (slash command) clears project/session scope.
  // Closing merely hides the panel and PRESERVES the scope so a reopen stays in
  // the same project or session.
  setWorkflowPanelOpen: (open) =>
    set((state) => ({
      workflowPanelOpen: open,
      workflowPanelFilter: open ? null : state.workflowPanelFilter,
      workflowPanelWorkspaceId: open ? null : state.workflowPanelWorkspaceId,
    })),
  openWorkflowRunsForSession: (sessionId) => set({
    workflowPanelOpen: true,
    workflowPanelFilter: sessionId,
    workflowPanelWorkspaceId: null,
  }),
  // Project/workspace scope for the sidebar Activity entry. null = global.
  // The signature is null-widened: the Tools entry opens the global list with
  // an explicit null (the same value a direct global open falls back to).
  openWorkflowRunsForWorkspace: (workspaceId: string | null) => set({
    workflowPanelOpen: true,
    workflowPanelFilter: null,
    workflowPanelWorkspaceId: workspaceId,
  }),
  refreshWorkflowRuns: async () => {
    try {
      const workflowRuns = await window.piDesktop.workflows.list()
      set({ workflowRuns })
    } catch {
      set({ workflowRuns: [] })
    }
  },
  requestChatScrollToBottom: () =>
    set((state) => ({ chatScrollBottomNonce: state.chatScrollBottomNonce + 1 })),
  setChatSidePanel: async (panel) => {
    // A panel that hides the preview unmounts a dirty FilePreview, so it asks
    // first. The file tree leaves the editor mounted beside it.
    if (sidePanelHidesPreview(panel)) {
      if (!(await get().confirmDiscardEditorChanges())) return false
      set({ chatSidePanel: panel, editorDirty: false })
      return true
    }
    set({ chatSidePanel: panel })
    return true
  },

  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),

  toggleTerminal: () => set((state) => ({ terminalOpen: !state.terminalOpen })),

  showEditorTerminal: (workspaceId) =>
    set((state) => ({ ...withEditorTerminal(state, workspaceId), terminalOpen: true, currentView: 'chat' })),

  closeEditorTerminal: (workspaceId) => set((state) => withoutEditorTerminal(state, workspaceId)),

  setShownTerminalSlot: (workspaceId, slot) =>
    set((state) => ({ shownTerminalSlot: { ...state.shownTerminalSlot, [workspaceId]: slot } })),

  toggleReview: () => set((state) => ({ reviewOpen: !state.reviewOpen })),

  loadSettings: async () => {
    try {
      const settings = await window.piDesktop.settings.getAll()
      set({ settings })

      // User themes are optional: when the list fails, the built-in themes,
      // font size, and language below must still apply.
      try {
        const { themes, warnings } = await window.piDesktop.themes.list()
        for (const warning of warnings) {
          console.warn(warning)
        }
        setUserThemes(themes)
      } catch (error) {
        console.warn('[settings] user themes unavailable', error)
      }

      applyThemeSettings(settings)
      rememberBootTheme(settings)
      // Re-apply on OS light/dark changes while the app is open, but only
      // when the effective (draft or saved) theme is 'system'.
      watchSystemTheme(() => {
        const state = get()
        return state.settingsDraft.theme ?? state.settings?.theme ?? 'system'
      })

      // Apply font size
      document.documentElement.style.fontSize = `${settings.fontSize}px`
      applyUiFont(settings.uiFontFamily)

      // Settings reload after each save, so this also applies a changed language.
      await applyLanguageSetting(settings.language)
    } catch {
      // Silent failure
    }
  },

  setSettingsDraft: (patch) =>
    set((state) => ({ settingsDraft: { ...state.settingsDraft, ...patch } })),

  setPermissionRulesDraft: (scope, rules) =>
    set((state) => ({ permissionRulesDrafts: { ...state.permissionRulesDrafts, [scope]: rules } })),

  clearSettingsDraft: () =>
    set({ settingsDraft: {}, permissionRulesDrafts: { global: null, workspace: null } }),

  setPermissionMode: async (mode) => {
    if (!(await get().confirmSessionChange('permissionMode'))) return
    const updated = await window.piDesktop.settings.save({ permissionMode: mode })
    set({ settings: updated })
    if (get().piStatus === 'running') {
      await get().restartPi()
    }
    await get().applyPermissionModeToSessions()
  },

  updateSkillGroups: async (change) => {
    const current = get().settings
    if (!current) return
    // Shown at once and saved after, so quick edits (collapse, then move)
    // each build on the last one instead of on a save still in flight.
    const skillGroups = change(current.skillGroups)
    set({ settings: { ...current, skillGroups } })
    try {
      const updated = await window.piDesktop.settings.save({ skillGroups })
      if (get().settings?.skillGroups === skillGroups) set({ settings: updated })
    } catch {
      await get().loadSettings()
    }
  },

  saveSidebarWidth: async (width) => {
    // Called once when a drag ends, never per mousemove — the live width is local
    // to the sidebar so dragging does not write settings.json on every pixel.
    const updated = await window.piDesktop.settings.save({
      sidebarWidth: clampSidebarWidth(width),
    })
    set({ settings: updated })
  },

  toggleSessionGroupCollapsed: async (projectPath) => {
    const current = get().settings?.collapsedSessionGroups ?? []
    const next = current.includes(projectPath)
      ? current.filter((p) => p !== projectPath)
      : [...current, projectPath]
    const updated = await window.piDesktop.settings.save({ collapsedSessionGroups: next })
    set({ settings: updated })
  },

  saveBrowserPaneUrl: async (workspacePath, url) => {
    const current = get().settings?.browserPaneUrls ?? {}
    if (!isBrowserPaneUrl(url) || current[workspacePath] === url) return
    const updated = await window.piDesktop.settings.save({ browserPaneUrls: { ...current, [workspacePath]: url } })
    set({ settings: updated })
  },

  loadCommands: async () => {
    try {
      const loaded = normalizePiCommands(await window.piDesktop.piCommands.list())
      // The engine answers with nothing until it is running, and a boot-time load
      // races the spawn. An empty answer is retried rather than cached, or the
      // composer would offer no slash commands for the rest of the session.
      if (loaded.length === 0 && get().commands.length === 0 && (await retryCommandCatalog())) {
        set({ commands: normalizePiCommands(await window.piDesktop.piCommands.list()) })
        return
      }
      set({ commands: loaded })
    } catch {
      set({ commands: [] })
    }
  },

  // ─── Event Handling ───────────────────────────────────────────────────

  handlePiEvent: (event) => {
    lastAgentEventAt = Date.now()
    // A task list lives in the branch, not in the transcript, so it is folded here
    // BEFORE the remote-session guard below: the todo entries describe this Pi, and
    // a user who switched a tab mid-turn must still find their list when they
    // switch back.
    // The todo list belongs to a session, so it is only folded when the event is that
    // session's — a background chat's task list must not replace the one on screen.
    const eventSession = (event as { sessionPath?: unknown }).sessionPath
    const onScreenSession = get().sessionState?.sessionFile ?? get().switchingToSessionFile ?? null
    // Anything produced by another chat is dropped here, at the very top, before it can
    // touch shared state. `switchingToSessionFile` stands in while a switch is in flight,
    // so the chat being opened is what admits its own events.
    if (
      typeof eventSession === 'string' &&
      eventSession !== '' &&
      onScreenSession !== null &&
      !pathsEqual(eventSession, onScreenSession)
    ) {
      return
    }
    const foldedTodos = foldTodoEvent(get().todoState, event as unknown as TodoSourceEntry)
    if (foldedTodos) set({ todoState: foldedTodos })
    // A remote session on screen is not this Pi. Its turn events describe a
    // conversation the user is not looking at, and letting them through drives
    // the shared streaming state — the chat would keep rendering the local
    // turn's bubble over the remote transcript until that turn ended, which is
    // exactly the stall seen when switching tabs mid-answer. The local turn
    // keeps running in the background; switching back re-reads its history.
    // Signals that are not turn content (status, session name, config) still
    // apply, because they describe the runtime the tabs are showing.
    // Checked BEFORE the stream-restart probe below: that probe would otherwise
    // mark the remote view as streaming on the first local delta.
    if (get().activeRemoteRef && !REMOTE_SAFE_EVENTS.has(event.type)) return
    if (
      (event.type === 'message_update' || event.type === 'tool_execution_start' || event.type === 'tool_execution_update') &&
      !get().isStreaming
    ) {
      // An attach can miss agent_start. Live output is stronger evidence than
      // a runtime snapshot that is still loading.
      set({ isStreaming: true, reattachedMidTurn: true })
    }
    switch (event.type) {
      case 'message_start': {
        // User messages can enter the session without passing through this
        // GUI — pi-nvim and other socket/extension bridges inject prompts
        // directly inside the Pi process. Render those here, or the thread
        // shows only the assistant's replies. Our own prompts arrive on this
        // event too, but sendPrompt already rendered them at send time, so a
        // matching pending echo means skip. Assistant-role message_start is
        // ignored: assistant content renders via message_update / message_end.
        const startedMessage = (event as PiMessageStartEvent).message
        if (startedMessage && (startedMessage as { role?: unknown }).role === 'user') {
          const parsed = parseChatMessage(startedMessage)
          if (parsed && parsed.content.trim() && !consumeLocalEcho(parsed.content)) {
            get().addMessage(parsed)
            // Mirror sendPrompt's turn-start state so the external turn gets
            // a live streaming bubble instead of content appearing only at
            // message_end. agent_end clears isStreaming as usual. When a turn
            // is already streaming (an external steer injected mid-turn), the
            // in-progress content and tool-call state must survive.
            if (!get().isStreaming) {
              set({
                isStreaming: true,
                streamingContent: '',
                streamingThinking: '',
                streamingToolCalls: new Map(),
              })
            }
            get().addTimelineEvent({
              id: generateId(),
              type: 'system',
              timestamp: Date.now(),
              title: t('timeline.externalPromptReceived'),
              status: 'success',
            })
          }
        }
        // An extension's message has no `role: 'user'`, so the branch above
        // skipped it: `/remote-pi pair` sent its QR and code this way and the
        // GUI showed nothing until the session was reopened.
        //
        // The LIVE shape is `{ role: 'custom', customType, … }` — `agent-session.js`
        // builds it in `sendCustomMessage` — while the SAVED record is
        // `{ type: 'custom_message', customType, … }`. Checking only the saved
        // spelling is why the first fix for this did nothing.
        const extensionMessage = startedMessage as
          | { type?: unknown; role?: unknown; customType?: unknown }
          | undefined
        if (
          (extensionMessage?.type === 'custom_message' || extensionMessage?.role === 'custom') &&
          typeof extensionMessage.customType === 'string'
        ) {
          const parsed = parseAgentMessage(startedMessage)
          if (parsed && parsed.content.trim()) get().addMessage(parsed)
        }
        break
      }

      case 'message_update':
        handleMessageUpdate(event as PiMessageUpdateEvent, set, get)
        break

      case 'message_end': {
        const endedMessage = (event as { message?: Record<string, unknown> }).message
        // Tool results and user echoes do not finish the assistant stream.
        // In particular, other tools may still be executing in parallel.
        if (endedMessage?.role !== 'assistant') break
        // The transcript just changed, so the cached copy of THIS session can
        // no longer be trusted as current. It is kept rather than dropped: it
        // still paints instantly when the user cycles back, and the switch path
        // sees `stale` and refetches to reconcile. Dropping it here made every
        // session that had run a turn refetch from cold on the next switch.
        markTranscriptStale(get().sessionState?.sessionFile)
        handleTurnComplete(set, endedMessage, false)
        // The turn is now in the live transcript, and that transcript is what
        // the user has read. Record it, so the paint on the way back shows this
        // answer instead of the conversation as of the last fetch.
        rememberLiveTranscript(get().sessionState?.sessionFile, get().messages)
        // Its text is committed, so the captured fragment would be a duplicate.
        forgetLiveTurn(get().sessionState?.sessionFile)
        // turn_end re-delivers the same message, so errors surface only here.
        const turnError = turnErrorText(endedMessage)
        turnFailed = turnError !== null
        addEventNotice(event, get)
        get().addTimelineEvent({
          id: generateId(),
          type: 'assistant_message',
          timestamp: Date.now(),
          title: turnError ? t('timeline.assistantResponseFailed') : t('timeline.assistantResponseComplete'),
          status: turnError ? 'error' : 'success',
        })
        break
      }

      case 'turn_end':
        handleTurnComplete(set, (event as { message?: Record<string, unknown> }).message, true)
        break

      case 'agent_start': {
        agentRunStarts += 1
        turnFailed = false
        // A fresh turn means real stream context from its first byte — any
        // pending mid-turn-attach backfill was already handled at agent_end.
        set({ isStreaming: true, reattachedMidTurn: false })
        get().addTimelineEvent({
          id: generateId(),
          type: 'system',
          kind: 'agent-run',
          timestamp: Date.now(),
          title: t('timeline.agentStarted'),
          status: 'running',
        })
        // A turn this window did not prompt (a queued or external prompt) can
        // also be a new session's first. The fresh session state names its file.
        if (!isActiveSessionListed(get())) {
          void get().refreshSessionState().then(() => scheduleSessionListRefresh(get))
        }
        break
      }

      case 'agent_end':
        handleTurnComplete(set, undefined, true)
        set((state) => ({
          isStreaming: false,
          // Close out the matching agent-run entry so its spinner stops.
          // Without this, the run-state indicator on the start entry
          // persists forever even after the agent completes.
          timelineEvents: closeMostRecentRunning(state.timelineEvents, (e) => e.kind === 'agent-run', 'success'),
        }))
        get().refreshSessionStats()
        // Pi writes a new session's file only after its first assistant
        // message, so a finished turn is when the session lists can show it.
        // The fresh session state names that file and its message count.
        void get().refreshSessionState().then(() => scheduleSessionListRefresh(get))
        get().addTimelineEvent({
          id: generateId(),
          type: 'system',
          timestamp: Date.now(),
          title: t('timeline.agentFinished'),
          status: 'success',
        })
        // Attached mid-turn and the turn just ended: the stream buffers never
        // held the full response, so pull the finished messages from the
        // session instead of leaving the pre-attach view on screen.
        if (get().reattachedMidTurn) {
          set({ reattachedMidTurn: false })
          void enqueueAttachBackfill(get)
        }
        {
          // A background turn's end names its own chat; settling the visible one
          // would send the wrong conversation's queued message.
          const ended = (event as { backgroundWorkspaceId?: string }).backgroundWorkspaceId
          if (ended) {
            const key = Object.keys(get().sendQueues).find((candidate) =>
              candidate.startsWith('local:') || candidate.startsWith('local-rt:')
                ? get().sessionRuntimes[candidate.replace(/^local-rt:/, '')]?.workspaceId === ended
                : false)
            if (key) settleSendQueue(set, get, turnFailed, key)
          } else {
            settleSendQueue(set, get, turnFailed)
          }
        }
        break

      case 'tool_execution_start':
        handleToolStart(event as PiToolExecutionStartEvent, set)
        get().addTimelineEvent({
          id: generateId(),
          type: 'tool_start',
          timestamp: Date.now(),
          title: t('timeline.tool', { tool: (event as PiToolExecutionStartEvent).toolName }),
          detail: JSON.stringify((event as PiToolExecutionStartEvent).args).slice(0, 200),
          status: 'running',
          metadata: { toolCallId: (event as PiToolExecutionStartEvent).toolCallId },
        })
        break

      case 'tool_execution_update':
        handleToolUpdate(event as PiToolExecutionUpdateEvent, set)
        break

      case 'tool_execution_end': {
        handleToolEnd(event as PiToolExecutionEndEvent, set)
        const toolEvent = event as PiToolExecutionEndEvent
        set((state) => ({
          // Close out the matching tool_start entry (paired by toolCallId)
          // so its spinner stops.
          timelineEvents: closeMostRecentRunning(state.timelineEvents, (e) =>
            e.type === 'tool_start' &&
            (e.metadata as Record<string, unknown> | undefined)?.toolCallId === toolEvent.toolCallId
          , toolEvent.isError ? 'error' : 'success'),
        }))
        get().addTimelineEvent({
          id: generateId(),
          type: 'tool_end',
          timestamp: Date.now(),
          title: t('timeline.tool', { tool: toolEvent.toolName }),
          status: toolEvent.isError ? 'error' : 'success',
          metadata: { toolCallId: toolEvent.toolCallId },
        })
        break
      }

      case 'queue_update':
        handleQueueUpdate(event as PiQueueUpdateEvent, set)
        break

      case 'compaction_start':
      case 'compaction_end': {
        const ended = event.type === 'compaction_end' ? (event as PiCompactionEndEvent) : null
        if (!ended) compactionStarts++
        setCompacting(set, !ended)
        addEventNotice(event, get)
        get().addTimelineEvent({
          id: generateId(),
          type: 'compaction',
          timestamp: Date.now(),
          title: ended ? t('timeline.compactionComplete') : t('timeline.compactionStarted'),
          status: !ended ? 'running' : ended.errorMessage ? 'error' : 'success',
        })
        // Context usage changes with every compaction, manual or automatic.
        if (ended) {
          void get().refreshSessionState()
          void get().refreshSessionStats()
        }
        break
      }

      case 'auto_retry_start':
      case 'auto_retry_end':
        addEventNotice(event, get)
        if (event.type === 'auto_retry_end' && !(event as PiAutoRetryEndEvent).success) {
          set({ isStreaming: false })
          get().refreshSessionStats()
        }
        get().addTimelineEvent({
          id: generateId(),
          type: 'retry',
          timestamp: Date.now(),
          title: event.type === 'auto_retry_start' ? t('timeline.retryAttempt', { attempt: (event as PiAutoRetryStartEvent).attempt }) : t('timeline.retryComplete'),
          status: event.type === 'auto_retry_start' ? 'running' : ((event as PiAutoRetryEndEvent).success ? 'success' : 'error'),
        })
        break

      case 'available_commands_update':
        set({ commands: normalizePiCommands((event as { commands?: unknown }).commands) })
        break

      case 'command_output':
        addEventNotice(event, get)
        break

      case 'prompt_result': {
        // Before any turn started for it, the prompt ran none: a refusal after
        // admission (its error reaches no message_end), a finished command, or a stop.
        if (latestPrompt?.generation === sessionLoadGeneration && latestPrompt.runsAtSend === agentRunStarts) {
          endTurnWithoutAgent(set, get, promptResultRefusal(event as PiPromptResultEvent)?.reason)
        }
        break
      }

      case 'subagent_lifecycle':
        set((state) => ({ subagentTasks: applyOmpLifecycle(state.subagentTasks, event.payload) }))
        break

      case 'subagent_progress':
        set((state) => ({ subagentTasks: applyOmpProgress(state.subagentTasks, event.payload) }))
        break

      case 'config_update':
        void get().refreshSessionState()
        break

      case 'extension_ui_request': {
        const uiEvent = event as PiExtensionUiRequest
        if (uiEvent.method === 'open_url') {
          const url = uiEvent.launchUrl ?? uiEvent.url
          if (url) void window.piDesktop.system.openExternal(url)
        } else if (uiEvent.method === 'cancel') {
          set((state) => state.extensionUiRequest?.id === uiEvent.targetId ? { extensionUiRequest: null } : state)
        } else if (uiEvent.method === 'setWidget') {
          // pi-subagents reports background runs as one JSON line. Its inspect
          // replies are consumed in main; other widgets have no surface yet.
          if (uiEvent.widgetKey === PI_ASYNC_WIDGET_KEY) {
            const snapshot = tasksFromPiAsyncWidget(uiEvent.widgetLines)
            if (snapshot) set((state) => ({ subagentTasks: replacePiAsyncRuns(state.subagentTasks, snapshot) }))
          }
        } else if (uiEvent.method === 'setStatus') {
          set((state) => {
            const key = uiEvent.statusKey ?? 'default'
            if (uiEvent.statusText === undefined) {
              const { [key]: _removed, ...rest } = state.extensionStatuses
              return { extensionStatuses: rest }
            }
            return {
              extensionStatuses: {
                ...state.extensionStatuses,
                [key]: uiEvent.statusText,
              },
            }
          })
        } else if (uiEvent.method === 'set_editor_text') {
          // A command that wants to hand the user text to read or edit writes it
          // into the composer. Dropping it made such a command look like it did
          // nothing, which is how an extension's report went missing entirely.
          const text = uiEvent.text
          if (typeof text === 'string' && text.length > 0) {
            set((state) => ({
              currentView: state.currentView === 'home' ? 'home' : 'chat',
              pendingInsert: { text, nonce: Date.now(), replace: true },
            }))
          }
        } else if (uiEvent.method === 'setTitle') {
          // Fire-and-forget: nothing to store in state.
        } else if (uiEvent.method === 'notify') {
          // Toast slot: kept apart from the dialog slot so a notification can
          // never clobber an unanswered blocking prompt.
          set({ extensionNotify: uiEvent })
        } else if (BLOCKING_UI_METHODS.has(uiEvent.method)) {
          set({ extensionUiRequest: uiEvent })
        }
        break
      }

      case 'session_info_changed':
      case 'session_info_update': {
        // Live title update (auto-title extension, /name, or our rename).
        // Apply the new name directly to the active session's state + list row
        // so both the Current Session panel and its Recent row update instantly,
        // with no file read or RPC round-trip.
        const info = event as { name?: unknown; title?: unknown; sessionId?: unknown }
        const rawName = info.name ?? info.title
        const newName = (typeof rawName === 'string' && rawName.trim()) || null
        set((state) => sessionNamePatch(
          state,
          state.sessionState?.sessionFile ?? null,
          newName,
          typeof info.sessionId === 'string' ? info.sessionId : undefined
        ))
        break
      }

      case 'status_change': {
        const statusEvent = event as unknown as PiStatus
        set({
          piStatus: statusEvent.status,
          piStartupPhase: statusEvent.startupPhase ?? null,
          piPid: statusEvent.pid,
          piError: statusEvent.error,
          ...(statusEvent.engine ? { piEngine: statusEvent.engine } : {}),
        })
        if ((statusEvent.status === 'stopped' || statusEvent.status === 'error') && get().isStreaming) {
          handleTurnComplete(set, undefined, true)
          set({ isStreaming: false, reattachedMidTurn: false })
        }
        if (statusEvent.status === 'running') {
          get().loadCommands()
          get().loadSkills()
        }
        break
      }
    }
  },

  respondExtensionUi: (id, response) => {
    const { extensionUiRequest, remotePromptIds } = get()
    if (!extensionUiRequest || extensionUiRequest.id !== id) return

    // A remote prompt is answered over the relay, never through the local ui
    // channel: the local id namespace belongs to this machine's Pi and a stray
    // answer there would resolve an unrelated turn.
    const origin = remotePromptIds[id]
    if (origin) {
      const payload =
        extensionUiRequest.method === 'confirm'
          ? { confirmed: !!response.confirmed }
          : { value: String(response.value ?? '') }
      void window.piDesktop.relay
        .respondExtensionUi(id, payload as never, origin.peer)
        .catch((error: unknown) => {
          get().addMessage({
            id: generateId(),
            role: 'system',
            content: t('store.messages.respondError', {
              detail: error instanceof Error ? error.message : String(error),
            }),
            timestamp: Date.now(),
          })
        })
      set((state) => {
        const next = { ...state.remotePromptIds }
        delete next[id]
        return { extensionUiRequest: null,
    todoState: null, remotePromptIds: next }
      })
      return
    }

    if (extensionUiRequest.method === 'confirm') {
      window.piDesktop.ui.respondConfirm(id, !!response.confirmed)
    } else if (extensionUiRequest.method === 'select' || extensionUiRequest.method === 'input' || extensionUiRequest.method === 'editor') {
      window.piDesktop.ui.respondInput(id, String(response.value ?? ''))
    }

    set({ extensionUiRequest: null })
  },

  runRemoteAction: async (name, payload) => {
    try {
      await window.piDesktop.relay.action(name, payload)
      // The action's visible effects (new history, compaction notice, a model
      // broadcast) arrive as ordinary frames, so nothing is applied here.
    } catch (error) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.actionError', {
          action: name,
          detail: error instanceof Error ? error.message : String(error),
        }),
        timestamp: Date.now(),
      })
    }
  },

  listRemoteModels: async () => {
    try {
      const result = await window.piDesktop.relay.listModels()
      return result.models
    } catch {
      // An empty list is the honest answer: the picker then shows nothing rather
      // than a stale catalog from the other machine.
      return []
    }
  },

  respondAskFlow: (id, answers, mode = 'submit') => {
    const { extensionUiRequest, remotePromptIds } = get()
    if (!extensionUiRequest || extensionUiRequest.id !== id) return
    const flowId = extensionUiRequest.ask?.flow_id
    if (!flowId) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.respondError', { detail: 'this prompt has no pi-ask flow' }),
        timestamp: Date.now(),
      })
      return
    }
    // Only a remote flow is answerable here: the local TUI owns its own dialog,
    // and a second submitter would race it for the single response pi-ask accepts.
    const origin = remotePromptIds[id]
    if (!origin) return
    void window.piDesktop.relay
      .respondExtensionUi(
        id,
        { ask: { flow_id: flowId, kind: 'answer', mode, answers } },
        origin.peer,
      )
      .catch((error: unknown) => {
        get().addMessage({
          id: generateId(),
          role: 'system',
          content: t('store.messages.respondError', {
            detail: error instanceof Error ? error.message : String(error),
          }),
          timestamp: Date.now(),
        })
      })
    set((state) => {
      const next = { ...state.remotePromptIds }
      delete next[id]
      return { extensionUiRequest: null,
    todoState: null, remotePromptIds: next }
    })
  },

  cancelAskFlow: (id) => {
    const { extensionUiRequest, remotePromptIds } = get()
    if (!extensionUiRequest || extensionUiRequest.id !== id) return
    const flowId = extensionUiRequest.ask?.flow_id
    const origin = remotePromptIds[id]
    if (flowId && origin) {
      void window.piDesktop.relay
        .respondExtensionUi(id, { ask: { flow_id: flowId, kind: 'cancel' } }, origin.peer)
        .catch((error: unknown) => {
          get().addMessage({
            id: generateId(),
            role: 'system',
            content: t('store.messages.respondError', {
              detail: error instanceof Error ? error.message : String(error),
            }),
            timestamp: Date.now(),
          })
        })
    }
    set((state) => {
      const next = { ...state.remotePromptIds }
      delete next[id]
      return { extensionUiRequest: null,
    todoState: null, remotePromptIds: next }
    })
  },

  dismissExtensionUi: () => {
    const { extensionUiRequest, remotePromptIds } = get()
    if (extensionUiRequest) {
      const origin = remotePromptIds[extensionUiRequest.id]
      if (origin) {
        // Cancelling a remote prompt must say so explicitly: an empty
        // value would be read as a real answer and the turn would proceed on
        // input the user never gave.
        void window.piDesktop.relay
          .respondExtensionUi(extensionUiRequest.id, { cancelled: true }, origin.peer)
          .catch((error: unknown) => {
            get().addMessage({
              id: generateId(),
              role: 'system',
              content: t('store.messages.respondError', {
                detail: error instanceof Error ? error.message : String(error),
              }),
              timestamp: Date.now(),
            })
          })
        set((state) => {
          const next = { ...state.remotePromptIds }
          delete next[extensionUiRequest.id]
          return { extensionUiRequest: null,
    todoState: null, remotePromptIds: next }
        })
        return
      }
      if (extensionUiRequest.method === 'confirm') {
        window.piDesktop.ui.respondConfirm(extensionUiRequest.id, false)
      } else {
        // A cancel is a real answer, not an empty value: an empty string would
        // be rejected for select (no such option) and submitted as text for
        // input/editor. The engine resolves cancelled to undefined.
        window.piDesktop.ui.respondCancel(extensionUiRequest.id)
      }
      set({ extensionUiRequest: null })
    }
  },

  dismissExtensionNotify: () => {
    const { extensionNotify } = get()
    if (!extensionNotify) return
    // Pi ignores responses to unknown ids, so answering a fire-and-forget
    // notify is harmless — and it must never touch the dialog slot.
    window.piDesktop.ui.respondInput(extensionNotify.id, '')
    set({ extensionNotify: null })
  },

  handlePendingPromptCounts: (counts) => set({ pendingPromptCounts: counts }),

  handleWorkspaceActivity: (map) => {
    // Workspace activity aggregates sibling sessions; it cannot drive this
    // chat's streaming lifecycle. Only the active runtime's events may do that.
    set({ workspaceActivity: map })
  },

  handleSessionRuntime: (runtime) => {
    const expectedRuntimeId = get().activeSessionRuntimeId
    const refusalArrived = runtime.promptRefusal !== undefined &&
      runtime.promptRefusal !== get().sessionRuntimes[runtime.runtimeId]?.promptRefusal
    if (runtime.closed) {
      forgetChats(set, get, [runtime.runtimeId])
      set((current) => {
        const { [runtime.runtimeId]: _closed, ...remaining } = current.sessionRuntimes
        return {
          sessionRuntimes: remaining,
          ...(current.activeSessionRuntimeId === runtime.runtimeId ? { activeSessionRuntimeId: null } : {}),
        }
      })
      return
    }
    holdQueueOfIdleBackgroundChat(set, get, runtime)
    set((current) => ({
      sessionRuntimes: { ...current.sessionRuntimes, [runtime.runtimeId]: runtime },
      activeSessionRuntimeId: runtime.active
        ? runtime.runtimeId
        : current.activeSessionRuntimeId === runtime.runtimeId
          ? null
          : current.activeSessionRuntimeId,
      ...(runtime.active ? {
        piStatus: runtime.status,
        piPid: runtime.pid,
        piEngine: runtime.engine ?? 'pi',
        piError: runtime.error,
        ...(runtime.status === 'error' || runtime.status === 'stopped' ? { sessionLoading: false } : {}),
      } : {}),
    }))
    // A newly-created session is intentionally empty, so its renderer stays
    // in sessionLoading until Pi reports the generated session path. Hydrate
    // that expected active runtime even though loading is still true; the old
    // guard made New Session look stuck forever after Pi was already ready.
    const current = get()
    if (runtime.active && runtime.workspaceId === current.activeWorkspace?.id) {
      const working = isRuntimeBusy(runtime.activity)
      if ((runtime.status === 'stopped' || runtime.status === 'error') && current.isStreaming) {
        handleTurnComplete(set, undefined, true)
        set({ isStreaming: false, reattachedMidTurn: false })
      } else if (working && !current.isStreaming && (!current.sessionLoading || expectedRuntimeId === runtime.runtimeId)) {
        set({ isStreaming: true, reattachedMidTurn: true })
      } else if (!working && current.reattachedMidTurn) {
        set({ isStreaming: false, reattachedMidTurn: false })
        void enqueueAttachBackfill(get)
      } else if (refusalArrived) {
        // The refusal of a task prompt shows with the chat's history.
        void enqueueAttachBackfill(get)
      }
    }
    if (
      runtime.active &&
      runtime.status === 'running' &&
      runtime.sessionPath &&
      current.sessionState?.sessionFile !== runtime.sessionPath &&
      historyLoadingRuntime !== runtime.runtimeId &&
      (!current.sessionLoading || current.activeSessionRuntimeId === runtime.runtimeId)
    ) {
      void get().reloadActiveSession({ refreshList: false })
    }
  },

  recoverPendingPrompts: async () => {
    // Isolated: the activity snapshot is cosmetic and must never block the
    // prompt flush below, which recovers a held blocking dialog.
    try {
      get().handleWorkspaceActivity(await window.piDesktop.workspace.getActivity())
    } catch {
      // Non-fatal: the next activity broadcast catches the renderer up.
    }
    try {
      get().handlePendingPromptCounts(await window.piDesktop.ui.getPendingPrompts())
      const workspace = await window.piDesktop.workspace.getActive()
      if (workspace) await window.piDesktop.ui.flushPendingPrompts(workspace.id)
    } catch {
      // Non-fatal: the next counts broadcast or flush catches the renderer up.
    }
  },

  requestConfirm: async (options) => (await get().requestChoice(options)) === 'confirm',

  requestChoice: (options) =>
    new Promise<ConfirmChoice>((resolve) => {
      // Resolve any dialog already open (treated as cancelled) before showing.
      const pending = get().confirmRequest
      if (pending) pending.resolve('cancel')
      set({ confirmRequest: { ...options, resolve } })
    }),

  resolveConfirm: (answer) => {
    const req = get().confirmRequest
    if (req) req.resolve(answer === 'alternative' ? 'alternative' : answer ? 'confirm' : 'cancel')
    set({ confirmRequest: null })
  },

  maybeWarnWorkspacePermissionRules: async () => {
    try {
      const status = await window.piDesktop.permissionRules.workspaceStatus()
      if (!status.hasWorkspaceRules || status.acknowledged || !status.workspacePath) return

      if (status.hasAllowRules && !status.trusted) {
        // The repo defines allow rules that would let Pi skip permission prompts.
        // They stay inert until the user explicitly trusts this workspace.
        const trust = await get().requestConfirm({
          title: t('store.confirm.trustWorkspaceTitle'),
          message: t('store.confirm.trustWorkspaceMessage'),
          confirmLabel: t('permissionRules.trustWorkspaceButton'),
          cancelLabel: t('store.confirm.keepUntrustedLabel'),
        })
        if (trust) {
          await window.piDesktop.permissionRules.setWorkspaceTrust(true)
        }
      } else {
        await get().requestConfirm({
          title: t('store.confirm.workspaceRulesNoticeTitle'),
          message: t('store.confirm.workspaceRulesNoticeMessage'),
          confirmLabel: t('store.confirm.okLabel'),
          cancelLabel: t('common.dismiss'),
        })
      }

      // Acknowledge so the prompt does not fire on every Pi start. Fetch fresh
      // settings rather than trusting the possibly-stale store snapshot, so a
      // concurrent settings save elsewhere can't be clobbered by an ack list
      // built from data that predates it.
      const current = await window.piDesktop.settings.getAll()
      const acked = current.permissionRulesAckWorkspaces ?? []
      if (!acked.includes(status.workspacePath)) {
        const updated = await window.piDesktop.settings.save({
          permissionRulesAckWorkspaces: [...acked, status.workspacePath],
        })
        set({ settings: updated })
      }
    } catch {
      // Non-fatal: the warning tries again on the next Pi start.
    }
  },

  // ─── Workspaces ──────────────────────────────────────────────────────

  reorderProjectTab: (sourceId, targetId, placement) => {
    const state = get()
    const order = projectTabs(state.workspaces, state.projectTabOrder).map((workspace) => workspace.id)
    const next = moveProjectTab(order, sourceId, targetId, placement)
    if (next.every((id, index) => id === order[index])) return
    set({ projectTabOrder: next })
    rememberProjectTabOrder(next)
  },

  loadWorkspaces: async () => {
    try {
      const workspaces = await window.piDesktop.workspace.list()
      const active = await window.piDesktop.workspace.getActive()
      set({ workspaces, activeWorkspace: active })
      showActiveProjectTab(get, set)
    } catch {
      // Silent failure
    }
  },

  createWorkspace: async (name, path) => {
    // Main activates an existing workspace on a duplicate path — inside the
    // create call, with none of the switch teardown. Route the duplicate
    // through activateWorkspace instead, so every caller gets the dirty-editor
    // ask, the chat clear, and the status resync; the already-active duplicate
    // needs nothing at all.
    const duplicate = get().workspaces.find((w) => pathsEqual(w.path, path))
    if (duplicate) {
      if (duplicate.id !== get().activeWorkspace?.id) {
        await get().activateWorkspace(duplicate.id)
      }
      return
    }
    const previousActiveId = get().activeWorkspace?.id ?? null
    try {
      await window.piDesktop.workspace.create(name, path)
      await get().loadWorkspaces()
      adoptMainSideActivation(get, set, previousActiveId)
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.createWorkspaceError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  createWorktreeTab: async () => {
    if (!(await get().confirmDiscardEditorChanges())) return
    try {
      // A new tab starts from the repository's HEAD, never by copying the
      // source tab's dirty files. That makes opening a tab safe while the old
      const workspace = await window.piDesktop.workspace.createTab()
      await get().loadWorkspaces()
      const switched = await get().activateWorkspace(workspace.id, { skipDirtyConfirm: true })
      if (switched) {
        get().setCurrentView('chat')
        if (workspace.sourceWasDirty) {
          get().addMessage({
            id: generateId(),
            role: 'system',
            content: t('store.messages.tabFromLastCommit'),
            timestamp: Date.now(),
          })
        }
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      const content = /not a git repository/i.test(detail)
        ? t('store.messages.notGitRepository')
        : t('store.messages.newIsolatedTabError', { detail })
      get().addMessage({
        id: generateId(),
        role: 'system',
        content,
        timestamp: Date.now(),
      })
    }
  },

  createLinkedTaskTab: async (options) => {
    if (!(await get().confirmDiscardEditorChanges())) return false
    const workspace = await window.piDesktop.linkedTask.create(options)
    await get().loadWorkspaces()
    // Repositories whose checkout had uncommitted changes are marked in the repo bar.
    if (await get().activateWorkspace(workspace.id, { skipDirtyConfirm: true })) get().setCurrentView('chat')
    return true
  },

  addRepoToLinkedTask: async () => {
    const workspace = get().activeWorkspace
    if (!workspace?.linkedTask) return
    const path = await window.piDesktop.system.openDialog({ title: t('repoSets.edit.pickFolderTitle') })
    if (!path) return
    try {
      await window.piDesktop.linkedTask.addRepo(workspace.id, path)
      await get().loadWorkspaces()
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.addRepositoryError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  openFolderAsWorkspace: async (folderPath) => {
    // No trim: leading/trailing spaces are legal in POSIX folder names, and the
    // path arrives verbatim from the OS (drop or dialog), never from typing.
    if (!folderPath) return false
    try {
      const kind = await window.piDesktop.system.pathKind(folderPath)
      if (!kind.exists || !kind.isDirectory) {
        get().addMessage({
          id: generateId(),
          role: 'system',
          content: t('store.messages.notAFolder', { path: folderPath }),
          timestamp: Date.now(),
        })
        get().setCurrentView('chat')
        return false
      }
      // Re-drop / re-open of the current project: nothing to switch, just make
      // sure the chat is on screen and Pi is up.
      const active = get().activeWorkspace
      if (active && pathsEqual(active.path, folderPath)) {
        get().setCurrentView('chat')
        if (get().piStatus !== 'running') await get().startPi()
        return true
      }
      // An already-registered folder must NOT go through createWorkspace:
      // main's create activates a duplicate path immediately, before
      // activateWorkspace can ask about unsaved editor changes — declining
      // then would leave main and the chat pane on different workspaces.
      // Only a genuinely new path gets created (main leaves the active
      // workspace alone then, except for the very first workspace, where
      // there is no prior state for the confirm to protect).
      let ws = get().workspaces.find((w) => pathsEqual(w.path, folderPath))
      if (!ws) {
        await get().createWorkspace(workspaceNameFromFolderPath(folderPath), folderPath)
        ws = get().workspaces.find((w) => pathsEqual(w.path, folderPath))
        if (!ws) return false
      }
      const switched = await get().activateWorkspace(ws.id)
      if (switched) get().setCurrentView('chat')
      return switched
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.openFolderError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
      return false
    }
  },

  // Instant navigation: committing the project pointer never spawns a
  // process. A workspace with a live runtime shows that session right away
  // (the process is already up — only history hydrates); anything else shows
  // the empty new-session view immediately. Pi starts lazily on first prompt.
  activateWorkspace: async (workspaceId, options) => {
    if (get().activeWorkspace?.id === workspaceId) return true
    if (!options?.skipDirtyConfirm && !(await get().confirmDiscardEditorChanges())) return false
    try {
      const workspace = await window.piDesktop.workspace.setActive(workspaceId)
      // The switch has committed. An unsaved workspace-rules draft belongs to
      // the workspace being left: drop it before the next workspace shows, or
      // Settings loads it as that workspace's rules and Save writes it there.
      get().setPermissionRulesDraft('workspace', null)
      sessionLoadGeneration += 1
      get().clearMessages()
      // Decide from the runtime snapshots the main process already pushed —
      // one IPC roundtrip total, no serial status probe before first render.
      // The status broadcast that follows the main-side activation corrects
      // any snapshot staleness.
      const live = workspaceHasLivePi(get().sessionRuntimes, workspace.id)
      // Which session this project would resume, read from the snapshot we
      // already hold. A live runtime names its own session; a stopped project
      // resumes the newest non-empty file, which is exactly the row the sidebar
      // showed and whose transcript was cached when it was last opened.
      //
      // Read here, before the await below, on purpose: the whole point is to
      // paint from cache in the same tick as the clear, and `setActive` is a
      // round trip. If the guess is stale, `openLastSession` re-resolves the
      // target and paints again with the authoritative path.
      const projectedSessionPath = live
        ? Object.values(get().sessionRuntimes).find(
            (runtime) => runtime.workspaceId === workspace.id && runtime.active
          )?.sessionPath ?? null
        : newestSessionPathFor(get().sessionList, workspace.path)
      // The runtime this project would hydrate, from the same snapshot.
      const projectedRuntimeId = live
        ? Object.values(get().sessionRuntimes).find(
            (runtime) => runtime.workspaceId === workspace.id && runtime.active
          )?.runtimeId ?? null
        : null
      set((state) => ({
        workspaces: state.workspaces.some((item) => item.id === workspace.id)
          ? state.workspaces.map((item) => item.id === workspace.id ? workspace : item)
          : [...state.workspaces, workspace],
        activeWorkspace: workspace,
        sessionState: null,
        sessionStats: null,
        extensionUiRequest: null,
    todoState: null,
        previewTarget: null,
        editorDirty: false,
        // Leaving a remote chat ends the relay binding, exactly as switchSession
        // does. Without it a project tab inherited the pairing: the composer
        // kept routing prompts to the other machine and `createNewSession`
        // asked the paired Pi for a new session, while the transcript on screen
        // belonged to this one.
        activeRemoteRef: null,
        remoteHistory: null,
        // The runtime and the pending target belong to the project being left.
        // `reloadActiveSession` below reads both: a stale `activeSessionRuntimeId`
        // made it hydrate whichever runtime the PREVIOUS project owned, and the
        // cache lookup keyed off `switchingToSessionFile ?? sessionState` found
        // nothing because the switch had just nulled `sessionState` — so a
        // project cycled back to refetched history it was already holding, with
        // the chat sitting on a spinner for the whole round trip.
        activeSessionRuntimeId: projectedRuntimeId,
        switchingToSessionFile: projectedSessionPath,
        piStatus: live ? 'running' : 'stopped',
        piPid: null,
        piError: null,
        sessionLoading: live || options?.awaitingSession === true,
      }))
      // A project tab was showing an empty chat for as long as this round trip.
      // The transcript is usually already in hand; paint it in the same tick as
      // the clear so switching back reads as instant instead of as a spinner.
      paintCachedTranscript(projectedSessionPath, null, set, get().messages)
      showActiveProjectTab(get, set)
      // The project tab is reopening the chat that was left here, so its
      // half-written paragraph belongs back on screen too.
      restoreLiveTurnInto(projectedSessionPath, get().sessionRuntimes, set)
      // No cache and no process yet: the project's last session is on disk, so
      // read it. Without this a project tab opened after a restart showed a
      // spinner for the whole agent start, and `awaitingSession` callers (the
      // session row and Mission Control) never reached a load at all.
      if (projectedSessionPath && get().messages.length === 0) {
        void paintFromSessionFile(set, get, projectedSessionPath)
      }
      void window.piDesktop.ui.flushPendingPrompts(workspace.id)
      scheduleSessionListRefresh(get)
      if (!live && options?.awaitingSession !== true) {
        // Show the conversation a start would continue, if any.
        void get().openLastSession()
      } else if (live && options?.awaitingSession !== true) {
        void get().reloadActiveSession({ refreshList: false })
        // A turn may already be running here (that is what the sidebar dot
        // advertised). Arm the mid-turn attach so the next turn boundary
        // backfills the prefix the stream buffers never saw.
        const activity = Object.values(get().sessionRuntimes).find((runtime) => runtime.active && runtime.workspaceId === workspaceId)?.activity
        if (isRuntimeBusy(activity)) {
          set({ isStreaming: true, reattachedMidTurn: true })
        }
      }
      return true
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.switchWorkspaceError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
      return false
    }
  },

  removeWorkspace: async (workspaceId) => {
    const prompt = workspaceRemovalPrompt(get().workspaces.find((w) => w.id === workspaceId), workspaceId, get().piEngine)
    if (!(await get().requestConfirm(prompt))) return
    await removeConfirmedWorkspace(get, set, workspaceId)
  },

  closeProjectTab: async (workspaceId) => {
    const workspace = get().workspaces.find((w) => w.id === workspaceId)
    const prompt = workspaceRemovalPrompt(workspace, workspaceId, get().piEngine)
    const choice = await get().requestChoice({
      ...prompt,
      title: t('store.confirm.closeTabLabel'),
      message: `${prompt.message}\n\n${t('store.confirm.keepInSidebarHint', { name: workspace?.name ?? workspaceId, agent: engineDisplayName(get().piEngine) })}`,
      // both choices close the tab, so the red one says remove
      confirmLabel: t('common.remove'),
      alternativeLabel: t('store.confirm.keepInSidebarLabel'),
    })
    if (choice === 'confirm') {
      await removeConfirmedWorkspace(get, set, workspaceId)
      return
    }
    if (choice !== 'alternative') return
    const state = get()
    if (workspaceId === state.activeWorkspace?.id) {
      // The project on screen always has a tab: move to a neighbouring tab
      // first (the next one, else the previous one), the way a browser does.
      const tabs = projectTabs(state.workspaces, state.projectTabOrder, state.hiddenProjectTabIds)
      const index = tabs.findIndex((tab) => tab.id === workspaceId)
      const neighbour = tabs[index + 1] ?? tabs[index - 1]
      if (!neighbour || neighbour.id === workspaceId) return
      if (!(await get().activateWorkspace(neighbour.id))) return
    }
    const latest = get()
    if (latest.hiddenProjectTabIds.includes(workspaceId) || latest.activeWorkspace?.id === workspaceId) return
    if (!latest.workspaces.some((w) => w.id === workspaceId)) return
    const hidden = [...latest.hiddenProjectTabIds, workspaceId]
    set({ hiddenProjectTabIds: hidden })
    rememberHiddenProjectTabs(hidden)
  },

  renameWorkspace: async (workspaceId, name) => {
    try {
      await window.piDesktop.workspace.rename(workspaceId, name)
      await get().loadWorkspaces()
      await get().refreshSessionList()
    } catch {
      // Silent failure
    }
  },

  changeWorkspaceFolder: async (workspaceId, newPath) => {
    // Repointing the active workspace restarts its Pi below (the working
    // directory is bound at spawn — without a restart Pi keeps operating in
    // the old folder while the UI shows the new one) and strands the open
    // preview (the file service refuses paths outside the new root). Ask
    // about the in-flight turn and the editor buffer before touching anything.
    const isActive = workspaceId === get().activeWorkspace?.id
    if (isActive && !(await get().confirmSessionChange('changeFolder'))) return
    if (isActive && !(await get().confirmDiscardEditorChanges())) return
    const restartNeeded = isActive && get().piStatus === 'running'
    try {
      await window.piDesktop.workspace.changePath(workspaceId, newPath)
      await get().loadWorkspaces()
      if (isActive) set({ previewTarget: null, editorDirty: false })
      // Main stopped this workspace's Pi with the repoint; bring the active
      // one back up in the new folder.
      if (restartNeeded) await get().restartPi()
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.changeFolderError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  // ─── Timeline ────────────────────────────────────────────────────────

  addTimelineEvent: (event) =>
    set((state) => ({
      timelineEvents: [...state.timelineEvents, event].slice(-500), // Keep last 500 events
    })),

  clearTimeline: () => set({ timelineEvents: [] }),

  // ─── Packages ────────────────────────────────────────────────────────

  loadInstalledPackages: async () => {
    try {
      const packages = await window.piDesktop.packages.listInstalled()
      set({ installedPackages: packages })
    } catch {
      // Silent failure
    }
  },

  installPackage: (spec) =>
    runPackageMutation(
      get,
      set,
      () => window.piDesktop.packages.install(spec),
      t('store.messages.installedPackage', { spec }),
      t('store.messages.installFailed'),
    ),

  removePackage: (spec) =>
    runPackageMutation(
      get,
      set,
      () => window.piDesktop.packages.remove(spec),
      t('store.messages.removedPackage', { spec }),
      t('store.messages.removePackageFailed'),
    ),

  // Updates re-check afterwards, even on failure, since an "Update all" can
  // partly succeed.
  updatePackage: async (spec) => {
    await runPackageMutation(
      get,
      set,
      () => window.piDesktop.packages.update(spec),
      t('store.messages.updatedPackage', { spec }),
      t('store.messages.updatePackageFailed'),
    )
  },

  updateAllPackages: async () => {
    await runPackageMutation(
      get,
      set,
      () => window.piDesktop.packages.updateAll(),
      t('store.messages.updatedAllPackages'),
      t('store.messages.updatePackageFailed'),
    )
  },

  cancelPackageUpdate: async () => {
    try {
      await window.piDesktop.packages.cancelUpdate()
    } catch {
      // The run has already ended: the UI settles from its own final event.
    }
  },

  applyPackageUpdateProgress: (progress) => {
    set((state) => ({
      packageUpdateProgress: progress,
      packageUpdateLines: progress.phase === 'output' && progress.line
        ? [...state.packageUpdateLines, progress.line].slice(-PACKAGE_UPDATE_LOG_LINES)
        : state.packageUpdateLines,
      // A terminal phase means the mutation's own promise is about to settle;
      // the started time stays until then so no elapsed label flashes back.
    }))
  },

  checkPackageUpdates: async () => {
    const checkId = ++latestPackageUpdateCheck
    set({ packageUpdatesChecking: true })
    try {
      const updates = await window.piDesktop.packages.checkUpdates()
      if (checkId !== latestPackageUpdateCheck) return
      // The check is now authoritative: replace the list rather than merging,
      // so a package that has been updated loses its stale arrow.
      set({ packageUpdates: updates, packageUpdatesError: null })
    } catch (err) {
      if (checkId !== latestPackageUpdateCheck) return
      // Never silent. Swallowing this kept the previous answer on screen, so an
      // updated package went on showing "1.0.0 → 2.0.0" and the tab looked
      // broken instead of saying the check itself had failed.
      set({
        packageUpdates: [],
        packageUpdatesError: err instanceof Error ? err.message : String(err),
      })
    } finally {
      if (checkId === latestPackageUpdateCheck) set({ packageUpdatesChecking: false })
    }
  },

  // Load the full catalog once; the Catalog tab filters it locally on each
  // keystroke (no per-keystroke IPC). catalogLoading gates only this one-time load.
  loadCatalog: async () => {
    set({ catalogLoading: true })
    try {
      const packages = await window.piDesktop.packages.fetchCatalog()
      set({ catalogPackages: packages })
    } catch {
      // Silent failure
    } finally {
      set({ catalogLoading: false })
    }
  },

  clearPackageNotification: () => set({ packageNotification: null }),

  // ─── Skills ──────────────────────────────────────────────────────────

  loadSkills: async () => {
    try {
      const skills = await window.piDesktop.skills.list()
      set({ installedSkills: skills })
    } catch {
      // Silent failure
    }
  },

  loadCustomModels: async () => {
    const isLatest = customModelsLoads.begin()
    // A newer read wins, and edits begun during this one keep the file they
    // were made on. Every load starts without unsaved edits.
    const isWanted = (): boolean => isLatest() && !get().customModelsEdited
    try {
      const result = await window.piDesktop.models.read()
      if (!isWanted()) return
      if ('error' in result) {
        set({ customModels: null, customModelsError: result.error, customModelsFile: result.location })
      } else if (!isSameModelsFile(get(), result.config, result.location)) {
        set({ customModels: result.config, customModelsError: null, customModelsFile: result.location })
      }
    } catch (err) {
      if (!isWanted()) return
      set({ customModels: null, customModelsError: err instanceof Error ? err.message : String(err), customModelsFile: null })
    }
  },

  saveCustomModels: async (edited) => {
    const errors = validateModelsConfig(edited)
    if (errors.length > 0) return { ok: false, errors }
    // The edits belong to the file the editor shows, so the save names its
    // engine; main must not pick the engine in use again.
    const loaded = get().customModelsFile
    if (!loaded) return { ok: false, errors: [t('store.messages.modelsFileNotLoaded')] }
    const original = get().customModels ?? { providers: {} }
    const merged = mergeModelsConfig(original, edited)
    const result = await window.piDesktop.models.write(merged, loaded.engine)
    if (!result.success) return { ok: false, errors: [result.error ?? t('store.messages.writeFailed')] }
    set({ customModelsEdited: false })
    await get().loadCustomModels()
    return { ok: true }
  },

  setCustomModelsEdited: (edited) => {
    if (get().customModelsEdited !== edited) set({ customModelsEdited: edited })
  },

  setPreviewTarget: async (target) => {
    const current = get().previewTarget
    // Same code file re-selected: FilePreview's load effect keys on `path`, so
    // it won't re-run and the edit buffer survives — nothing to confirm, and
    // the dirty flag must stand.
    const sameCodeFile =
      target?.kind === 'code' && current?.kind === 'code' && target.path === current.path
    if (sameCodeFile) {
      set({ previewTarget: target })
      return true
    }
    if (!(await get().confirmDiscardEditorChanges())) return false
    // The dirty flag falls with the buffer it described: the component reloads
    // (or unmounts) from the new target and re-syncs from a clean slate.
    set({ previewTarget: target, editorDirty: false })
    return true
  },

  setEditorDirty: (dirty) => {
    if (get().editorDirty !== dirty) set({ editorDirty: dirty })
  },

  confirmDiscardEditorChanges: async () => {
    if (!get().editorDirty) return true
    const name = get().previewTarget?.name
    return get().requestConfirm({
      title: t('editorGuard.title'),
      message: name ? t('editorGuard.discardFile', { fileName: name }) : t('editorGuard.discard'),
      confirmLabel: t('editorGuard.discardButton'),
      cancelLabel: t('editorGuard.keepEditing'),
      danger: true,
    })
  },

  toggleFileSearch: () => {
    set((state) => ({ fileSearchOpen: !state.fileSearchOpen }))
  },

  // ─── Session Tags ────────────────────────────────────────────────────

  loadTags: async () => {
    try {
      const [allTags, usedTags, autoTags] = await Promise.all([
        window.piDesktop.tags.getAll(),
        window.piDesktop.tags.getAllUsed(),
        window.piDesktop.tags.autoGetAll(),
      ])
      set({ sessionTags: allTags, allUsedTags: usedTags, autoTags })
    } catch {
      // Silent failure
    }
  },

  addSessionTag: async (sessionId, tag) => {
    try {
      const tags = await window.piDesktop.tags.add(sessionId, tag)
      set((state) => {
        // A manual tag supersedes the auto-tag (backend drops it too).
        const { [sessionId]: _dropped, ...autoTags } = state.autoTags
        return {
          sessionTags: { ...state.sessionTags, [sessionId]: tags },
          autoTags,
        }
      })
      // Refresh used tags
      const usedTags = await window.piDesktop.tags.getAllUsed()
      set({ allUsedTags: usedTags })
    } catch {
      // Silent failure
    }
  },

  ensureAutoTags: async (sessions) => {
    try {
      const autoTags = await window.piDesktop.tags.autoEnsure(sessions)
      set({ autoTags })
    } catch {
      // Silent failure
    }
  },

  removeAutoTag: async (sessionId) => {
    try {
      await window.piDesktop.tags.autoRemove(sessionId)
      set((state) => {
        const { [sessionId]: _dropped, ...autoTags } = state.autoTags
        return { autoTags }
      })
    } catch {
      // Silent failure
    }
  },

  removeSessionTag: async (sessionId, tag) => {
    try {
      const tags = await window.piDesktop.tags.remove(sessionId, tag)
      set((state) => ({
        sessionTags: { ...state.sessionTags, [sessionId]: tags },
      }))
      const usedTags = await window.piDesktop.tags.getAllUsed()
      set({ allUsedTags: usedTags })
    } catch {
      // Silent failure
    }
  },

  getTagsForSession: (sessionId) => {
    return get().sessionTags[sessionId] ?? []
  },

  // ─── Archive / Delete ─────────────────────────────────────────────────

  loadArchivedSessions: async () => {
    try {
      const archived = await window.piDesktop.session.listArchived()
      set({ archivedSessions: archived })
    } catch {
      // Silent failure — archive registry is best-effort
    }
  },

  archiveSession: async (sessionId) => {
    try {
      const archived = await window.piDesktop.session.archive(sessionId)
      // Main unpins an archived session; mirror that without another round trip.
      set((state) => ({ archivedSessions: archived, pinnedSessions: withoutSession(state.pinnedSessions, sessionId) }))
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.archiveError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  unarchiveSession: async (sessionId) => {
    try {
      const archived = await window.piDesktop.session.unarchive(sessionId)
      set({ archivedSessions: archived })
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.unarchiveError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  deleteSession: async (session) => {
    try {
      const result = await window.piDesktop.session.delete(session.path)
      // The transcript is gone from disk; keeping it pinned in memory helps no
      // one, and a new session written to the same path would otherwise be
      // served the deleted one's conversation.
      if (result.ok) invalidateSessionTranscript(session.path)
      if (result.ok) {
        // Refresh list and prune the archive and pin entries locally
        set((state) => ({
          archivedSessions: withoutSession(state.archivedSessions, session.sessionId),
          pinnedSessions: withoutSession(state.pinnedSessions, session.sessionId),
        }))

        await get().refreshSessionList()

        // The deleted session was the one on screen. Main already closed its
        // runtime and promoted a sibling in the same workspace, so follow that
        // promotion — creating a session here would spawn a third runtime and
        // steal activation from the one main just made active. Only a delete
        // that left nothing running falls back to the empty new-session view.
        if (get().sessionState?.sessionFile === session.path) {
          const replacement = result.replacementSessionPath
          if (replacement) {
            await get().switchSession(replacement, get().activeWorkspace?.path)
          } else {
            get().clearMessages()
            await get().createNewSession()
          }
        }
      }
      return result
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.deleteError', { detail: message }),
        timestamp: Date.now(),
      })
      return { ok: false, method: 'unlink' as const, error: message }
    }
  },

  toggleShowArchived: () => set((state) => ({ showArchived: !state.showArchived })),

  // ─── Pinned / Unread ──────────────────────────────────────────────────

  loadPinnedSessions: async () => {
    try {
      set({ pinnedSessions: await window.piDesktop.session.listPinned() })
    } catch {
      // Silent failure — the pin registry is best-effort
    }
  },

  pinSession: (sessionId) => applyPinChange(set, get,
    () => window.piDesktop.session.pin(sessionId),
    (detail) => t('store.messages.pinError', { detail })),

  unpinSession: (sessionId) => applyPinChange(set, get,
    () => window.piDesktop.session.unpin(sessionId),
    (detail) => t('store.messages.unpinError', { detail })),

  loadUnreadSessions: async () => {
    try {
      set({ unreadSessions: await window.piDesktop.session.listUnread() })
    } catch {
      // Silent failure — the next change event carries the full map
    }
  },

  handleUnreadSessions: (map) => set({ unreadSessions: map }),

  // ─── Notes ────────────────────────────────────────────────────────────

  loadNotes: async () => {
    try {
      const notes = await window.piDesktop.notes.list()
      set({ notes })
    } catch {
      // Silent failure — notes are non-critical
    }
  },

  saveNote: async (input) => {
    const note = await window.piDesktop.notes.create(input)
    set((state) => ({ notes: [...state.notes, note] }))
  },

  updateNote: async (id, patch) => {
    const updated = await window.piDesktop.notes.update(id, patch)
    set((state) => ({
      notes: state.notes.map((n) => (n.id === id ? updated : n)),
    }))
  },

  deleteNote: async (id) => {
    await window.piDesktop.notes.remove(id)
    set((state) => ({ notes: state.notes.filter((n) => n.id !== id) }))
  },

  insertPrompt: (text, replace = false) =>
    set((state) => ({
      // Stay on Home if the user is there; otherwise jump to chat (notes/palette).
      currentView: state.currentView === 'home' ? 'home' : 'chat',
      notePickerOpen: false,
      pendingInsert: { text, nonce: Date.now(), replace },
    })),

  clearPendingInsert: () => set({ pendingInsert: null }),

  stagePickedAttachments: (workspaceId, attachments) => {
    // A capture that ends after a workspace switch must not land in another composer.
    if (activeWorkspaceId(get) !== workspaceId) return false
    set({ pendingInsert: { text: '', nonce: Date.now(), attachments } })
    return true
  },

  setNotePickerOpen: (open) => set({ notePickerOpen: open }),

  // Blocks start closed, so the first command opens them all. A null initial
  // value is what lets a block keep its own default until the user asks.
  toggleAllThinking: () => set((state) => ({ allThinkingExpanded: !state.allThinkingExpanded })),

  setCommandPalette: (open) => set({ commandPaletteOpen: open }),
  setTaskLauncherOpen: (open) => set({ taskLauncherOpen: open }),
  setLinkedTaskDialog: (view) => set({ linkedTaskDialog: view }),

  // The Ctrl/Cmd+Shift+M shortcut. The open state lives in the store (see
  // modelPickerOpen), so a composer remount keeps the picker open.
  requestModelSelectorOpen: () => set({ modelPickerOpen: true }),

  startNoteFromText: (text) =>
    set({ noteDraft: text, notePickerOpen: false, currentView: 'notes' }),

  clearNoteDraft: () => set({ noteDraft: null }),

  // ─── Update check ─────────────────────────────────────────────────────

  checkForUpdates: async () => {
    try {
      const info = await window.piDesktop.updates.check()
      if (info.updateAvailable) set({ updateInfo: info, updateDismissed: false })
    } catch {
      // Silent — update check is best-effort
    }
    // A source build's version does not move when the repo does, so the release
    // check above cannot see that it is behind. The commit check is the one that
    // answers that question, and only runs when the user opted in.
    if (!(get().settings?.commitUpdateCheck ?? false)) return
    try {
      const commit = await window.piDesktop.updates.checkCommit()
      // A failed compare is not a desync: the banner says "you are N commits
      // behind", which needs a number. An error stays in the log.
      set({ commitInfo: commit, commitDismissed: false })
    } catch {
      // Silent — update check is best-effort
    }
  },

  dismissUpdate: () => set({ updateDismissed: true }),

  dismissCommitUpdate: () => set({ commitDismissed: true }),

  // ─── Git check ────────────────────────────────────────────────────────

  loadGitAvailability: () => applyLatestGitAvailability(set, () => window.piDesktop.gitCheck.get()),

  recheckGitAvailability: async () => {
    set({ gitCheckRunning: true })
    try {
      await applyLatestGitAvailability(set, () => window.piDesktop.gitCheck.recheck())
    } finally {
      set({ gitCheckRunning: false })
    }
  },

  dismissGitBanner: () => set({ gitBannerDismissed: true }),

  // ─── Lineage ──────────────────────────────────────────────────────────

  loadLineage: async () => {
    try {
      const records = await window.piDesktop.session.getLineage()
      set({ lineage: buildLineageTree(records) })
    } catch {
      set({ lineage: [] })
    }
  },

  // ─── Relay ───────────────────────────────────────────────────────────

  /**
   * Applies one live frame from the paired Pi to the open chat.
   *
   * Frames are tagged with a room, and the relay multiplexes every session of
   * the peer onto one socket, so a frame for a room the user is not viewing is
   * dropped rather than appended — otherwise a background session would type
   * into the transcript on screen.
   */
  handleRelayFrame: (event) => {
    const active = get().activeRemoteRef
    const frame = event.frame

    if (frame.type === 'extension_ui_request') {
      // Reaches the dialog whatever room is on screen and whatever this desktop
      // is doing locally. A prompt is not transcript: dropping it because the
      // user is looking elsewhere leaves the paired Pi blocked on an answer
      // nobody was asked for, and the whole flow dies at its TTL.
      const origin: RemotePromptOrigin = {
        peer: event.peer || active?.peer || '',
        roomId: event.roomId || active?.roomId || '',
      }
      // The paired Pi blocks on `ask_user` until exactly one answer arrives, so
      // this prompt must reach the same dialog the local path uses. `notify` is
      // fire-and-forget and belongs in the toast slot, never the blocking one.
      // The wire speaks snake_case; the dialog state is typed in camelCase.
      if (frame.method === 'notify') {
        set({
          extensionNotify: {
            type: 'extension_ui_request',
            id: frame.id,
            method: 'notify',
            message: frame.message,
            notifyType: frame.notify_type,
          },
        })
        return
      }
      set({
        extensionUiRequest: {
          type: 'extension_ui_request',
          id: frame.id,
          method: frame.method,
          title: frame.title,
          message: frame.method === 'confirm' ? frame.message : undefined,
          options: frame.method === 'select' ? frame.options : undefined,
          placeholder: frame.method === 'input' ? frame.placeholder : undefined,
          prefill: frame.method === 'editor' ? frame.prefill : undefined,
          ask: frame.ask,
        },
        // A remote prompt is answered over the relay, so the answer path has to
        // know which one this is. The id alone is not enough: a local request
        // with the same id must not be answered over the relay. The origin
        // carries the MACHINE as well as the room, because with several Pis
        // paired the asking one is not always the selected one.
        remotePromptIds: { ...get().remotePromptIds, [frame.id]: origin },

      })
      return
    }

    // Everything below is transcript for one room, so it keeps the room guard:
    // appending another room’s output would type into the chat on screen.
    if (!active) return
    if (event.roomId && active.roomId && event.roomId !== active.roomId) return

    switch (frame.type) {
      case 'agent_chunk': {
        const delta = typeof frame.delta === 'string' ? frame.delta : ''
        if (!delta) return
        // Streams into the same field the local path uses, so the chat needs no
        // knowledge of which machine produced it. Sanitized as it accumulates
        // because a leaked tool-call wrapper arrives mid-stream and would
        // otherwise be painted until the turn ended.
        set((state) => ({
          isStreaming: true,
          streamingContent: stripLeakedToolSyntax(state.streamingContent + delta),
        }))
        return
      }

      case 'agent_done': {
        const text = stripLeakedToolSyntax(get().streamingContent)
        if (text) {
          get().addMessage({ id: generateId(), role: 'assistant', content: text, timestamp: Date.now() })
        }
        // The retained transcript for this room is now one turn short. Dropped
        // here on the same reasoning as the local `message_end` case: a room
        // cycled back to must re-sync rather than show a conversation missing
        // its last answer.
        if (get().activeRemoteRef) invalidateSessionTranscript(remoteTranscriptKey(get().activeRemoteRef!))
        set({ isStreaming: false, streamingContent: '', streamingThinking: '', streamingToolCalls: new Map() })
        return
      }

      case 'user_input': {
        // A prompt sent from another device (or the phone) on this session.
        const text = typeof frame.text === 'string' ? frame.text : ''
        if (!text) return
        get().addMessage({ id: generateId(), role: 'user', content: text, timestamp: Date.now() })
        return
      }

      case 'tool_request': {
        const callId = typeof frame.tool_call_id === 'string' ? frame.tool_call_id : generateId()
        const name = typeof frame.tool === 'string' ? frame.tool : 'tool'
        // Unserialisable args still render the call; `{}` is honest about it.
        const args = stringifyRelayResult(frame.args ?? {})
        get().addMessage({
          id: generateId(),
          role: 'assistant',
          content: '',
          timestamp: Date.now(),
          toolCalls: [{ id: callId, name, arguments: args, isExecuting: true }],
        })
        return
      }

      case 'tool_result': {
        // Tool output has no bubble of its own locally; it settles the call that
        // asked for it, so find that call and update it in place.
        const callId = typeof frame.tool_call_id === 'string' ? frame.tool_call_id : ''
        if (!callId) return
        const result = stringifyRelayResult(frame.result)
        const isError = frame.is_error === true
        set((state) => ({
          messages: state.messages.map((message) => {
            if (!message.toolCalls?.some((candidate) => candidate.id === callId)) return message
            return {
              ...message,
              toolCalls: message.toolCalls.map((candidate) =>
                candidate.id === callId ? { ...candidate, result, isError, isExecuting: false } : candidate,
              ),
            }
          }),
        }))
        return
      }

      case 'error': {
        // The Pi reports a provider failure from `message_end` and still sends
        // `agent_done` afterwards from `agent_end`, so dropping this frame would
        // turn a failed turn into an empty reply with no explanation.
        const detail = typeof frame.message === 'string' && frame.message ? frame.message : ''
        get().addMessage({
          id: generateId(),
          role: 'system',
          content: t('store.messages.error', {
            detail: detail || t('store.messages.unknownError'),
          }),
          timestamp: Date.now(),
        })
        set({ isStreaming: false, streamingContent: '', streamingThinking: '', streamingToolCalls: new Map() })
        return
      }

      case 'compaction': {
        // Context was compacted on the other machine: the transcript survives but
        // its earlier turns are no longer in the context window.
        get().addMessage({
          id: generateId(),
          role: 'system',
          content: t('store.messages.contextCompacted'),
          timestamp: Date.now(),
        })
        return
      }

      case 'cancelled': {
        // A turn was stopped on the other end (from the phone, or the Pi's TUI).
        set({ isStreaming: false, streamingContent: '' })
        return
      }

      default:
        // queued_message_state, steer_consumed, pong, action_ok/error and
        // models_list carry no chat content; bye is a teardown signal the relay
        // bridge turns into a connection state change, not a transcript row.
        return
    }
  },
}))

/** Renders a relay tool result for display; non-strings keep their structure. */
function stringifyRelayResult(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

// Mirror editor-dirty transitions to main, which guards quit, window close,
// and reload behind a discard confirmation — teardown outruns any
// renderer-side ask, so the decision must be local to main. A subscription
// (rather than a call inside setEditorDirty) catches every write path:
// several actions clear the flag with a direct set() alongside other keys,
// and a stale main-side cache would make quit nag after an in-app discard.
useAppStore.subscribe((state, prev) => {
  if (state.editorDirty === prev.editorDirty) return
  window.piDesktop.ui.setEditorDirty(
    state.editorDirty,
    state.editorDirty ? (state.previewTarget?.name ?? null) : null
  )
})

// A turn starts the activity clock. Many paths set isStreaming (a send, the
// engine's agent_start, an external prompt, an attach mid-turn), so a
// subscription catches every one. The first event counts as the start too.
useAppStore.subscribe((state, prev) => {
  if (!state.isStreaming || prev.isStreaming) return
  turnStartedAt = Date.now()
  lastAgentEventAt = turnStartedAt
})

// A composer focus request and an open model picker are only for the chat the
// user is looking at. Once they leave chat, drop both, so a later return to
// chat never pulls focus from whatever they opened meanwhile or shows a stale
// picker. Several actions change the view with a direct set(), so a
// subscription catches every path.
useAppStore.subscribe((state) => {
  if ((state.composerFocusRequested || state.modelPickerOpen) && state.currentView !== 'chat') {
    useAppStore.setState({ composerFocusRequested: false, modelPickerOpen: false })
  }
})

/**
 * What main reads to pick the engine whose models file it serves (see
 * activeEngineKind there): the active workspace and session runtime, the
 * engine that runtime runs, and the engine setting.
 */
/**
 * The store already holds this models file with this content. Every chat
 * bubble reads customModels for model names, so a reload that finds the same
 * file keeps the same object and renders nothing again.
 */
function isSameModelsFile(state: AppState, config: ModelsConfig, location: ModelsFileInfo): boolean {
  return state.customModelsError === null
    && state.customModelsFile?.file === location.file
    && JSON.stringify(state.customModels) === JSON.stringify(config)
}

function modelsEngineInputs(state: AppState): readonly unknown[] {
  return [
    state.activeWorkspace?.id,
    state.activeSessionRuntimeId,
    state.piEngine,
    state.settings?.piEngine,
    state.settings?.piExecutablePath,
  ]
}

// The custom-models editor shows the models file of the engine in use, and
// Save writes the file it shows. When that engine may have changed, read the
// file again so the rows and labels follow it; unsaved edits keep their file.
useAppStore.subscribe((state, prev) => {
  if (state.customModelsEdited) return
  const inputs = modelsEngineInputs(state)
  const before = modelsEngineInputs(prev)
  if (inputs.some((input, index) => input !== before[index])) void state.loadCustomModels()
})

// ─── Event Handlers ──────────────────────────────────────────────────────────

// Zustand set supports both object and callback forms
type ZustandSet = (partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => void

/** Keeps the active project's tab shown and drops hidden ids of removed projects. */
function showActiveProjectTab(get: StoreGet, set: ZustandSet): void {
  const state = get()
  const hidden = hiddenTabsAfterActivation(state.hiddenProjectTabIds, state.workspaces, state.activeWorkspace?.id)
  if (hidden === state.hiddenProjectTabIds) return
  set({ hiddenProjectTabIds: hidden })
  rememberHiddenProjectTabs(hidden)
}

function engineDisplayName(engine: AgentEngineKind): string {
  return agentEngineLabel(engine) ?? DEFAULT_AGENT_ENGINE_LABEL
}

function workspaceRemovalPrompt(workspace: Workspace | undefined, workspaceId: string, engine: AgentEngineKind): ConfirmOptions {
  const isWorktree = workspace?.kind === 'worktree'
  const isManagedWorktree = isWorktree && workspace?.managed !== false
  const linkedTask = workspace?.linkedTask
  const isTab = isWorktree || !!linkedTask
  const workspaceLabel = workspace?.name ?? workspaceId
  return {
    title: isTab ? t('store.confirm.closeTabLabel') : t('store.confirm.removeWorkspaceTitle'),
    message: linkedTask
      ? linkedTask.mode === 'isolated'
        ? t('store.confirm.closeIsolatedLinkedTaskMessage', { name: workspaceLabel })
        : t('store.confirm.closeInPlaceLinkedTaskMessage', { name: workspaceLabel })
      : isWorktree
      ? isManagedWorktree
        ? t('store.confirm.closeManagedWorktreeMessage', { name: workspaceLabel })
        : t('store.confirm.closeUnmanagedWorktreeMessage', { name: workspaceLabel })
      : t('store.confirm.removeWorkspaceMessage', { name: workspaceLabel, agent: engineDisplayName(engine) }),
    confirmLabel: isTab ? t('store.confirm.closeTabLabel') : t('common.remove'),
    cancelLabel: t('common.cancel'),
    danger: true,
  }
}

/** Removes a workspace the user agreed to remove; main stops its Pi processes. */
async function removeConfirmedWorkspace(get: StoreGet, set: ZustandSet, workspaceId: string): Promise<void> {
  // Removing the active workspace closes its preview via the adoption
  // below — a dirty editor gets the same ask a workspace switch gives it.
  if (workspaceId === get().activeWorkspace?.id) {
    if (!(await get().confirmDiscardEditorChanges())) return
  }
  const previousActiveId = get().activeWorkspace?.id ?? null
  try {
    const result = await window.piDesktop.workspace.remove(workspaceId)
    await get().loadWorkspaces()
    get().saveComposerDraft(workspaceId, EMPTY_COMPOSER_DRAFT)
    set((state) => ({
      composerDrafts: withoutProjectDrafts(state.composerDrafts, workspaceId, state.sessionRuntimes),
      sendQueues: withoutProjectQueues(state.sendQueues, workspaceId, state.sessionRuntimes),
    }))
    // Main stops the workspace's chats without a closed marker for each.
    forgetChats(set, get, Object.values(get().sessionRuntimes)
      .filter((runtime) => runtime.workspaceId === workspaceId)
      .map((runtime) => runtime.runtimeId))
    get().persistSendQueues()
    adoptMainSideActivation(get, set, previousActiveId)
    if (result.preservedWorktreePaths) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.tabClosedWorktreePreserved', { path: result.preservedWorktreePaths.join(', ') }),
        timestamp: Date.now(),
      })
    }
  } catch (err) {
    get().addMessage({
      id: generateId(),
      role: 'system',
      content: t('store.messages.removeWorkspaceError', { detail: err instanceof Error ? err.message : String(err) }),
      timestamp: Date.now(),
    })
  }
}
// Counts committed assistant messages, so a streamed-text snapshot requested
// for one message is never applied to the next.
let committedStreamCount = 0
let streamingTextBackfill: Promise<void> | null = null

/**
 * Show the status of the restarted process. The caller checked `isCurrent`
 * before this: the status belongs to the chat on screen. A chat switched to
 * during the refresh below keeps its own state.
 */
async function adoptRestartedPi(
  set: ZustandSet,
  get: () => AppState & AppActions,
  status: PiStatus,
  isCurrent: () => boolean
): Promise<void> {
  set({ piStatus: status.status, piStartupPhase: status.startupPhase ?? null, piPid: status.pid, piError: status.error, piEngine: status.engine ?? 'pi' })

  // Re-read session state after a restart so the status bar's model label
  // and stats reflect a changed models.json (mirrors startPi). Without this
  // the label keeps the pre-restart model.
  if (status.status === 'running') {
    await get().refreshSessionState()
    if (!isCurrent()) return
    await get().refreshSessionStats()
    if (!isCurrent()) return
    await get().refreshSessionList()
  }
}

/**
 * Fill the start of a message this view missed: after switching back to a
 * project whose turn kept running, the deltas resume in the middle of the
 * message. Main keeps what the message streamed so far; take it, and the
 * following deltas continue from its end. When it cannot be had, nothing
 * mid-sentence is shown: the "still working" banner stands in until the turn
 * ends and the attach backfill loads the full answer.
 */
function backfillStreamingText(get: () => AppState & AppActions, set: ZustandSet): void {
  if (streamingTextBackfill) return
  const scope = { streamed: committedStreamCount, gen: sessionLoadGeneration, runtimeId: get().activeSessionRuntimeId }
  streamingTextBackfill = window.piDesktop.session.getStreamingText()
    .then((snapshot) => {
      if (!snapshot || scope.streamed !== committedStreamCount || scope.gen !== sessionLoadGeneration ||
        scope.runtimeId !== get().activeSessionRuntimeId) return
      set((state) => ({
        streamingContent: snapshot.content.length >= state.streamingContent.length ? snapshot.content : state.streamingContent,
        streamingThinking: snapshot.thinking.length >= state.streamingThinking.length ? snapshot.thinking : state.streamingThinking,
      }))
    })
    .catch(() => undefined)
    .finally(() => { streamingTextBackfill = null })
}

function handleMessageUpdate(
  event: PiMessageUpdateEvent,
  set: ZustandSet,
  get: () => AppState & AppActions,
): void {
  let missedStart = false
  set((state) => {
    const result = applyMessageUpdate(state, event, chatClock)
    missedStart = result.missedStart
    return result.patch
  })
  if (missedStart) backfillStreamingText(get, set)
}

/** Append the shared transcript notice for an engine event, when it has one. */
function addEventNotice(event: PiRpcEvent, get: () => AppState & AppActions): void {
  const content = chatEventNotice(event)
  if (content) get().addMessage({ id: generateId(), role: 'system', content, timestamp: Date.now() })
}

/** Show or clear the compact buttons' spinner until the next state refresh. */
function setCompacting(set: ZustandSet, isCompacting: boolean): void {
  set((state) => state.sessionState && state.sessionState.isCompacting !== isCompacting
    ? { sessionState: { ...state.sessionState, isCompacting } }
    : {})
}

function handleTurnComplete(
  set: ZustandSet,
  message: Record<string, unknown> | undefined,
  completeTools: boolean
): void {
  committedStreamCount += 1
  set((state) => applyTurnComplete(state, message, { completeTools, activeModel: state.sessionState?.model }, chatClock))
}

/**
 * Spawn-tool events feed the subagent rows, except under an OMP that reports
 * subagents by event: its `task` tool returns at once while the agents run on,
 * so the tool end would mark them done too early. Null: no change.
 */
function subagentTasksAfterTool(
  state: AppState,
  toolName: string,
  event: Omit<SubagentToolEvent, 'source'>
): SubagentTask[] | null {
  if (!isSubagentTool(toolName)) return null
  if (state.piEngine === 'omp' && state.subagentEventsSupported) return null
  const next = applySubagentToolEvent(state.subagentTasks, {
    ...event,
    source: state.piEngine === 'omp' ? 'omp' : 'pi-subagents',
  })
  return next === state.subagentTasks ? null : next
}

function handleToolStart(
  event: PiToolExecutionStartEvent,
  set: ZustandSet
): void {
  set((state) => {
    const patch = applyToolStart(state, event, chatClock)
    const subagentTasks = subagentTasksAfterTool(state, event.toolName, {
      toolCallId: event.toolCallId,
      args: event.args,
      details: undefined,
      phase: 'start',
      isError: false,
    })
    return subagentTasks ? { ...patch, subagentTasks } : patch
  })
}

function handleToolUpdate(
  event: PiToolExecutionUpdateEvent,
  set: ZustandSet
): void {
  set((state) => {
    const patch = applyToolUpdate(state, event)
    const subagentTasks = subagentTasksAfterTool(state, event.toolName, {
      toolCallId: event.toolCallId,
      args: event.args,
      details: event.partialResult.details,
      phase: 'update',
      isError: false,
    })
    return subagentTasks ? { ...patch, subagentTasks } : patch
  })
}

function handleToolEnd(
  event: PiToolExecutionEndEvent,
  set: ZustandSet
): void {
  set((state) => {
    const patch = applyToolEnd(state, event, chatClock)
    const subagentTasks = subagentTasksAfterTool(state, event.toolName, {
      toolCallId: event.toolCallId,
      args: undefined,
      details: event.result.details,
      phase: 'end',
      isError: event.isError,
    })
    return subagentTasks ? { ...patch, subagentTasks } : patch
  })
}

function handleQueueUpdate(
  event: PiQueueUpdateEvent,
  set: ZustandSet
): void {
  set({
    pendingSteering: event.steering,
    pendingFollowUp: event.followUp,
  })
}
