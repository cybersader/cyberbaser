import fs from "node:fs"
import path from "node:path"

export const PROJECTION_METADATA_RELPATH = ".cyberbaser/projection.json"

export interface ProjectionMetadata {
  privatePathPages: Record<string, string>
  privatePathAssets: Record<string, string>
  hasPrivatePaths: boolean
}

const EMPTY_METADATA: ProjectionMetadata = Object.freeze({
  privatePathPages: Object.freeze({}),
  privatePathAssets: Object.freeze({}),
  hasPrivatePaths: false,
})

interface CacheEntry {
  mtimeMs: number
  size: number
  meta: ProjectionMetadata
}

const metadataCache = new Map<string, CacheEntry | null>()

const normalizePosix = (p: string) =>
  String(p).replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "")

const dirOf = (p: string) => {
  const n = normalizePosix(p)
  const idx = n.lastIndexOf("/")
  return idx < 0 ? "" : n.slice(0, idx)
}

const baseOf = (p: string) => {
  const n = normalizePosix(p)
  const idx = n.lastIndexOf("/")
  return idx < 0 ? n : n.slice(idx + 1)
}

function joinPosix(base: string, rel: string): string {
  const parts: string[] = []
  for (const seg of `${base ? `${base}/` : ""}${rel}`.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") parts.pop()
    else parts.push(seg)
  }
  return parts.join("/")
}

