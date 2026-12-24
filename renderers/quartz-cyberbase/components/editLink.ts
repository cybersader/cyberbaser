import type { EditEntryPlacement } from "./editEntryConfig"
export type EditLinkMode = "public" | "owner"

/** The site's public editor (design/public-site-editing.mdx). Off unless set. */
export interface PublicEditOptions {
  /** Exact public HTTPS origin of the editor, e.g. `https://edit.example.com`. */
  editorOrigin: string
  /** Public site slug. */
  site: string
  /** Path prefix the public site is served under, e.g. `/docs`. */
  basePath?: string
}

export interface PublicEditThisPageOptions {
  mode: "public"
  /** Link to the public editor instead of the forge editor. */
  publicEdit?: PublicEditOptions
  /** Repo base URL, no trailing slash, e.g. `https://github.com/cybersader/cyberbase`. */
  repoUrl: string
  /** Branch the GitHub web editor should open against. */
  branch?: string
  /** Link text. */
  text?: string
}

export interface OwnerEditThisPageOptions {
  mode: "owner"
  /** Exact privileged private-network origin, e.g. `http://127.0.0.1:4317`. */
  ownerOrigin: string
  /** The shared rendered editor is included in this build. Off by default. */
  inPlace?: boolean
  editEntry?: EditEntryPlacement
  /** Link text. */
  text?: string
}

export type EditThisPageOptions = PublicEditThisPageOptions | OwnerEditThisPageOptions

export interface EditLink {
  href: string
  external: boolean
  /** Set only for a link to the public editor. */
  publicEdit?: true
}

/**
 * Percent-encode a repo-relative path one segment at a time so `/` survives.
 * This preserves the existing public GitHub edit URL contract.
 */
export function encodeRepoPath(relativePath: string): string {
  return relativePath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(encodeURIComponent)
    .join("/")
}

export function isTagSlug(slug: string | undefined): boolean {
  return slug === "tags" || slug?.startsWith("tags/") === true
}

/**
 * Renderer-local duplicate of owner-alpha's private-range check. This file is
 * copied into the Quartz checkout at setup time and cannot import app code,
 * so the two implementations must be kept in agreement by their tests.
 * Ranges: loopback 127/8, RFC 1918 (10/8, 172.16/12, 192.168/16), and
 * RFC 6598 shared address space 100.64/10. Exact range endpoints are rejected.
 */
export function isPrivateNetworkIpv4Host(value: string): boolean {
  if (!/^(?:(?:0|[1-9][0-9]{0,2})\.){3}(?:0|[1-9][0-9]{0,2})$/.test(value)) return false
  let numeric = 0
  for (const octet of value.split(".")) {
    const parsed = Number(octet)
    if (parsed > 255) return false
    numeric = numeric * 256 + parsed
  }
  const ranges: Array<[number, number]> = [
    [0x7f000000, 0x7fffffff], // 127.0.0.0/8
    [0x0a000000, 0x0affffff], // 10.0.0.0/8
    [0xac100000, 0xac1fffff], // 172.16.0.0/12
    [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16
    [0x64400000, 0x647fffff], // 100.64.0.0/10
  ]
  return ranges.some(([low, high]) => numeric > low && numeric < high)
}

export function resolveOwnerOrigin(value: string | undefined): string {
  if (value === undefined || value === "") {
    throw new Error("CYBERBASER_OWNER_ORIGIN is required in owner edit-link mode")
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error("CYBERBASER_OWNER_ORIGIN must be an exact private-network IPv4 HTTP origin")
  }
  if (url.protocol !== "http:"
    || !isPrivateNetworkIpv4Host(url.hostname)
    || url.username !== ""
    || url.password !== ""
    || url.port === ""
    || url.pathname !== "/"
    || url.search !== ""
    || url.hash !== ""
    || url.origin !== value) {
    throw new Error("CYBERBASER_OWNER_ORIGIN must be an exact private-network IPv4 HTTP origin")
  }
  return url.origin
}

const PRIVATE_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".ts.net"]

/**
 * The exact public DNS origin of the editor. This name goes on every public
 * page, so ports, IP addresses, single-label names and private-network names
 * are refused. The leak check holds the same rule for the finished build.
 */
export function resolvePublicEditorOrigin(value: string): string {
  let url: URL | undefined
  try {
    url = new URL(value)
  } catch {
    // Refused below.
  }
  const labels = url?.hostname.split(".") ?? []
  if (url === undefined
    || url.protocol !== "https:"
    || url.origin !== value
    || url.port !== ""
    || url.hostname.length > 253
    || labels.length < 2
    || !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    || !/[a-z]/.test(labels[labels.length - 1])
    || PRIVATE_HOST_SUFFIXES.some((suffix) => `.${url!.hostname}`.endsWith(suffix))) {
    throw new Error("publicEdit.editorOrigin must be an exact public HTTPS origin without a port")
  }
  return value
}

/** The editor's own slug rule (packages/signed-intent); `site-1` is never editable. */
export function resolvePublicEditSite(value: string): string {
  if (typeof value !== "string" || value === "site-1" || !/^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(value)) {
    throw new Error("publicEdit.site must be a lowercase public site slug other than site-1")
  }
  return value
}

