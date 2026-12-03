/**
 * The transcript of a session file, without an agent.
 *
 * A chat bound to a session cannot ask Pi for its history until its process is
 * ready, and starting one takes seconds (measured: 6.5 s for a 10.7 MB session
 * on this machine). In that window the only thing standing between the user and
 * the conversation they were reading is a spinner, which is what made a restart
 * feel like the history had to be downloaded again.
 *
 * The file is the answer: Pi writes every message to the session JSONL as it
 * commits, so the conversation is on disk before the agent that wrote it is
 * gone. This reads it back in the same shape `get_messages` returns, so the
 * renderer parses one format instead of two.
 *
 * Deliberately narrow:
 *  - Only the current branch (the parent chain of the last record). A session
 *    file keeps abandoned branches, and showing them would resurrect turns the
 *    user forked away from.
 *  - Only when no runtime can answer. A running agent is authoritative, and two
 *    sources reconciling is how a duplicate transcript happens.
 *  - Only the last MAX_MESSAGES_FOR_UI messages, matching what `get_messages`
 *    would have shipped, so the renderer's chunked parse sees the same size.
 */
import { readFile } from 'fs/promises'

import { MAX_MESSAGES_FOR_UI } from './get-messages-trim'
import { isWithinSessionRoots } from './pi-paths'

interface SessionRecord {
  id?: unknown
  parentId?: unknown
  type?: unknown
  message?: unknown
  customType?: unknown
  content?: unknown
  timestamp?: unknown
}

/** Parsed records, tolerating a half-written final line and corrupt lines. */
function parseRecords(content: string): SessionRecord[] {
  const records: SessionRecord[] = []
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const value: unknown = JSON.parse(trimmed)
      if (value && typeof value === 'object') records.push(value as SessionRecord)
    } catch {
      // A record the process was still writing when it died. The ones before it
      // still describe the conversation.
      continue
    }
  }
  return records
}

/**
 * The records on the session's current branch, oldest first.
 *
 * The branch is the parent chain of the last record. Records without an `id`
 * or `parentId` (the header, settings changes) are not part of a chain and are
 * filtered by their type instead.
 */
function branchRecords(records: readonly SessionRecord[]): SessionRecord[] {
  if (records.length === 0) return []
  const byId = new Map<string, SessionRecord>()
  for (const record of records) {
    if (typeof record.id === 'string') byId.set(record.id, record)
  }
  // Walk back from the last record that has a chain. A file whose records carry
  // no ids (an older layout) has no branch to follow, so every record counts.
  let leaf: SessionRecord | undefined
  for (let index = records.length - 1; index >= 0; index--) {
    if (typeof records[index].id === 'string') {
      leaf = records[index]
      break
    }
  }
  if (!leaf) return [...records]

  const chain: SessionRecord[] = []
  const seen = new Set<string>()
  for (let record: SessionRecord | undefined = leaf; record && typeof record.id === 'string';) {
    if (seen.has(record.id)) break
    seen.add(record.id)
    chain.push(record)
    record = typeof record.parentId === 'string' ? byId.get(record.parentId) : undefined
  }
  return chain.reverse()
}

/**
 * The messages a session file holds, in `get_messages` shape.
 *
 * Returns null rather than an empty list when the file cannot be read: an empty
 * transcript replaces what the user is reading with nothing, while null lets the
 * caller fall back to waiting for the agent.
 */
export async function messagesFromSessionFile(sessionPath: string): Promise<unknown[] | null> {
  // The path arrives over IPC and decides what gets read. Confining it to the
  // session roots is what keeps a crafted renderer from reading arbitrary files
  // through this channel.
  if (!isWithinSessionRoots(sessionPath)) return null
  let content: string
  try {
    content = await readFile(sessionPath, 'utf8')
  } catch {
    return null
  }

  const messages: unknown[] = []
  for (const record of branchRecords(parseRecords(content))) {
    if (record.type === 'message' && record.message && typeof record.message === 'object') {
      messages.push(record.message)
      continue
    }
    // An extension's own message. `get_messages` ships these too, so leaving
    // them out would make the file's transcript differ from the agent's for the
    // same session -- the pairing code is the visible case.
    if (record.type === 'custom_message' && typeof record.customType === 'string') {
      messages.push({
        type: 'custom_message',
        customType: record.customType,
        content: record.content,
        timestamp: record.timestamp,
      })
    }
  }

  return messages.slice(-MAX_MESSAGES_FOR_UI)
}
