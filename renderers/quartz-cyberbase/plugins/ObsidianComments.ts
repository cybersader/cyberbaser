import { unified } from "unified"
import remarkParse from "remark-parse"
import remarkFrontmatter from "remark-frontmatter"
import remarkGfm from "remark-gfm"
import { visit } from "unist-util-visit"
import { QuartzTransformerPlugin } from "../plugins/types"
import {
  type Range,
  findObsidianCommentSpans,
  stripObsidianComments,
} from "./obsidianCommentsCore"

// Uses the exact Markdown parser stack Quartz uses (remark-parse +
// remark-frontmatter + remark-gfm) so code spans, fenced/indented code blocks,
// and frontmatter boundaries cannot diverge from rendering.
const mdParser = unified()
  .use(remarkParse)
  .use(remarkFrontmatter, ["yaml", "toml"])
  .use(remarkGfm)

export function findQuartzProtectedRanges(markdown: string): Range[] {
  const tree = mdParser.parse(markdown)
  const ranges: Range[] = []
  visit(tree, (node: any) => {
    if (
      node.type === "code" ||
      node.type === "inlineCode" ||
      node.type === "yaml" ||
      node.type === "toml"
    ) {
      const start = node.position?.start?.offset
      const end = node.position?.end?.offset
      if (Number.isInteger(start) && Number.isInteger(end) && end > start) {
        ranges.push([start, end])
      }
    }
  })
  return ranges
}

export function findQuartzObsidianCommentSpans(src: string): Range[] {
  return findObsidianCommentSpans(src, findQuartzProtectedRanges)
}

export function stripQuartzObsidianComments(src: string): string {
  return stripObsidianComments(src, findQuartzProtectedRanges)
}

/**
 * Strip Obsidian `%%...%%` comments (inline, block, and unclosed to EOF)
 * without pairing against `%%` inside Markdown inline or fenced/indented code.
 * Runs before ObsidianFlavoredMarkdown (which runs with `comments: false`) so
 * HTML, descriptions, search index, RSS, link previews, and transcluded blocks
 * all see the stripped Markdown.
 */
export const ObsidianComments: QuartzTransformerPlugin = () => ({
  name: "ObsidianComments",
  textTransform(_ctx, src) {
    return stripQuartzObsidianComments(src)
  },
})
