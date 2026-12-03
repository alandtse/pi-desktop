import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseAgentMessage } from './message-parsing'
import { IMPORTED_MESSAGE_API, IMPORTED_MESSAGE_MODEL, IMPORTED_MESSAGE_PROVIDER } from '../chat-import'

test('parses user image blocks into named attachments', () => {
  const parsed = parseAgentMessage({
    role: 'user',
    id: 'user-1',
    timestamp: 123,
    content: [
      { type: 'text', text: 'can you see the image?' },
      { type: 'image', mimeType: 'image/png', data: 'abc123' },
    ],
  })

  assert.equal(parsed?.role, 'user')
  assert.equal(parsed?.content, 'can you see the image?')
  assert.deepEqual(parsed?.attachments, [
    { kind: 'image', name: 'Image 1', mimeType: 'image/png', data: 'abc123' },
  ])
})

test('keeps a provided attachment name and numbers unnamed ones', () => {
  const parsed = parseAgentMessage({
    role: 'user',
    content: [
      { type: 'image', mimeType: 'image/png', data: 'a', name: 'shot.png' },
      { type: 'image', mimeType: 'image/jpeg', data: 'b' },
    ],
  })

  assert.deepEqual(parsed?.attachments, [
    { kind: 'image', name: 'shot.png', mimeType: 'image/png', data: 'a' },
    { kind: 'image', name: 'Image 2', mimeType: 'image/jpeg', data: 'b' },
  ])
})

test('user message without images has no attachments', () => {
  const parsed = parseAgentMessage({ role: 'user', content: [{ type: 'text', text: 'hi' }] })
  assert.equal(parsed?.attachments, undefined)
})

test('ignores image blocks missing mimeType or data', () => {
  const parsed = parseAgentMessage({
    role: 'user',
    content: [
      { type: 'image', mimeType: 'image/png' },
      { type: 'image', data: 'no-mime' },
    ],
  })
  assert.equal(parsed?.attachments, undefined)
})

test('parses assistant text, thinking, tool calls, and model metadata', () => {
  const parsed = parseAgentMessage({
    role: 'assistant',
    model: 'gpt-5.5',
    provider: 'openai-codex',
    content: [
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'answer' },
      { type: 'toolCall', id: 't1', name: 'bash', arguments: { cmd: 'ls' } },
    ],
  })

  assert.equal(parsed?.role, 'assistant')
  assert.equal(parsed?.content, 'answer')
  assert.equal(parsed?.thinking, 'hmm')
  assert.equal(parsed?.model, 'gpt-5.5')
  assert.equal(parsed?.provider, 'openai-codex')
  assert.deepEqual(parsed?.toolCalls, [
    { id: 't1', name: 'bash', arguments: JSON.stringify({ cmd: 'ls' }) },
  ])
})

test('parses toolResult text content', () => {
  const parsed = parseAgentMessage({ role: 'toolResult', content: [{ type: 'text', text: 'output' }] })
  assert.equal(parsed?.role, 'toolResult')
  assert.equal(parsed?.content, 'output')
})

test('returns null for non-objects and unknown roles', () => {
  assert.equal(parseAgentMessage(null), null)
  assert.equal(parseAgentMessage('nope'), null)
  assert.equal(parseAgentMessage({ role: 'mystery' }), null)
})

test('a reloaded answer the user stopped keeps its stopped mark', () => {
  const stopped = parseAgentMessage({ role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: 'Half' }] })
  assert.equal(stopped?.stopped, true)
  const finished = parseAgentMessage({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'All' }] })
  assert.equal(finished?.stopped, undefined)
})

test('renders a displayed extension message as system text', () => {
  // /remote-pi pair emits the QR this way: a custom_message record with a plain
  // string body and no role.
  const parsed = parseAgentMessage({
    type: 'custom_message',
    customType: 'remote-pi:pair-code',
    content: 'Scan to pair:\n\nXXXX',
    display: true,
    timestamp: 1,
  })
  assert.equal(parsed?.role, 'system')
  assert.equal(parsed?.content, 'Scan to pair:\n\nXXXX')
})