function validateStringMap(value: unknown, field: string): Record<string, string> {
  if (value === undefined) return {}
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid ${PROJECTION_METADATA_RELPATH}: ${field} must be an object`)
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof k !== "string" || typeof v !== "string" || k === "" || v === "") {
      throw new Error(`Invalid ${PROJECTION_METADATA_RELPATH}: ${field} entries must be non-empty strings`)
    }
    out[normalizePosix(k)] = normalizePosix(v)
  }
  return out
}

export function parseProjectionMetadata(raw: string): ProjectionMetadata {
  const parsed = JSON.parse(raw)
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.schema !== "cyberbaser.projection-metadata" ||
    parsed.version !== 1
  ) {
    throw new Error(`Invalid ${PROJECTION_METADATA_RELPATH}: unexpected schema or version`)
  }
  const privatePathPages = validateStringMap(parsed.privatePathPages, "privatePathPages")
  const privatePathAssets = validateStringMap(parsed.privatePathAssets, "privatePathAssets")
  return {
    privatePathPages,
    privatePathAssets,
    hasPrivatePaths:
      Object.keys(privatePathPages).length > 0 || Object.keys(privatePathAssets).length > 0,
  }
}

export function loadProjectionMetadata(contentDir: string): ProjectionMetadata {
  if (!contentDir) return EMPTY_METADATA
  const metaPath = path.join(contentDir, PROJECTION_METADATA_RELPATH)
  let stat: fs.Stats
  try {
    stat = fs.statSync(metaPath)
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      metadataCache.delete(metaPath)
      return EMPTY_METADATA
    }
    throw error
  }
  const cached = metadataCache.get(metaPath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.meta
  }
  const raw = fs.readFileSync(metaPath, "utf8")
  const meta = parseProjectionMetadata(raw)
  metadataCache.set(metaPath, { mtimeMs: stat.mtimeMs, size: stat.size, meta })
  return meta
}

export function publicSlugsForFiles<F extends string, S extends string>(
  contentDir: string,
  allFiles: F[],
  slugify: (fp: F) => S,
): S[] {
  const meta = loadProjectionMetadata(contentDir)
  if (!meta.hasPrivatePaths) {
    return allFiles.map((fp) => slugify(fp))
  }
  return allFiles.map((fp) => {
    const key = normalizePosix(fp)
    if (Object.prototype.hasOwnProperty.call(meta.privatePathPages, key)) {
      return slugify(`${meta.privatePathPages[key]}.md` as F)
    }
    if (Object.prototype.hasOwnProperty.call(meta.privatePathAssets, key)) {
      return slugify(meta.privatePathAssets[key] as F)
    }
    return slugify(fp)
  })
}

export function publicAssetPath<F extends string>(contentDir: string, fp: F): F {
  const meta = loadProjectionMetadata(contentDir)
  if (!meta.hasPrivatePaths) return fp
  const key = normalizePosix(fp)
  if (Object.prototype.hasOwnProperty.call(meta.privatePathAssets, key)) {
    return meta.privatePathAssets[key] as F
  }
  return fp
}

const EXTERNAL_RE = /^(?:[a-z][a-z0-9+.\-]*:|\/\/)/i

function splitRefSuffix(rawRef: string): { pathPart: string; suffix: string } | null {
  const trimmed = rawRef.trim()
  if (trimmed === "" || trimmed.startsWith("#") || EXTERNAL_RE.test(trimmed)) return null
  const qIdx = trimmed.indexOf("?")
  const hIdx = trimmed.indexOf("#")
  let cut = trimmed.length
  if (qIdx >= 0 && qIdx < cut) cut = qIdx
  if (hIdx >= 0 && hIdx < cut) cut = hIdx
  const pathPart = trimmed.slice(0, cut)
  if (pathPart === "") return null
  return { pathPart, suffix: trimmed.slice(cut) }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function resolvePrivateAssetRef(
  rawRef: string,
  fromRelativePath: string | undefined,
  meta: ProjectionMetadata,
  slugify: (fp: string) => string,
): { mappedPath: string; suffix: string } | undefined {
  if (!meta.hasPrivatePaths) return undefined
  const entries = Object.entries(meta.privatePathAssets)
  if (entries.length === 0) return undefined
  const parts = splitRefSuffix(rawRef)
  if (!parts) return undefined

  const decoded = safeDecode(parts.pathPart)
  const rootRelative = decoded.startsWith("/")
  const norm = normalizePosix(decoded)
  const fromDir = fromRelativePath ? dirOf(fromRelativePath) : ""
  const candidates = rootRelative ? [norm] : [joinPosix(fromDir, norm), norm]

  for (const candidate of candidates) {
    if (Object.prototype.hasOwnProperty.call(meta.privatePathAssets, candidate)) {
      return { mappedPath: meta.privatePathAssets[candidate], suffix: parts.suffix }
    }
    const candSlug = slugify(candidate)
    for (const [sourcePath, mappedPath] of entries) {
      if (slugify(sourcePath) === candSlug) {
        return { mappedPath, suffix: parts.suffix }
      }
    }
  }

  // Basename or suffix match (Obsidian wikilink shortest-path style).
  const targetBase = baseOf(norm)
  const targetBaseSlug = slugify(targetBase)
  const hasSlash = norm.includes("/")
  const normSlug = slugify(norm)
  const hits = entries.filter(([sourcePath]) => {
    const srcBase = baseOf(sourcePath)
    if (srcBase !== targetBase && slugify(srcBase) !== targetBaseSlug) return false
    if (!hasSlash) return true
    return (
      sourcePath === norm ||
      sourcePath.endsWith(`/${norm}`) ||
      slugify(sourcePath) === normSlug ||
      slugify(sourcePath).endsWith(`/${normSlug}`)
    )
  })
  if (hits.length === 0) return undefined
  hits.sort(([a], [b]) => {
    const aSameDir = fromDir !== "" && dirOf(a) === fromDir ? 0 : 1
    const bSameDir = fromDir !== "" && dirOf(b) === fromDir ? 0 : 1
    if (aSameDir !== bSameDir) return aSameDir - bSameDir
    return a.split("/").length - b.split("/").length || a.localeCompare(b)
  })
  return { mappedPath: hits[0][1], suffix: parts.suffix }
}

export function resolvePrivatePageRef(
  rawRef: string,
  fromRelativePath: string | undefined,
  meta: ProjectionMetadata,
  slugify: (fp: string) => string,
): { publicSlug: string; sourcePath: string; suffix: string } | undefined {
  if (!meta.hasPrivatePaths) return undefined
  const entries = Object.entries(meta.privatePathPages)
  if (entries.length === 0) return undefined
  const parts = splitRefSuffix(rawRef)
  if (!parts) return undefined

  const decoded = safeDecode(parts.pathPart)
  const rootRelative = decoded.startsWith("/")
  const norm = normalizePosix(decoded).replace(/\.(md|html)$/i, "")
  if (norm === "") return undefined
  const fromDir = fromRelativePath ? dirOf(fromRelativePath) : ""
  const candidates = rootRelative ? [norm] : [joinPosix(fromDir, norm), norm]

  for (const candidate of candidates) {
    const withMd = `${candidate}.md`
    if (Object.prototype.hasOwnProperty.call(meta.privatePathPages, withMd)) {
      return {
        publicSlug: meta.privatePathPages[withMd],
        sourcePath: withMd,
        suffix: parts.suffix,
      }
    }
    const candSlug = slugify(withMd)
    for (const [sourcePath, publicSlug] of entries) {
      if (slugify(sourcePath) === candSlug) {
        return { publicSlug, sourcePath, suffix: parts.suffix }
      }
    }
  }

  const targetBase = baseOf(norm)
  const targetBaseSlug = slugify(`${targetBase}.md`)
  const hasSlash = norm.includes("/")
  const normSlug = slugify(`${norm}.md`)
  const hits = entries.filter(([sourcePath]) => {
    const stem = baseOf(sourcePath).replace(/\.md$/i, "")
    if (stem !== targetBase && slugify(`${stem}.md`) !== targetBaseSlug) return false
    if (!hasSlash) return true
    const noExt = sourcePath.replace(/\.md$/i, "")
    return (
      noExt === norm ||
      noExt.endsWith(`/${norm}`) ||
      slugify(sourcePath) === normSlug ||
      slugify(sourcePath).endsWith(`/${normSlug}`)
    )
  })
  if (hits.length === 0) return undefined
  hits.sort(([a], [b]) => {
    const aSameDir = fromDir !== "" && dirOf(a) === fromDir ? 0 : 1
    const bSameDir = fromDir !== "" && dirOf(b) === fromDir ? 0 : 1
    if (aSameDir !== bSameDir) return aSameDir - bSameDir
    return a.split("/").length - b.split("/").length || a.localeCompare(b)
  })
  return { publicSlug: hits[0][1], sourcePath: hits[0][0], suffix: parts.suffix }
}
