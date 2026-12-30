import { QuartzTransformerPlugin } from "../plugins/types"
import { FilePath, slugifyFilePath } from "../util/path"
import { visit } from "unist-util-visit"
import {
  loadProjectionMetadata,
  resolvePrivateAssetRef,
  resolvePrivatePageRef,
} from "./privatePathsCore"

const slugify = (fp: string) => slugifyFilePath(fp as FilePath)

function matchesPrivateLabel(text: string, sourcePath: string): boolean {
  const normalized = text.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\.md$/i, "")
  const sourceNoExt = sourcePath.replace(/\.md$/i, "")
  const stem = sourceNoExt.includes("/") ? sourceNoExt.slice(sourceNoExt.lastIndexOf("/") + 1) : sourceNoExt
  return (
    normalized === sourceNoExt ||
    normalized === stem ||
    slugify(`${normalized}.md`) === slugify(sourcePath) ||
    slugify(`${normalized}.md`) === slugify(`${stem}.md`)
  )
}

/**
 * Rewrites references to private-origin notes and assets (outside publish.yml
 * allowlists, identified authoritatively by .cyberbaser/projection.json) so
 * rendered HTML never exposes private folder or file names in links, embeds,
 * images, media elements, or transclusion attributes.
 *
 * Must run after ObsidianFlavoredMarkdown (so wikilinks/embeds and raw HTML
 * are parsed) and before RelativeFolderLinks and CrawlLinks.
 */
export const PrivatePaths: QuartzTransformerPlugin = () => ({
  name: "PrivatePaths",
  markdownPlugins(ctx) {
    return [
      () => (tree: any, file: any) => {
        const meta = loadProjectionMetadata(ctx.argv.directory)
        if (!meta.hasPrivatePaths) return
        const fromPath: string | undefined = file.data.relativePath

        visit(tree, ["image", "link"], (node: any) => {
          if (typeof node.url !== "string" || node.url === "") return

          const asset = resolvePrivateAssetRef(node.url, fromPath, meta, slugify)
          if (asset) {
            node.url = `/${asset.mappedPath}${asset.suffix}`
            return
          }

          if (node.type === "link") {
            const page = resolvePrivatePageRef(node.url, fromPath, meta, slugify)
            if (page) {
              node.url = `/${page.publicSlug}${page.suffix}`
              if (
                Array.isArray(node.children) &&
                node.children.length === 1 &&
                node.children[0]?.type === "text" &&
                matchesPrivateLabel(node.children[0].value, page.sourcePath)
              ) {
                const publicLabel = page.publicSlug.includes("/")
                  ? page.publicSlug.slice(page.publicSlug.lastIndexOf("/") + 1)
                  : page.publicSlug
                node.children[0].value = publicLabel
              }
            }
          }
        })
      },
    ]
  },
  htmlPlugins(ctx) {
    return [
      () => (tree: any, file: any) => {
        const meta = loadProjectionMetadata(ctx.argv.directory)
        if (!meta.hasPrivatePaths) return
        const fromPath: string | undefined = file.data.relativePath

        visit(tree, "element", (node: any) => {
          const props = node.properties
          if (!props) return

          if (
            ["img", "video", "audio", "iframe", "source"].includes(node.tagName) &&
            typeof props.src === "string"
          ) {
            const asset = resolvePrivateAssetRef(props.src, fromPath, meta, slugify)
            if (asset) {
              props.src = `/${asset.mappedPath}${asset.suffix}`
            }
          }

          if (node.tagName === "a" && typeof props.href === "string") {
            const asset = resolvePrivateAssetRef(props.href, fromPath, meta, slugify)
            if (asset) {
              props.href = `/${asset.mappedPath}${asset.suffix}`
            } else {
              const page = resolvePrivatePageRef(props.href, fromPath, meta, slugify)
              if (page) {
                props.href = `/${page.publicSlug}${page.suffix}`
                if (
                  Array.isArray(node.children) &&
                  node.children.length === 1 &&
                  node.children[0]?.type === "text" &&
                  matchesPrivateLabel(node.children[0].value, page.sourcePath)
                ) {
                  const publicLabel = page.publicSlug.includes("/")
                    ? page.publicSlug.slice(page.publicSlug.lastIndexOf("/") + 1)
                    : page.publicSlug
                  node.children[0].value = publicLabel
                }
              }
            }
          }

          if (node.tagName === "blockquote" && typeof props.dataUrl === "string") {
            const page = resolvePrivatePageRef(props.dataUrl, fromPath, meta, slugify)
            if (page) {
              props.dataUrl = slugify(`${page.publicSlug}.md`)
              const first = node.children?.[0]
              if (first?.type === "element" && first.tagName === "a" && typeof first.properties?.href === "string") {
                const block = typeof props.dataBlock === "string" ? props.dataBlock : ""
                first.properties.href = `/${page.publicSlug}${block}`
                if (first.children?.[0]?.type === "text") {
                  first.children[0].value = `Transclude of ${props.dataUrl}${block}`
                }
              }
            }
          }
        })
      },
    ]
  },
})
