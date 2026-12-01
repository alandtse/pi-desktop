import { test } from 'node:test'
import assert from 'node:assert/strict'
import { StringDecoder } from 'node:string_decoder'
import { BoundedTextBuffer, LineStream } from './line-stream'

// ─── LineStream: where lines end ─────────────────────────────────────────────

test('a line split across chunks is emitted once, whole', () => {
  const stream = new LineStream()
  assert.deepEqual(stream.push('{"a":'), [])
  assert.deepEqual(stream.push('1}'), [])
  assert.deepEqual(stream.push('\n'), ['{"a":1}'])
})

test('two lines in one chunk come back in order, and the remainder waits', () => {
  const stream = new LineStream()
  assert.deepEqual(stream.push('one\ntwo\nthr'), ['one', 'two'])
  assert.equal(stream.pending, 'thr')
  assert.deepEqual(stream.push('ee\n'), ['three'])
})

test('blank lines carry nothing and are dropped', () => {
  // Every consumer of this stream parses JSON; an empty segment would be a
  // parse error in each of the five, so it is dropped once, here.
  const stream = new LineStream()
  assert.deepEqual(stream.push('\n\n\n'), [])
  assert.deepEqual(stream.push('a\n\nb\n'), ['a', 'b'])
})

test('CRLF leaves no stray carriage return', () => {
  const stream = new LineStream()
  assert.deepEqual(stream.push('a\r\nb\r\n'), ['a', 'b'])
})

test('an empty chunk is ignored without disturbing the remainder', () => {
  const stream = new LineStream()
  assert.deepEqual(stream.push('part'), [])
  assert.deepEqual(stream.push(''), [])
  assert.equal(stream.pending, 'part')
})

test('flush returns a last line that never got a newline', () => {
  // A CLI that does not end its output with a newline must not lose the line.
  const stream = new LineStream()
  stream.push('no newline here')
  assert.deepEqual(stream.flush(), ['no newline here'])
  assert.equal(stream.pending, '')
})

test('flush after a trailing newline yields nothing', () => {
  const stream = new LineStream()
  assert.deepEqual(stream.push('done\n'), ['done'])
  assert.deepEqual(stream.flush(), [])
})

test('flush accepts a final decoder chunk', () => {
  const stream = new LineStream()
  stream.push('tail')
  assert.deepEqual(stream.flush(' plus'), ['tail plus'])
})

test('reset drops a partial line so a torn-down process leaks nothing', () => {
  const stream = new LineStream()
  stream.push('half a fra')
  stream.reset()
  assert.deepEqual(stream.flush(), [])
  assert.equal(stream.pending, '')
})

test('a multi-megabyte line reassembles byte-identically at any chunk size', () => {
  // Multi-byte characters are the risky part: a chunk boundary can land inside
  // one, which is why the caller decodes through StringDecoder first.
  const body = `${'é'.repeat(400_000)}${'漢字'.repeat(50_000)}`
  const line = `{"text":"${body}"}`
  const bytes = Buffer.from(`${line}\n`, 'utf8')

  for (const chunkSize of [7, 1024, 8 * 1024, 64 * 1024, 256 * 1024]) {
    const stream = new LineStream()
    const decoder = new StringDecoder('utf8')
    const lines: string[] = []
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      lines.push(...stream.push(decoder.write(bytes.subarray(offset, offset + chunkSize))))
    }
    lines.push(...stream.flush(decoder.end()))
    assert.deepEqual(lines, [line], `chunk size ${chunkSize}`)
  }
})

test('receiving one huge line stays linear in its size, not in chunks times size', () => {
  // The regression this class exists for: appending each chunk to one growing
  // string made this quadratic. 8 MB in 8 KB chunks used to take ~5 s; a
  // generous ceiling still fails loudly if that shape comes back.
  const chunk = 'x'.repeat(8 * 1024)
  const chunks = 1024
  const stream = new LineStream()
  const started = process.hrtime.bigint()
  let emitted = 0
  for (let i = 0; i < chunks; i += 1) emitted += stream.push(chunk).length
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
  assert.equal(emitted, 0)
  assert.equal(stream.flush()[0].length, chunk.length * chunks)
  assert.ok(elapsedMs < 3000, `took ${elapsedMs.toFixed(0)} ms`)
})

// ─── BoundedTextBuffer: how much of a stream is kept ─────────────────────────

test('a bounded buffer keeps the most recent text', () => {
  // The tail is what explains a failure: a process says why it died last.
  const buffer = new BoundedTextBuffer(10)
  buffer.append('0123456789')
  buffer.append('abc')
  assert.equal(buffer.toString(), '3456789abc')
  assert.equal(buffer.length, 10)
})

test('a bounded buffer never exceeds its ceiling, however much arrives', () => {
  const buffer = new BoundedTextBuffer(100)
  for (let i = 0; i < 500; i += 1) buffer.append('x'.repeat(50))
  assert.equal(buffer.length, 100)
})

test('setting a reason is bounded too, since a reason can embed captured output', () => {
  const buffer = new BoundedTextBuffer(8)
  buffer.set('a'.repeat(100))
  assert.equal(buffer.length, 8)
  assert.equal(buffer.toString(), 'a'.repeat(8))
})

test('clearing leaves nothing behind', () => {
  const buffer = new BoundedTextBuffer(100)
  buffer.append('something')
  buffer.clear()
  assert.equal(buffer.toString(), '')
  assert.equal(buffer.length, 0)
})

test('an empty append does not disturb the buffer', () => {
  const buffer = new BoundedTextBuffer(100)
  buffer.append('kept')
  buffer.append('')
  assert.equal(buffer.toString(), 'kept')
})
