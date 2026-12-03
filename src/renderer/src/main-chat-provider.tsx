import { useMemo, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useAppStore, activeQueueKey, EMPTY_COMPOSER_DRAFT, type ComposerAttachment, type ComposerDraft } from './store'
import { ChatSessionContext, type ChatSessionBindings } from './chat-session-context'
import { isChatVisible, useCommandCatalog } from './hooks'
import { promptOriginLabel } from './prompt-origin-label'
import { DEFAULT_SETTINGS } from '../../shared/default-settings'
import { t } from '../../shared/i18n'
import { attachmentDialogOptions } from '../../shared/attachment-dialog'
import { composePrompt } from './utils/compose-prompt'
import { readAttachmentBatch, type AttachmentBatch } from './utils/attachment-batch'
import { TurnActivityLine } from './components/turn-activity-line'
import { SubagentProgress } from './components/subagent-progress'

const mainVoice: ChatSessionBindings['voice'] = {
  loadStatus: () => window.piDesktop.voice.status(),
  transcribeOnServer: (audio) => window.piDesktop.voice.transcribe(audio),
  openSettings: () => useAppStore.getState().setCurrentView('settings'),
  globalShortcuts: true,
}

export function MainChatProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const state = useAppStore(useShallow((s) => ({
    workspaceId: s.activeWorkspace?.id ?? '', runtimeId: s.activeSessionRuntimeId,
    activeChatKey: s.activeChatKey, activeRemoteRef: s.activeRemoteRef,
    visible: isChatVisible(s), settings: s.settings, settingsDraft: s.settingsDraft,
    engine: s.piEngine, status: s.piStatus, session: s.sessionState,
    loading: s.sessionLoading, streaming: s.isStreaming,
    focusRequested: s.composerFocusRequested, pendingInsert: s.pendingInsert,
    history: s.promptHistory, historyBlocked: s.commandPaletteOpen,
    modelPickerOpen: s.modelPickerOpen, request: s.extensionUiRequest, notify: s.extensionNotify,
    remotePromptIds: s.remotePromptIds, sessionList: s.sessionList,
    queues: s.sendQueues, heldQueues: s.heldSendQueues,
  })))
  const { builtins, allCommands } = useCommandCatalog()
  const chatKey = state.activeChatKey || state.workspaceId
  const owner = useMemo(() => {
    const workspaceId = state.workspaceId
    const draftKey = chatKey
    return {
      readDraft: () => useAppStore.getState().composerDrafts[draftKey] ?? EMPTY_COMPOSER_DRAFT,
      saveDraft: (draft: ComposerDraft) =>
        useAppStore.getState().saveComposerDraft(draftKey, draft),
      submit: async (text: string, attachments: ComposerAttachment[], intent: 'send' | 'send-now'): Promise<boolean> => {
        const current = useAppStore.getState()
        if ((current.activeWorkspace?.id ?? '') !== workspaceId) return false
        // A queued message belongs to the chat it was typed in. Without a
        // chat bound yet there is nothing to queue on, so it goes out now.
        const queueKey = activeQueueKey(current)
        if (intent === 'send' && current.isStreaming && queueKey !== '') {
          current.queuePrompt(queueKey, text, attachments)
        } else {
          const prompt = composePrompt(text, attachments)
          await current.sendPrompt(prompt.message, prompt.options)
        }
        return true
      },
      pickAttachments: async (): Promise<AttachmentBatch> => {
        const paths = await window.piDesktop.system.openAttachmentDialog(attachmentDialogOptions())
        const batch = await readAttachmentBatch(paths.map((path) => ({
          label: path, path, read: () => window.piDesktop.files.readAttachment(path),
        })), () => (useAppStore.getState().activeWorkspace?.id ?? '') === workspaceId)
        return batch ?? { attachments: [], errors: [] }
      },
    }
  }, [state.workspaceId, chatKey])
  const bindings = useMemo<ChatSessionBindings>(() => {
    const settings = { ...DEFAULT_SETTINGS, ...state.settings, ...state.settingsDraft }
    const actions = useAppStore.getState()
    const queueKey = activeQueueKey({
      activeRemoteRef: state.activeRemoteRef,
      sessionState: state.session,
      activeSessionRuntimeId: state.runtimeId,
      activeChatKey: state.activeChatKey,
    })
    const isRemote = state.activeRemoteRef !== null
    const remoteLabel = state.activeRemoteRef ? (state.activeRemoteRef.hostname || 'remote') : null
    return {
      engine: state.engine ?? 'pi', settings, permissionMode: settings.permissionMode,
      setPermissionMode: actions.setPermissionMode,
      models: {
        scopeKey: state.runtimeId ?? chatKey, status: isRemote ? 'running' : state.status,
        model: state.session?.model ?? null, thinkingLevel: state.session?.thinkingLevel ?? null,
        pendingModel: null, pendingThinkingLevel: null, useDefaults: true, locked: false,
        open: state.modelPickerOpen,
        setOpen: (open) => useAppStore.setState({ modelPickerOpen: open }),
        list: actions.listModels,
        select: async (model) => {
          if (!(await useAppStore.getState().setModel(model.provider, model.id))) {
            throw new Error(t('store.messages.unknownError'))
          }
        },
        selectThinking: async (level) => {
          if (!(await useAppStore.getState().setThinkingLevel(level))) {
            throw new Error(t('store.messages.unknownError'))
          }
        },
        cycle: actions.cycleModel,
      },
      approval: {
        request: state.request, notify: state.notify, answering: false,
        origin: state.request ? promptOriginLabel(state.remotePromptIds[state.request.id], state.sessionList) : null,
        respond: actions.respondExtensionUi, cancel: actions.dismissExtensionUi,
        respondAsk: actions.respondAskFlow, cancelAsk: actions.cancelAskFlow,
        dismissNotify: actions.dismissExtensionNotify,
      },
      composer: {
        scopeKey: chatKey, active: state.visible, loading: state.loading,
        streaming: state.streaming, sending: false, focusRequested: state.focusRequested,
        allowDraftWhileStarting: true,
        remoteLabel,
        requestFocus: () => useAppStore.setState({ composerFocusRequested: true }),
        clearFocusRequest: () => useAppStore.setState({ composerFocusRequested: false }),
        pendingInsert: state.pendingInsert, clearPendingInsert: actions.clearPendingInsert,
        ...owner,
        history: state.history, historyBlocked: state.historyBlocked, recordPrompt: actions.recordPrompt,
        stop: actions.abort, escape: 'abort',
        searchFiles: (query) => window.piDesktop.files.search(query),
        getPathForFile: (file) => window.piDesktop.system.getPathForFile(file),
        commands: allCommands, guiCommands: builtins,
        queue: queueKey === '' ? undefined : {
          prompts: state.queues[queueKey] ?? [], hold: state.heldQueues[queueKey],
          remove: (id) => useAppStore.getState().removeQueuedPrompt(queueKey, id),
          sendNow: (id) => useAppStore.getState().sendQueuedPromptNow(queueKey, id),
        },
        openNotes: () => useAppStore.getState().setNotePickerOpen(true),
        searchWorkspace: actions.toggleFileSearch,
        runCouncil: settings.council.enabled ? actions.runCouncil : undefined,
        adornment: <>
          <TurnActivityLine onStop={actions.abort} />
          <div className="pointer-events-auto absolute bottom-full left-[5%] right-[5%] z-20 mb-0">
            <SubagentProgress />
          </div>
        </>,
      },
      voice: mainVoice,
    }
  }, [state, chatKey, owner, builtins, allCommands])
  return <ChatSessionContext.Provider value={bindings}>{children}</ChatSessionContext.Provider>
}
