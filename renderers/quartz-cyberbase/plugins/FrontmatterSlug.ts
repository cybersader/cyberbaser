import matter from "gray-matter"
import yaml from "js-yaml"
import toml from "toml"
import { QuartzTransformerPlugin } from "../plugins/types"
import { FilePath, FullSlug, slugifyFilePath } from "../util/path"
import { frontmatterSlugPath } from "./frontmatterSlugCore"
import { loadProjectionMetadata, resolvePrivateAssetRef } from "./privatePathsCore"

function hasExplicitTitle(raw: unknown): boolean {
  if (typeof raw !== "string" && !(raw instanceof Uint8Array)) return false
  try {
    const { data } = matter(Buffer.from(raw), {
      delimiters: "---",
      language: "yaml",
      engines: {
        yaml: (s) => yaml.load(s, { schema: yaml.JSON_SCHEMA }) as object,
        toml: (s) => toml.parse(s) as object,
      },
    })
    return data?.title != null && data.title.toString() !== ""
  } catch {
    return false
  }
}

/**
 * Serve a page at its frontmatter `slug:` (`slug: index` makes a note the home
 * page). Quartz derives every URL from the file path and ignores `slug`; this
 * changes only the page's URL.
 *
 * For notes inside an allowlisted folder, the old URL stays reachable as an
 * alias redirect so existing links keep working. For notes published from
 * outside the allowlist (recorded authoritatively by packages/projection in
 * `.cyberbaser/projection.json`), no redirect or private-path fallback is
 * emitted so the private folder and filename never appear on the public site.
 *
 * Must run right after FrontMatter and before anything that uses the slug
 * (links, embeds). Copied into `<quartz>/quartz/cyberbase/` by setup.sh.
 */
export const FrontmatterSlug: QuartzTransformerPlugin = () => ({
  name: "FrontmatterSlug",
  markdownPlugins(ctx) {
    return [
      () => (_tree: unknown, file: any) => {
        const meta = loadProjectionMetadata(ctx.argv.directory)
        const relativePath: string | undefined = file.data.relativePath
        const normalizedRel = relativePath?.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "")
        const privateSlug =
          normalizedRel && Object.prototype.hasOwnProperty.call(meta.privatePathPages, normalizedRel)
            ? meta.privatePathPages[normalizedRel]
            : undefined
        const isPrivateOrigin = privateSlug !== undefined

        const target = frontmatterSlugPath(privateSlug ?? file.data.frontmatter?.slug)
        if (!target) return
        const slug = slugifyFilePath(`${target}.md` as FilePath) as FullSlug
        const current = file.data.slug as FullSlug

        if (isPrivateOrigin) {
          file.data.privateOrigin = true
          // Avoid leaking the private filename when frontmatter has no explicit title.
          if (
            file.data.frontmatter &&
            file.stem &&
            file.data.frontmatter.title === file.stem &&
            !hasExplicitTitle(file.value)
          ) {
            const fallback = slug.includes("/") ? slug.slice(slug.lastIndexOf("/") + 1) : slug
            file.data.frontmatter.title = fallback || "index"
          }
          // Avoid leaking private folder names through cover/socialImage frontmatter.
          if (typeof file.data.frontmatter?.socialImage === "string") {
            const mapped = resolvePrivateAssetRef(
              file.data.frontmatter.socialImage,
              normalizedRel,
              meta,
              (fp) => slugifyFilePath(fp as FilePath),
            )
            if (mapped) {
              file.data.frontmatter.socialImage = mapped.mappedPath
            }
          }
          if (slug !== current) {
            file.data.slug = slug
            if (Array.isArray(file.data.aliases)) {
              file.data.aliases = file.data.aliases.filter((a: FullSlug) => a !== current)
            }
            const oldIndex = ctx.allSlugs.indexOf(current)
            if (oldIndex >= 0) ctx.allSlugs.splice(oldIndex, 1)
            if (!ctx.allSlugs.includes(slug)) ctx.allSlugs.push(slug)
          }
          return
        }

        if (slug === current) return
        file.data.slug = slug
        const aliases: FullSlug[] = file.data.aliases ?? []
        if (!aliases.includes(current)) aliases.push(current)
        file.data.aliases = aliases
        if (!ctx.allSlugs.includes(slug)) ctx.allSlugs.push(slug)
      },
    ]
  },
})
