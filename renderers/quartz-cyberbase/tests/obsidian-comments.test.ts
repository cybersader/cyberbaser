import assert from "node:assert/strict"
import {
  applyCommentSpans,
  findObsidianCommentSpans,
  stripObsidianComments,
} from "../plugins/obsidianCommentsCore"

const noCode = () => [] as [number, number][]

// Basic inline, multi-line block, and unclosed EOF comments.
assert.equal(stripObsidianComments("Hello %% secret %% world", noCode), "Hello  world")
assert.equal(stripObsidianComments("Before\n%%\nline1\nline2\n%%\nAfter", noCode), "Before\n\nAfter")
assert.equal(stripObsidianComments("Visible\n%% unclosed secret\nmore secret", noCode), "Visible\n")

// Protected ranges keep %% inside code intact and do not pair with later comments.
const sample = "Run `for %%i` then %% hidden %% end"
const codeRange: [number, number] = [sample.indexOf("`"), sample.lastIndexOf("`") + 1]
assert.equal(
  stripObsidianComments(sample, () => [codeRange]),
  "Run `for %%i` then  end",
)

// Fail-closed: if parser throws or returns malformed/partial ranges, comments are still hidden.
assert.equal(
  stripObsidianComments("Show %% secret %% tail", () => {
    throw new Error("parser error")
  }),
  "Show  tail",
)
assert.equal(
  stripObsidianComments("Show %% secret", () => [[-1, 999], [NaN, 10]] as any),
  "Show ",
)

// Spans map accurately back to original offsets across multiple removals.
const multi = "A %% one %% B %% two %% C %% three"
const spans = findObsidianCommentSpans(multi, noCode)
assert.deepEqual(spans, [
  [2, 11],
  [14, 23],
  [26, multi.length],
])
assert.equal(applyCommentSpans(multi, spans), "A  B  C ")

console.log("obsidian-comments core checks passed")
