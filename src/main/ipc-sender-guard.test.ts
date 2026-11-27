import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { IpcMain, WebContents } from 'electron'
import {
  isAppWindowSender,
  restrictIpcToAppWindows,
  UNAUTHORIZED_IPC_SENDER_MESSAGE,
  type AppSenderSources,
} from './ipc-sender-guard'

const CHANNEL = 'test:channel'
const RESULT = 'result'

function fakeSender(type: string, session: object): WebContents {
  return { getType: () => type, session } as unknown as WebContents
}

const appSession = {}
const previewSession = {}
const pdfPreviewSession = {}
const mainContents = fakeSender('window', appSession)
const guestContents = fakeSender('webview', previewSession)
const otherWindowContents = fakeSender('window', appSession)
const windowInGuestSession = fakeSender('window', pdfPreviewSession)

const sources: AppSenderSources = {
  appWindowContents: () => [mainContents, null],
  guestSessions: [previewSession, pdfPreviewSession],
}

test('the app window is a sender', () => {
  assert.equal(isAppWindowSender(mainContents, sources), true)
})

test('a webview guest, a guest partition and any other window are refused', () => {
  assert.equal(isAppWindowSender(guestContents, sources), false)
  assert.equal(isAppWindowSender(windowInGuestSession, sources), false)
  assert.equal(isAppWindowSender(otherWindowContents, sources), false)
})

test('a webview guest is refused even when it is listed as an app window', () => {
  const listed: AppSenderSources = { appWindowContents: () => [guestContents], guestSessions: [] }
  assert.equal(isAppWindowSender(guestContents, listed), false)
})

type Listener = (event: { sender: WebContents }, ...args: unknown[]) => unknown

function fakeIpc(): { ipc: IpcMain; handlers: Map<string, Listener>; listeners: Map<string, Listener> } {
  const handlers = new Map<string, Listener>()
  const listeners = new Map<string, Listener>()
  const ipc = {
    handle: (channel: string, listener: Listener) => { handlers.set(channel, listener) },
    on(channel: string, listener: Listener) { listeners.set(channel, listener) },
  } as unknown as IpcMain
  return { ipc, handlers, listeners }
}

test('installing the guard covers channels registered afterwards, with no per-channel change', async () => {
  const { ipc, handlers } = fakeIpc()
  restrictIpcToAppWindows(ipc, (sender) => isAppWindowSender(sender, sources))
  ipc.handle(CHANNEL, () => RESULT)

  const handler = handlers.get(CHANNEL)
  assert.ok(handler)
  assert.equal(await handler({ sender: mainContents }), RESULT)
  assert.throws(() => handler({ sender: guestContents }), new RegExp(UNAUTHORIZED_IPC_SENDER_MESSAGE))
})

test('a send from a refused contents is dropped, and from the app window it arrives', () => {
  const { ipc, listeners } = fakeIpc()
  restrictIpcToAppWindows(ipc, (sender) => isAppWindowSender(sender, sources))
  const seen: unknown[] = []
  ipc.on(CHANNEL, (_event, payload) => { seen.push(payload) })

  listeners.get(CHANNEL)!({ sender: guestContents }, 'from-guest')
  listeners.get(CHANNEL)!({ sender: mainContents }, 'from-app')
  assert.deepEqual(seen, ['from-app'])
})
