import assert from 'node:assert/strict'
import { test } from 'node:test'
import { StringDecoder } from 'node:string_decoder'
import { JsonlChunkAssembler } from './jsonl-chunk-assembler'

test('a line split across chunks is returned once, whole', () => {
  const assembler = new JsonlChunkAssembler()
  assert.deepEqual(assembler.push('{"a":'), [])
  assert.deepEqual(assembler.push('1}'), [])
  assert.deepEqual(assembler.push('\n'), ['{"a":1}'])
})

test('two lines in one chunk are both returned, in order', () => {
  const assembler = new JsonlChunkAssembler()
  assert.deepEqual(assembler.push('one\ntwo\n'), ['one', 'two'])
})

test('the remainder after the last newline waits for the next chunk', () => {
  const assembler = new JsonlChunkAssembler()
  assert.deepEqual(assembler.push('one\ntw'), ['one'])
  assert.deepEqual(assembler.push('o\n'), ['two'])
})

test('CRLF line endings lose the carriage return', () => {
  const assembler = new JsonlChunkAssembler()
  assert.deepEqual(assembler.push('one\r\ntwo\r\n'), ['one', 'two'])
})

test('blank lines are skipped, so a stray newline never parses as JSON', () => {
  const assembler = new JsonlChunkAssembler()
  assert.deepEqual(assembler.push('one\n\n\ntwo\n'), ['one', 'two'])
})

test('empty chunks change nothing', () => {
  const assembler = new JsonlChunkAssembler()
  assert.deepEqual(assembler.push(''), [])
  assert.deepEqual(assembler.push('one\n'), ['one'])
  assert.deepEqual(assembler.push(''), [])
})

test('end flushes a final line that has no trailing newline', () => {
  const assembler = new JsonlChunkAssembler()
  assert.deepEqual(assembler.push('one\ntw'), ['one'])
  assert.deepEqual(assembler.end('o', ), ['two'])
})

test('end after a trailing newline yields nothing left over', () => {
  const assembler = new JsonlChunkAssembler()
  assembler.push('one\n')
  assert.deepEqual(assembler.end(), [])
})

test('reset drops a partial line', () => {
  const assembler = new JsonlChunkAssembler()
  assembler.push('partial')
  assembler.reset()
  assert.deepEqual(assembler.push('fresh\n'), ['fresh'])
})

test('a multi-megabyte line reassembles byte-identically at every chunk size', () => {
  // The shape that caused the freeze: one JSONL line far larger than any pipe
  // buffer, delivered in many chunks. Correctness must not depend on where the
  // chunk boundaries fall, including inside a multi-byte character.
  const payload = 'é'.repeat(400_000) + '漢字'.repeat(100_000)
  const line = JSON.stringify({ id: 'big', type: 'response', text: payload })
  const buffer = Buffer.from(line + '\n', 'utf8')

  for (const chunkSize of [7, 1024, 8 * 1024, 64 * 1024, 256 * 1024]) {
    const assembler = new JsonlChunkAssembler()
    const decoder = new StringDecoder('utf8')
    const lines: string[] = []
    for (let i = 0; i < buffer.length; i += chunkSize) {
      lines.push(...assembler.push(decoder.write(buffer.subarray(i, i + chunkSize))))
    }
    lines.push(...assembler.end(decoder.end()))
    assert.equal(lines.length, 1, `one line at ${chunkSize}-byte chunks`)
    assert.equal(lines[0], line, `the line survives ${chunkSize}-byte chunking`)
    assert.equal(JSON.parse(lines[0]).text, payload, 'the payload is intact')
  }
})

test('reassembly is linear in line length, not quadratic', () => {
  // The regression this guards: appending each chunk to one growing string made
  // a 10 MB line cost seconds at Windows pipe sizes. A linear assembler keeps a
  // large line well inside a generous ceiling; the old one blew past it by an
  // order of magnitude. The bound is loose on purpose — it must not flake on a
  // slow or loaded CI machine — while still being far below the quadratic cost.
  const line = 'x'.repeat(8_000_000)
  const chunkSize = 8 * 1024
  const assembler = new JsonlChunkAssembler()
  const startedAt = Date.now()
  for (let i = 0; i < line.length; i += chunkSize) assembler.push(line.slice(i, i + chunkSize))
  const lines = assembler.push('\n')
  const elapsed = Date.now() - startedAt
  assert.equal(lines.length, 1)
  assert.equal(lines[0].length, 8_000_000)
  assert.ok(elapsed < 3_000, `8 MB at 8 KB chunks took ${elapsed} ms; the assembler is quadratic again`)
})
