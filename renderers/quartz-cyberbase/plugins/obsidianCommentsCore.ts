export type Range = [number, number]
export type ProtectedRangeFinder = (markdown: string) => Range[]

function sanitizeRanges(ranges: Range[], length: number): Range[] {
  const valid: Range[] = []
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length < 2) continue
    const [start, end] = range
    if (!Number.isInteger(start) || !Number.isInteger(end)) continue
    if (start < 0 || end <= start || end > length) continue
    valid.push([start, end])
  }
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Range[] = []
  for (const [start, end] of valid) {
    const prev = merged.at(-1)
    if (prev && start <= prev[1]) {
      if (end > prev[1]) prev[1] = end
    } else {
      merged.push([start, end])
    }
  }
  return merged
}

function isInsideProtected(pos: number, ranges: Range[]): number {
  // Both characters of `%%` must lie strictly within one protected range.
  // Returns the end offset of the covering range, or -1 if unprotected.
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [start, end] = ranges[mid]
    if (pos < start) {
      hi = mid - 1
    } else if (pos >= end) {
      lo = mid + 1
    } else {
      return pos + 2 <= end ? end : -1
    }
  }
  return -1
}

function remainingMayContainCode(working: string, from: number): boolean {
  const tail = working.slice(from)
  return (
    tail.includes("`") ||
    tail.includes("~") ||
    tail.includes("\t") ||
    /(?:^|\n) {4}/.test(tail)
  )
}

/**
 * Locate all Obsidian `%%...%%` (inline, multi-line block, and unclosed-to-EOF)
 * comment spans in `src`, while respecting code spans, code blocks, and
 * frontmatter identified by the real Markdown parser (`findProtectedRanges`).
 *
 * Fail-closed: if `findProtectedRanges` throws or omits a position, unprotected
 * `%%` delimiters are treated as comments and hidden.
 */
export function findObsidianCommentSpans(
  src: string,
  findProtectedRanges: ProtectedRangeFinder,
): Range[] {
  if (!src.includes("%%")) return []

  let working = src
  let origPos = new Int32Array(src.length)
  for (let i = 0; i < src.length; i++) origPos[i] = i
  const removed = new Uint8Array(src.length)

  while (working.includes("%%")) {
    let protectedRanges: Range[]
    try {
      protectedRanges = sanitizeRanges(findProtectedRanges(working), working.length)
    } catch {
      // Fail closed: when code parsing is uncertain, hide every comment candidate.
      protectedRanges = []
    }

    const batchRemovals: Range[] = []
    let cursor = 0
    let needReparse = false

    while (cursor < working.length) {
      const open = working.indexOf("%%", cursor)
      if (open === -1) break

      const protectedEnd = isInsideProtected(open, protectedRanges)
      if (protectedEnd !== -1) {
        cursor = protectedEnd
        continue
      }

      const close = working.indexOf("%%", open + 2)
      const end = close === -1 ? working.length : close + 2
      batchRemovals.push([open, end])

      if (end < working.length && remainingMayContainCode(working, end)) {
        needReparse = true
        break
      }
      cursor = end
    }

    if (batchRemovals.length === 0) break

    // Apply removals to `removed`, `working`, and `origPos`.
    let nextText = ""
    let removedCount = 0
    for (const [start, end] of batchRemovals) {
      removedCount += end - start
      for (let k = start; k < end; k++) {
        removed[origPos[k]] = 1
      }
    }
    const nextPos = new Int32Array(working.length - removedCount)
    let writeIdx = 0
    let readIdx = 0
    for (const [start, end] of batchRemovals) {
      if (start > readIdx) {
        nextText += working.slice(readIdx, start)
        nextPos.set(origPos.subarray(readIdx, start), writeIdx)
        writeIdx += start - readIdx
      }
      readIdx = end
    }
    if (readIdx < working.length) {
      nextText += working.slice(readIdx)
      nextPos.set(origPos.subarray(readIdx), writeIdx)
    }

    working = nextText
    origPos = nextPos

    if (!needReparse) break
  }

  const spans: Range[] = []
  let i = 0
  while (i < removed.length) {
    if (removed[i] === 0) {
      i++
      continue
    }
    const start = i
    while (i < removed.length && removed[i] === 1) i++
    spans.push([start, i])
  }
  return spans
}

export function applyCommentSpans(src: string, spans: Range[]): string {
  if (spans.length === 0) return src
  let out = ""
  let cursor = 0
  for (const [start, end] of spans) {
    if (start > cursor) out += src.slice(cursor, start)
    cursor = end
  }
  if (cursor < src.length) out += src.slice(cursor)
  return out
}

export function stripObsidianComments(
  src: string,
  findProtectedRanges: ProtectedRangeFinder,
): string {
  const spans = findObsidianCommentSpans(src, findProtectedRanges)
  return applyCommentSpans(src, spans)
}