test('drops extension messages that opt out of display', () => {
  // relay-state and name-assigned records are bookkeeping; showing them would
  // bury the chat in status noise.
  const hidden = parseAgentMessage({
    type: 'custom_message',
    customType: 'remote-pi:relay-state',
    content: 'connected',
    display: false,
    timestamp: 1,
  })
  assert.equal(hidden, null)
})

test('drops an extension message with an empty body', () => {
  const blank = parseAgentMessage({
    type: 'custom_message',
    customType: 'remote-pi:name-assigned',
    content: '   \n ',
    display: true,
    timestamp: 1,
  })
  assert.equal(blank, null)
})

test('an extension message is rendered live, not only after a reload', () => {
  // `/remote-pi pair` sends its QR and pairing code as a custom_message with no
  // `role` field. The live `message_start` handler used to accept only
  // role === 'user', so the code never appeared until the session was reopened
  // and the record was parsed from history.
  const record = {
    type: 'custom_message',
    customType: 'remote-pi:pair-code',
    display: true,
    content: 'remotepi://pair?t=abc&epk=def&n=desktop',
    timestamp: Date.now(),
  }
  const parsed = parseAgentMessage(record)
  assert.ok(parsed, 'the live record parses')
  assert.match(parsed!.content, /remotepi:\/\/pair/, 'its content survives into the transcript')

  // Bookkeeping records stay out of the transcript.
  assert.equal(parseAgentMessage({ ...record, display: false }), null)
  assert.equal(parseAgentMessage({ ...record, content: '   ' }), null)
})

test('an extension message keeps the payload it attached', () => {
  // The pairing code sends `uri` plus `expiresAt` alongside the rendered text, so
  // the panel can say when a code dies rather than leaving a dead one looking
  // live. Dropping `details` threw that away.
  const parsed = parseAgentMessage({
    type: 'custom_message',
    customType: 'remote-pi:pair-code',
    display: true,
    content: 'remotepi://pair?t=abc',
    details: { uri: 'remotepi://pair?t=abc', expiresAt: 1792216070980, roomId: 'p53MO2xB2bhV' },
    timestamp: 1,
  })
  assert.ok(parsed)
  assert.equal(parsed!.customDetails?.expiresAt, 1792216070980)
  assert.equal(parsed!.customDetails?.roomId, 'p53MO2xB2bhV')

  // A record with no details at all stays exactly as it was.
  const bare = parseAgentMessage({
    type: 'custom_message', customType: 'x', display: true, content: 'hi', timestamp: 1,
  })
  assert.equal(bare?.customDetails, undefined)
})

test('a live extension message parses even though its shape differs from the record', () => {
  // The two shapes, straight from pi: `agent-session.js` sendCustomMessage builds
  // the live one, session-manager.js appendCustomMessageEntry writes the saved one.
  const live = {
    role: 'custom',
    customType: 'remote-pi:pair-code',
    content: '📱 Scan to pair:\n\n█▀▄\n▀▄█',
    display: true,
    details: { uri: 'remotepi://pair?t=abc&epk=def', expiresAt: 1792216070980 },
    timestamp: Date.now(),
  }
  const saved = { ...live, role: undefined, type: 'custom_message', id: 'e1' }

  for (const record of [live, saved]) {
    const parsed = parseAgentMessage(record)
    assert.ok(parsed, 'the extension message must not be dropped')
    assert.equal(parsed.role, 'system')
    assert.ok(parsed.content.includes('Scan to pair'))
  }

  // The payload rides along, so a panel can show the expiry instead of a code
  // that looks live forever.
  assert.equal(parseAgentMessage(live)?.customDetails?.expiresAt, 1792216070980)

  // `display: false` is the extension saying "bookkeeping", not "show this".
  assert.equal(parseAgentMessage({ ...live, display: false }), null)
})

