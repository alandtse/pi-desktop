import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { messagesFromSessionFile } from './session-file-messages'
import { MAX_MESSAGES_FOR_UI } from './get-messages-trim'

/**
 * These tests run against a temporary agent directory. `isWithinSessionRoots`
 * confines the reader to the session roots, so the fixture has to live inside
 * one, and the real `~/.pi` store must not be touched.
 */
let agentDir = ''
let sessionsRoot = ''
let previousAgentDir: string | undefined

before(async () => {
  agentDir = await mkdtemp(join(tmpdir(), 'pi-session-file-'))
  sessionsRoot = join(agentDir, 'sessions', '--tmp-project--')
  await mkdir(sessionsRoot, { recursive: true })
  previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
})

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  await rm(agentDir, { recursive: true, force: true })
})

/** Records written as JSONL, the way Pi writes a session. */
async function writeSession(name: string, records: unknown[]): Promise<string> {
  const path = join(sessionsRoot, name)
  await writeFile(path, records.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8')
  return path
}

function userMessage(id: string, parentId: string | null, text: string) {
  return {
    id,
    parentId,
    type: 'message',
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1 },
  }
}

function assistantMessage(id: string, parentId: string, text: string) {
  return {
    id,
    parentId,
    type: 'message',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      timestamp: 2,
      model: 'some-model',
      provider: 'some-provider',
    },
  }
}

test('a session file is read back as messages, in order', async () => {
  const path = await writeSession('basic.jsonl', [
    { type: 'session', version: 3, id: 'session-id' },
    userMessage('a', null, 'first prompt'),
    assistantMessage('b', 'a', 'the answer'),
  ])
  const messages = await messagesFromSessionFile(path)
  assert.ok(messages, 'the file must be readable')
  assert.deepEqual(
    messages.map((m) => (m as { role: string }).role),
    ['user', 'assistant'],
  )
  const assistant = messages[1] as { content: Array<{ text: string }> }
  assert.equal(assistant.content[0].text, 'the answer')
})

test('only the current branch is returned, not abandoned ones', async () => {
  // a -> b -> c is the branch that was forked away from; a -> d is the live one.
  const path = await writeSession('branched.jsonl', [
    userMessage('a', null, 'the original prompt'),
    assistantMessage('b', 'a', 'abandoned answer'),
    userMessage('c', 'b', 'abandoned follow-up'),
    userMessage('d', 'a', 'the kept follow-up'),
    assistantMessage('e', 'd', 'the kept answer'),
  ])
  const messages = await messagesFromSessionFile(path)
  assert.ok(messages)
  const texts = messages.map((m) => {
    const message = m as { content: Array<{ text?: string }> }
    return message.content[0]?.text ?? ''
  })
  assert.deepEqual(texts, ['the original prompt', 'the kept follow-up', 'the kept answer'])
})

test('a half-written final line is skipped, not fatal', async () => {
  const path = join(sessionsRoot, 'partial.jsonl')
  const good = [userMessage('a', null, 'complete'), assistantMessage('b', 'a', 'also complete')]
  await writeFile(
    path,
    good.map((record) => JSON.stringify(record)).join('\n') + '\n{"id":"c","parentId":"b","type":"mess',
    'utf8',
  )
  const messages = await messagesFromSessionFile(path)
  assert.ok(messages)
  assert.equal(messages.length, 2, 'the records before the torn write survive')
})

test('a file the size limit would trim keeps only the last messages', async () => {
  const records = [userMessage('u0', null, 'start')]
  for (let index = 1; index <= MAX_MESSAGES_FOR_UI + 10; index++) {
    records.push(assistantMessage(`a${index}`, index === 1 ? 'u0' : `a${index - 1}`, `answer ${index}`))
  }
  const path = await writeSession('long.jsonl', records)
  const messages = await messagesFromSessionFile(path)
  assert.ok(messages)
  // The same window `get_messages` ships, so the renderer's chunked parse sees
  // the same size from either source.
  assert.equal(messages.length, MAX_MESSAGES_FOR_UI)
  const last = messages[messages.length - 1] as { content: Array<{ text: string }> }
  assert.equal(last.content[0].text, `answer ${MAX_MESSAGES_FOR_UI + 10}`)
})

test('an extension message is kept, as get_messages keeps it', async () => {
  const path = await writeSession('custom.jsonl', [
    userMessage('a', null, 'prompt'),
    {
      id: 'b',
      parentId: 'a',
      type: 'custom_message',
      customType: 'remote-pi:pair-code',
      content: 'remotepi://pair?code=1234',
      timestamp: 3,
    },
  ])
  const messages = await messagesFromSessionFile(path)
  assert.ok(messages)
  assert.deepEqual(messages[1], {
    type: 'custom_message',
    customType: 'remote-pi:pair-code',
    content: 'remotepi://pair?code=1234',
    timestamp: 3,
  })
})

test('a path outside the session roots is refused', async () => {
  const outside = join(tmpdir(), 'not-a-session.jsonl')
  await writeFile(outside, JSON.stringify(userMessage('a', null, 'secret')) + '\n', 'utf8')
  try {
    assert.equal(
      await messagesFromSessionFile(outside),
      null,
      'the reader must not be a way to read arbitrary files',
    )
  } finally {
    await rm(outside, { force: true })
  }
})

test('a missing file yields null so the caller waits for the agent', async () => {
  assert.equal(await messagesFromSessionFile(join(sessionsRoot, 'absent.jsonl')), null)
})
