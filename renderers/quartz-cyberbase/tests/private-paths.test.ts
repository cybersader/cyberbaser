import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  parseProjectionMetadata,
  publicAssetPath,
  publicSlugsForFiles,
  resolvePrivateAssetRef,
  resolvePrivatePageRef,
} from "../plugins/privatePathsCore"

const slugify = (fp: string) =>
  fp
    .replace(/\.md$/i, "")
    .split("/")
    .map((s) => s.replace(/\s/g, "-"))
    .join("/")

const meta = parseProjectionMetadata(
  JSON.stringify({
    schema: "cyberbaser.projection-metadata",
    version: 1,
    privatePathPages: {
      "Private-Clients/Client-Alpha/Shareable Note.md": "guides/public-article",
    },
    privatePathAssets: {
      "Private-Clients/Client-Alpha/Secret Diagram.png": "_assets/0123456789abcdef01234567.png",
    },
  }),
)

assert.equal(meta.hasPrivatePaths, true)

// Asset resolution handles basename, slugified wikilink, relative, and root-relative paths.
for (const ref of [
  "Secret Diagram.png",
  "Secret-Diagram.png",
  "Private-Clients/Client-Alpha/Secret Diagram.png",
  "/Private-Clients/Client-Alpha/Secret%20Diagram.png?v=1",
]) {
  const hit = resolvePrivateAssetRef(ref, "Private-Clients/Client-Alpha/Shareable Note.md", meta, slugify)
  assert.ok(hit, `expected asset ref to resolve: ${ref}`)
  assert.equal(hit!.mappedPath, "_assets/0123456789abcdef01234567.png")
}

// Page resolution handles basename, path, slugified form, and anchors.
const pageHit = resolvePrivatePageRef(
  "Private-Clients/Client-Alpha/Shareable-Note#Section",
  "Public/index.md",
  meta,
  slugify,
)
assert.deepEqual(pageHit, {
  publicSlug: "guides/public-article",
  sourcePath: "Private-Clients/Client-Alpha/Shareable Note.md",
  suffix: "#Section",
})

// Malformed projection metadata fails closed.
assert.throws(() => parseProjectionMetadata('{"schema":"other","version":1}'), /unexpected schema/)

// publicSlugsForFiles and publicAssetPath remap private paths and leave public paths untouched.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cb-private-paths-"))
try {
  fs.mkdirSync(path.join(tmp, ".cyberbaser"), { recursive: true })
  fs.writeFileSync(
    path.join(tmp, ".cyberbaser/projection.json"),
    JSON.stringify({
      schema: "cyberbaser.projection-metadata",
      version: 1,
      privatePathPages: {
        "Private-Clients/Client-Alpha/Shareable.md": "public-article",
      },
      privatePathAssets: {
        "Private-Clients/Client-Alpha/pic.png": "_assets/aaaaaaaaaaaaaaaaaaaaaaaa.png",
      },
    }),
  )
  assert.deepEqual(
    publicSlugsForFiles(
      tmp,
      ["Public/index.md", "Private-Clients/Client-Alpha/Shareable.md", "Private-Clients/Client-Alpha/pic.png"],
      slugify,
    ),
    ["Public/index", "public-article", "_assets/aaaaaaaaaaaaaaaaaaaaaaaa.png"],
  )
  assert.equal(publicAssetPath(tmp, "Public/logo.png"), "Public/logo.png")
  assert.equal(publicAssetPath(tmp, "Private-Clients/Client-Alpha/pic.png"), "_assets/aaaaaaaaaaaaaaaaaaaaaaaa.png")

  // apply-security.mjs fails clearly when a target file does not match pinned SHA-256.
  const helper = path.resolve(import.meta.dir, "../patches/apply-security.mjs")
  const badCheckout = path.join(tmp, "bad-quartz")
  fs.mkdirSync(path.join(badCheckout, "quartz/plugins/emitters"), { recursive: true })
  fs.writeFileSync(path.join(badCheckout, "quartz/plugins/emitters/contentIndex.tsx"), "modified upstream")
  assert.throws(
    () => execFileSync("node", [helper, badCheckout], { env: { ...process.env, QUARTZ_SEED_DIR: "" }, stdio: "pipe" }),
    /SHA-256 mismatch|ENOENT/,
  )
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log("private-paths and security-patch guard checks passed")