test('a tool result keeps its structured payload so the task list can be rebuilt', () => {
  // The parser used to drop `details`, which is why a session reloaded from its file
  // could not recover the agent's task list: the only trace left in the message was
  // prose. The snapshot is the same envelope rpiv-todo writes to the branch entry.
  const details = { action: 'write', tasks: [{ id: 1, subject: 'first', status: 'completed' }], nextId: 2 }
  const parsed = parseAgentMessage({
    role: 'toolResult',
    toolName: 'todo',
    content: [{ type: 'text', text: 'Task list updated' }],
    details,
    timestamp: 1793257164761,
  })
  assert.deepEqual(parsed?.toolDetails, details, 'the snapshot must survive parsing')
  assert.equal(parsed?.timestamp, 1793257164761, 'and its own clock comes with it')
})

test('a tool result whose payload is not a record carries no snapshot', () => {
  // A bare string or number says nothing this app reads, and keeping it would make
  // callers guard a type the shape already rules out.
  const parsed = parseAgentMessage({ role: 'toolResult', content: [{ type: 'text', text: 'ok' }], details: 'done' })
  assert.equal(parsed?.toolDetails, undefined)
})

// ---- leaked model tool-call syntax -----------------------------------------
// DeepSeek writes its call wrapper into the text channel, using U+FF5C
// FULLWIDTH VERTICAL LINE rather than an ASCII bar. Reproduced from a real
// session: ./--C--Users-Alan--/2026-10-17T04-22-13-249Z_01a14818-9601-70ae-8e63-1d71ccd39367.jsonl

const LEAK_BAR = '\uFF5C'
const LEAK_OPEN = '<' + LEAK_BAR + 'DSML' + LEAK_BAR + ' '
const LEAK_CLOSE = '</' + LEAK_BAR + 'DSML' + LEAK_BAR + ' '

test('an opening wrapper tag is stripped and the prose beside it is kept', () => {
  const parsed = parseAgentMessage({
    role: 'assistant',
    provider: 'ollama-cloud',
    model: 'deepseek-v4.1-flash:1017',
    content: [
      {
        type: 'text',
        text: '\n' + LEAK_OPEN + 'parameter name="content" string="true">Creating one naming function both surfaces use.',
      },
      { type: 'toolCall', id: 'call-1', name: 'write', arguments: { path: 'src/x.ts' } },
    ],
    timestamp: 1793300000000,
  })
  assert.equal(parsed?.content, 'Creating one naming function both surfaces use.')
  assert.equal(parsed?.toolCalls?.length, 1, 'the structured call is untouched')
})

test('a message that is only closing wrapper tags is dropped, not blanked', () => {
  const text = '\n' + LEAK_CLOSE + 'invoke>\n' + LEAK_CLOSE + 'calls>'
  const parsed = parseAgentMessage({
    role: 'assistant',
    provider: 'ollama-cloud',
    content: [{ type: 'text', text }],
    timestamp: 1793300000000,
  })
  assert.equal(parsed, null, 'wrapper scaffolding is not a message')
})

test('an ordinary assistant turn is unaffected by the sanitizer', () => {
  const parsed = parseAgentMessage({
    role: 'assistant',
    provider: 'ollama-cloud',
    content: [{ type: 'text', text: 'All three checks passed.' }],
    timestamp: 1793300000000,
  })
  assert.equal(parsed?.content, 'All three checks passed.')
})

test('imported assistant messages have no model', () => {
  const parsed = parseAgentMessage({
    role: 'assistant',
    content: [{ type: 'text', text: 'from an imported chat' }],
    api: IMPORTED_MESSAGE_API,
    provider: IMPORTED_MESSAGE_PROVIDER,
    model: IMPORTED_MESSAGE_MODEL,
  })
  assert.equal(parsed?.content, 'from an imported chat')
  assert.equal(parsed?.model, undefined)
})
