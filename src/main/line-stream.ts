/**
 * Line handling for a chunked text stream arriving over a pipe.
 *
 * Every engine and CLI this app drives speaks newline-delimited data, so the
 * same split has to happen in five places: the Pi/OMP stdout reader, the council
 * consultant readers, the package-update CLI reader and the commit-message run.
 * Each of those used to carry its own `buffer += chunk` / `indexOf('\n')` loop,
 * which is both duplicated behaviour and, for a large response, quadratic work:
 * appending each chunk to one growing string copies everything already received.
 *
 * Against a 10.1 MB `get_messages` response (one JSONL line) through a real
 * StringDecoder, 16 KB chunks cost ~1 s and 8 KB chunks ~2 s of main-process
 * time against ~60 ms at 256 KB — Windows pipes deliver the smallest chunks, and
 * the main process is the only thread that answers IPC, so that was a frozen
 * window on a session switch. `LineStream` joins only on the chunk that actually
 * closes a line.
 *
 * Policy lives at the call site, not here: this only decides where lines end.
 * Blank segments carry nothing in any of these streams, so they are dropped
 * rather than handed to five parsers that would each have to ignore them.
 */
export class LineStream {
  /**
   * Chunks received since the last split. After a split this holds at most one
   * element: the incomplete line that followed the last newline.
   */
  private parts: string[] = []
  /** Whether any buffered chunk contains a newline, so `push` can skip the join. */
  private hasLineEnd = false

  /**
   * Add a chunk and return every line it completed, without their newlines.
   *
   * A chunk with no newline, when nothing buffered has one either, is only kept:
   * no join, no copy of what came before. The join happens on the chunk that
   * closes the line, so total copying is proportional to the text received
   * rather than to the text times the number of chunks.
   */
  push(chunk: string): string[] {
    if (chunk.length === 0) return []
    this.parts.push(chunk)
    if (!this.hasLineEnd) {
      if (!chunk.includes('\n')) return []
      this.hasLineEnd = true
    }
    return this.drain(false)
  }

  /**
   * The incomplete line held back so far. Exposed for callers that need to
   * report a trailing partial line when the stream ends.
   */
  get pending(): string {
    return this.parts.length === 1 ? this.parts[0] : this.parts.join('')
  }

  /**
   * Flush the trailing text as a final line, if any.
   *
   * The stream ended, so whatever is left is a complete last line even without a
   * newline — a CLI that does not end with one must not lose its last message.
   */
  flush(chunk = ''): string[] {
    if (chunk.length > 0) this.parts.push(chunk)
    return this.drain(true)
  }

  /** Drop any partial line. Used when a process is torn down mid-frame. */
  reset(): void {
    this.parts.length = 0
    this.hasLineEnd = false
  }

  /**
   * Join the buffered chunks once, emit the complete lines, and keep the
   * remainder as the single buffered part.
   */
  private drain(flushRemainder: boolean): string[] {
    const joined = this.parts.length === 1 ? this.parts[0] : this.parts.join('')
    this.parts.length = 0
    this.hasLineEnd = false

    const lastNewline = joined.lastIndexOf('\n')
    if (lastNewline === -1) {
      if (flushRemainder && joined.length > 0) return splitLines(joined)
      if (joined.length > 0) this.parts.push(joined)
      return []
    }

    const remainder = joined.slice(lastNewline + 1)
    if (remainder.length > 0) this.parts.push(remainder)
    const lines = splitLines(joined.slice(0, lastNewline))
    if (flushRemainder && remainder.length > 0) lines.push(...splitLines(remainder))
    return lines
  }
}

/**
 * Split on newlines, dropping a trailing `\r` (CRLF line endings) and empty
 * segments. An empty segment is a blank line, which carries no data here.
 */
function splitLines(text: string): string[] {
  const lines: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.length > 0) lines.push(line)
  }
  return lines
}

/**
 * Accumulate text with a ceiling, keeping the most recent part.
 *
 * The engine's stderr is captured only to explain a failure, and nothing bounds
 * how long a healthy process may log there — a bare `+=` grows for the lifetime
 * of the process. The tail is what matters: a process says why it died last.
 */
export class BoundedTextBuffer {
  private text = ''

  constructor(private readonly maxChars: number) {}

  append(chunk: string): void {
    if (chunk.length === 0) return
    this.text += chunk
    if (this.text.length > this.maxChars) {
      this.text = this.text.slice(this.text.length - this.maxChars)
    }
  }

  /** Replace the contents, e.g. with a synthesized reason. Also bounded. */
  set(text: string): void {
    this.text = text.length > this.maxChars ? text.slice(text.length - this.maxChars) : text
  }

  toString(): string {
    return this.text
  }

  get length(): number {
    return this.text.length
  }

  clear(): void {
    this.text = ''
  }
}
