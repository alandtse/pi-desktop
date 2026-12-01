/**
 * Reassemble JSONL lines from arbitrarily chunked text.
 *
 * The engine speaks JSONL over a pipe, and one response can be a single line
 * carrying the whole conversation. Against a 10.7 MB session that line is
 * ~10.1 MB, and a pipe delivers it in many chunks — Windows pipes are the
 * smallest, often 8–16 KB, against ~256 KB on macOS.
 *
 * Appending every chunk to one growing string makes the receive cost quadratic
 * in the line's size: each append reallocates and copies everything already
 * received. Measured for one 10.1 MB line through a real StringDecoder, 16 KB
 * chunks cost ~1 s and 8 KB chunks ~2 s, against ~60 ms at 256 KB. That work
 * runs in the main process, the only thread that answers IPC, which is what a
 * Windows user sees as the window freezing on a session switch.
 *
 * The rule here is that text is joined only when a newline is actually present,
 * so a long partial line costs one join for the whole line instead of one
 * reallocation per chunk.
 */
export class JsonlChunkAssembler {
  /**
   * Chunks received since the last split. After a split this holds exactly one
   * element: the incomplete line that followed the last newline.
   */
  private parts: string[] = []
  /** Whether any chunk in `parts` contains a newline, so `push` can skip the join. */
  private pendingLineEnd = false

  /**
   * Add a chunk and return every line it completed, without their newlines.
   *
   * A chunk with no newline, when nothing pending has one either, is only
   * buffered: no join, no copy of what came before. The join happens on the
   * chunk that closes the line, so total copying is proportional to the text
   * received rather than to the text times the chunk count.
   */
  push(chunk: string): string[] {
    if (chunk.length === 0) return []
    this.parts.push(chunk)
    if (!this.pendingLineEnd) {
      if (!chunk.includes('\n')) return []
      this.pendingLineEnd = true
    }
    return this.drain(false)
  }

  /**
   * Flush the trailing text as a final line, if any.
   *
   * The stream ended, so whatever is left is a complete last line even without
   * a newline. An empty remainder yields nothing: a stream that ended on a
   * newline has no line left over.
   */
  end(chunk = ''): string[] {
    if (chunk.length > 0) this.parts.push(chunk)
    return this.drain(true)
  }

  /** Drop any partial line. Used when a process is torn down mid-frame. */
  reset(): void {
    this.parts.length = 0
    this.pendingLineEnd = false
  }

  /**
   * Join the buffered chunks once, emit the complete lines, and keep the
   * remainder as the single buffered part.
   */
  private drain(flush: boolean): string[] {
    const joined = this.parts.length === 1 ? this.parts[0] : this.parts.join('')
    this.parts.length = 0
    this.pendingLineEnd = false

    const lastNewline = joined.lastIndexOf('\n')
    if (lastNewline === -1) {
      if (flush && joined.length > 0) return splitLines(joined)
      if (joined.length > 0) this.parts.push(joined)
      return []
    }

    const remainder = joined.slice(lastNewline + 1)
    if (remainder.length > 0) this.parts.push(remainder)
    const lines = splitLines(joined.slice(0, lastNewline))
    if (flush && remainder.length > 0) lines.push(...splitLines(remainder))
    return lines
  }
}

/**
 * Split on newlines, dropping a trailing `\r` (CRLF line endings) and empty
 * segments. An empty segment is a blank line, which carries no JSON.
 */
function splitLines(text: string): string[] {
  const lines: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.length > 0) lines.push(line)
  }
  return lines
}
