import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'

/**
 * IPC from app windows only.
 *
 * Every `ipcMain.handle` and `ipcMain.on` channel serves this app's own windows
 * and nothing else. Before this guard, each handler had to remember to call
 * `assertTrustedSender` itself: of the ~185 registrations, 76 sat in files that
 * never call it at all (`settings.ts`, `workspace-handlers.ts`,
 * `system-handlers.ts`, `council-handlers.ts`, `models-config-handlers.ts`), so
 * a `<webview>` guest rendering a preview inside this process could reach
 * privileged channels.
 *
 * Installed once, before any handler is registered, so a new channel cannot be
 * left out by omission.
 */

/** `WebContents.getType()` of a `<webview>` guest. */
export const GUEST_CONTENTS_TYPE = 'webview'
export const UNAUTHORIZED_IPC_SENDER_MESSAGE = 'Unauthorized IPC sender'

export interface AppSenderSources {
  /** The contents of the app's own windows; null while one is closed. */
  appWindowContents(): ReadonlyArray<WebContents | null | undefined>
  /** Sessions of the preview partitions, whose guests must never reach IPC. */
  guestSessions: ReadonlyArray<unknown>
}

export function isAppWindowSender(sender: WebContents, sources: AppSenderSources): boolean {
  if (sender.getType() === GUEST_CONTENTS_TYPE) return false
  if (sources.guestSessions.includes(sender.session)) return false
  return sources.appWindowContents().includes(sender)
}

/**
 * Wraps `handle` and `on` of `ipc`, so each later registration checks its
 * sender first. An `invoke` from a refused sender rejects; a `send` from one is
 * dropped, because there is nobody to report it to.
 */
export function restrictIpcToAppWindows(ipc: IpcMain, isAllowed: (sender: WebContents) => boolean): void {
  const handle = ipc.handle.bind(ipc)
  const on = ipc.on.bind(ipc)
  ipc.handle = (channel, listener) => {
    handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (!isAllowed(event.sender)) throw new Error(UNAUTHORIZED_IPC_SENDER_MESSAGE)
      return listener(event, ...args)
    })
  }
  ipc.on = (channel, listener) => on(channel, (event: IpcMainEvent, ...args: unknown[]) => {
    if (isAllowed(event.sender)) listener(event, ...args)
  })
}
