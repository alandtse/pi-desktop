// Models sometimes write their own tool-call control syntax into the text
// channel instead of into a structured tool-call block. DeepSeek's V3/R1 family
// is the one observed doing it here: its chat template wraps a call as
//
//   <|DSML|invoke name="write">
//   <|DSML|parameter name="content" string="true">…the body…
//   </|DSML|invoke>
//   </|DSML|calls>
//
// and the tokenizer emits that literal text, which reaches the transcript
// verbatim. The pipe is U+FF5C FULLWIDTH VERTICAL LINE, not an ASCII bar, which
// is exactly why it looks like "< | DSML" in a proportional font and why a
// plain ASCII search for "|DSML|" finds nothing.
//
// Two distinct failures come out of this, and they need different treatment:
//
//   1. The OPENING tag is still attached to real prose —
//        <|DSML|parameter name="content" string="true">Creating one naming function…
//      The body after `>` IS the model's actual message, so the tag is stripped
//      and the text is kept.
//   2. The CLOSING tags arrive as their own message — typically exactly
//        </|DSML|invoke></|DSML|calls>
//      Nothing is left once they are removed, so the message disappears rather
//      than showing an empty bubble.
//
// This is deliberately narrow. It removes only the leaked wrapper tokens; it
// never reconstructs a tool call, because by the time a call leaks this far the
// structured block is gone and guessing its arguments would be worse than
// showing nothing. Text that merely DISCUSSES the syntax (a bug report, a doc
// quoting the token) is left alone unless it carries a full wrapper tag.

/**
 * The leaked wrapper token, matched in every position it appears. Written as an
 * escape rather than the literal character: the separator is U+FF5C, an
 * indistinguishable-looking glyph, and pasting it inline has produced the wrong
 * character more than once.
 */
const FULLWIDTH_BAR = '\uFF5C'

/**
 * The tag body: `<`, an optional `/`, the DSML marker, then anything up to `>`.
 *
 * ONE source for both patterns below, because they must stay in lockstep. They
 * previously diverged: the stripping pattern matched `<|DSML| invoke>` (note the
 * SPACE after the marker) while every check written against the narrow form
 * missed it, so a tag that was clearly on screen kept being reported as "not
 * matched" depending on which pattern the reader happened to consult.
 */
const LEAKED_TAG_SOURCE = '<\\/?' + FULLWIDTH_BAR + 'DSML' + FULLWIDTH_BAR + '[^<>]*>'

/** `<`, an optional `/`, then the DSML marker, then `>` — the tag itself. */
const LEAKED_TAG = new RegExp(LEAKED_TAG_SOURCE, 'g')

/**
 * True when the text carries a leaked DSML wrapper tag. Used by callers that
 * only need to know whether to sanitize, so they do not pay for a rewrite.
 */
export function hasLeakedToolSyntax(text: string): boolean {
  if (!text.includes('DSML')) return false
  LEAKED_TAG.lastIndex = 0
  return LEAKED_TAG.test(text)
}

/**
 * Remove leaked tool-call wrapper tags from a model's text.
 *
 * Returns the cleaned text, which may be empty — an empty result means the whole
 * message was wrapper scaffolding and the caller should drop it rather than
 * render a blank bubble.
 */
export function stripLeakedToolSyntax(text: string): string {
  if (!text.includes('DSML')) return text

  LEAKED_TAG.lastIndex = 0
  if (!LEAKED_TAG.test(text)) return text
  LEAKED_TAG.lastIndex = 0

  // Only the wrapper tag itself is removed. An earlier version also deleted any
  // line that began with a bare tag name (`parameter`, `invoke`, `calls`), to
  // tidy the attributes a split tag leaves behind — but the two leak shapes that
  // actually occur both keep their angle brackets, and that rule deleted real
  // message text when a body shared the line. Removing only what was observed.
  const withoutTags = text.replace(LEAKED_TAG, '')

  // Collapse the blank lines the removals leave behind, then trim. A paragraph
  // break survives: only runs of three or more newlines fold down to two.
  const collapsed = withoutTags.replace(/\n{3,}/g, '\n\n').trim()
  return collapsed
}

/**
 * The same removal, but every tag becomes a RUN OF SPACES instead of vanishing.
 *
 * This exists only for the live stream, and the reason is `placeStreamedDelta`:
 * a mid-stream delta carries an OFFSET into the message as the MODEL wrote it,
 * and a delta is skipped when `offset > current.length`. Shortening `current`
 * therefore desynchronises every later delta from the model's offsets and can
 * silently drop the rest of the answer.
 *
 * Replacing with whitespace keeps `length` identical, so offsets stay valid
 * forever. The result is for DISPLAY ONLY — persist the trimmed form below, and
 * let markdown rendering collapse the runs. Both shapes observed in real
 * transcripts come through this path: the bare `</\uFF5C DSML\uFF5C invoke>` and the
 * attached `<\uFF5C DSML\uFF5C parameter ...>prose`, where the prose is kept.
 */
export function blankLeakedToolSyntax(text: string): string {
  if (!text.includes('DSML')) return text
  // A fresh non-global regex per call: the shared `LEAKED_TAG` carries `lastIndex`
  // state, and a sanitizer that ran in the middle of a stream must not leave a
  // mark on a regex another caller reads.
  return text.replace(new RegExp(LEAKED_TAG_SOURCE, 'g'), (tag) => ' '.repeat(tag.length))
}