/**
 * Canonical public pathname for a page, or null when the editor would refuse
 * it. Renderer-local copy of canonicalPublicPagePath in packages/signed-intent
 * (this file cannot import it); owner-alpha's tests keep the two in agreement.
 */
export function publicPagePath(slug: string, basePath = ""): string | null {
  const encode = (path: string): string | null => {
    const segments = path.split("/")
    if (segments.some((text) => text === "" || text === "." || text === ".."
      || /[\\%?#:\p{Cc}\p{Cf}\p{Cs}]/u.test(text))) return null
    return segments.map((text) => `/${encodeURIComponent(text)}`).join("")
  }
  const base = basePath.replace(/\/$/, "")
  let decodedBase: string | undefined
  try {
    decodedBase = decodeURIComponent(base.slice(1))
  } catch {
    // Refused below.
  }
  if (base !== "" && (decodedBase === undefined || encode(decodedBase) !== base)) {
    throw new Error("publicEdit.basePath must be a canonical rooted path")
  }
  const route = slug.replace(/(^|\/)index$/, "")
  const encoded = route === "" ? "" : encode(route)
  if (encoded === null) return null
  const path = base + encoded || "/"
  return path.length <= 512 ? path : null
}

/** Build the edit target for a real source-backed page. */
export function editLinkForPage(
  relativePath: string | undefined,
  slug: string | undefined,
  opts: EditThisPageOptions,
  hasProvenance = false,
): EditLink | null {
  // Synthetic pages (folder indexes with no folder note, 404, tag rollups)
  // carry no source file, so there is nothing to edit.
  if (!relativePath) return null
  // Tag pages are generated from frontmatter; editing them is meaningless.
  if (isTagSlug(slug)) return null

  if (opts.mode === "owner") {
    // Owner review needs both exact source identity values. Fail closed if a
    // future synthetic page somehow has a relativePath but no slug.
    if (!slug) return null
    // Do not strand owners on a reader page without the shared editor or its
    // source map. Suggestions-off builds retain the existing raw edit route.
    const route = opts.inPlace && hasProvenance ? "in-place" : "edit"
    return {
      href: `${opts.ownerOrigin}/owner/${route}?relativePath=${encodeURIComponent(relativePath)}&slug=${encodeURIComponent(slug)}`,
      external: false,
    }
  }

  if (opts.publicEdit !== undefined) {
    const editorOrigin = resolvePublicEditorOrigin(opts.publicEdit.editorOrigin)
    const site = resolvePublicEditSite(opts.publicEdit.site)
    const pagePath = slug ? publicPagePath(slug, opts.publicEdit.basePath) : null
    if (pagePath === null) return null
    // Public site and public path only: never the repository path or a revision.
    return {
      href: `${editorOrigin}/edit?${new URLSearchParams({ site, pagePath }).toString()}`,
      external: false,
      publicEdit: true,
    }
  }

  const branch = opts.branch ?? "main"
  return {
    href: `${opts.repoUrl}/edit/${branch}/${encodeRepoPath(relativePath)}`,
    external: true,
  }
}

/**
 * Resolve the build-time mode. Public is the default and the only mode allowed
 * in CI, so a public build cannot silently publish owner-only routes.
 */
export function resolveEditLinkMode(
  requestedMode: string | undefined,
  ciValue: string | undefined,
): EditLinkMode {
  const mode = requestedMode === undefined || requestedMode === "" ? "public" : requestedMode
  if (mode !== "public" && mode !== "owner") {
    throw new Error(`Unsupported CYBERBASER_EDIT_LINK_MODE: ${mode}`)
  }

  const isCi = /^(1|true|yes)$/i.test(ciValue ?? "")
  if (mode === "owner" && isCi) {
    throw new Error("CYBERBASER_EDIT_LINK_MODE=owner is disabled in CI")
  }

  return mode
}

/**
 * Resolve optional build-time public-site editing from environment variables.
 * Off (undefined) unless configured. Refuses partial configuration, owner mode,
 * private or inexact origins, `site-1`, and non-canonical base paths.
 */
export function resolvePublicEditOptions(
  env: Record<string, string | undefined>,
  mode: EditLinkMode,
  fallbackBasePath = "",
): PublicEditOptions | undefined {
  const rawOrigin = env.CYBERBASER_PUBLIC_EDIT_ORIGIN ?? ""
  const rawSite = env.CYBERBASER_PUBLIC_EDIT_SITE ?? ""
  const rawBasePath = env.CYBERBASER_PUBLIC_EDIT_BASE_PATH ?? ""
  if (rawOrigin === "" && rawSite === "" && rawBasePath === "") return undefined
  if (mode !== "public") {
    throw new Error("CYBERBASER_PUBLIC_EDIT_* is allowed only in public edit-link mode")
  }
  const editorOrigin = resolvePublicEditorOrigin(rawOrigin)
  const site = resolvePublicEditSite(rawSite)
  const basePath = rawBasePath !== "" ? rawBasePath : fallbackBasePath
  if (basePath !== "" && publicPagePath("index", basePath) === null) {
    throw new Error("publicEdit.basePath must be a canonical rooted path")
  }
  return basePath !== "" ? { editorOrigin, site, basePath } : { editorOrigin, site }
}
