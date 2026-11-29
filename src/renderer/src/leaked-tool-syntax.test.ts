import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hasLeakedToolSyntax, stripLeakedToolSyntax } from './leaked-tool-syntax'

// Built from code points on purpose. The separator inside the token is U+FF5C
// FULLWIDTH VERTICAL LINE, and typing "|" here instead would make every
// assertion below pass for the wrong reason.
const BAR = '\uFF5C'
const open = (name: string) => '<' + BAR + 'DSML' + BAR + ' ' + name + '>'
const close = (name: string) => '</' + BAR + 'DSML' + BAR + ' ' + name + '>'

test('prose without the token is returned untouched', () => {
  const text = 'Reading the config, then patching src/x.ts.\n\nDone.'
  assert.equal(stripLeakedToolSyntax(text), text)
  assert.equal(hasLeakedToolSyntax(text), false)
})

test('an opening wrapper tag glued to the body is removed and the body kept', () => {
  const text = '\n' + open('parameter name="content" string="true"') + 'Creating one naming function both surfaces use.'
  assert.equal(stripLeakedToolSyntax(text), 'Creating one naming function both surfaces use.')
  assert.equal(hasLeakedToolSyntax(text), true)
})

test('closing tags alone clean to nothing, so the message can be dropped', () => {
  const text = '\n' + close('invoke') + '\n' + close('calls')
  assert.equal(stripLeakedToolSyntax(text), '')
  assert.equal(hasLeakedToolSyntax(text), true)
})

test('the body that shared a line with the opening tag survives intact', () => {
  const text = open('invoke name="write"') + 'the body is here'
  assert.equal(stripLeakedToolSyntax(text), 'the body is here')
})

test('blank lines left by removal collapse, and a paragraph break survives', () => {
  const text = 'first\n\n\n\nsecond'
  // No token at all — must not be touched, even though it has a long blank run.
  assert.equal(stripLeakedToolSyntax(text), text)

  const withTag = 'first' + open('parameter name="content" string="true"') + '\n\n\nsecond'
  assert.equal(stripLeakedToolSyntax(withTag), 'first\n\nsecond')
})

test('prose that merely discusses the token is left alone', () => {
  // A bug report naming the syntax is not a leak: it has no complete wrapper tag
  // with the angle brackets around it.
  const text = 'The responses are showing a lot of `' + BAR + 'DSML' + BAR + '` markers.'
  assert.equal(stripLeakedToolSyntax(text), text)
  assert.equal(hasLeakedToolSyntax(text), false)
})

test('hasLeakedToolSyntax is not left in a stateful mood by a previous call', () => {
  // LEAKED_TAG is a /g regex, which carries lastIndex between calls. Ask twice
  // with the same input and confirm the answer does not flip.
  const text = open('invoke name="read"')
  assert.equal(hasLeakedToolSyntax(text), true)
  assert.equal(hasLeakedToolSyntax(text), true)
  assert.equal(hasLeakedToolSyntax('clean text'), false)
})
