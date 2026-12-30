#!/usr/bin/env node
// Fail closed before touching any upstream Quartz file. Always applied to
// materialized checkouts (never the read-only seed).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
try {
  if (!process.argv[2])
    throw Error("expected one materialized Quartz checkout");
  const root = fs.realpathSync(process.argv[2]);
  if (
    process.env.QUARTZ_SEED_DIR &&
    fs.realpathSync(process.env.QUARTZ_SEED_DIR) === root
  ) {
    throw Error("refusing to modify the read-only Quartz seed");
  }
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(here, "quartz-4.5.2-security.sha256.json"),
      "utf8",
    ),
  );
  const sha = (file) =>
    crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const states = Object.entries(manifest.files).map(([relative, hashes]) => {
    const file = path.join(root, relative);
    if (fs.lstatSync(file).isSymbolicLink() || fs.realpathSync(file) !== file)
      throw Error(`substituted patch target: ${relative}`);
    const actual = sha(file);
    if (actual === hashes.pristine) return "pristine";
    if (actual === hashes.patched) return "patched";
    throw Error(
      `security patch SHA-256 mismatch for ${relative}: expected pristine ${hashes.pristine} or patched ${hashes.patched}, got ${actual}; re-materialize the pinned checkout`,
    );
  });
  if (!states.every((state) => state === states[0]))
    throw Error(
      "mixed pristine/patched Quartz security files; re-materialize the pinned checkout",
    );
  if (states[0] === "pristine") {
    execFileSync(
      "patch",
      [
        "--batch",
        "--forward",
        "--fuzz=0",
        "-p1",
        "--directory",
        root,
        "--input",
        path.join(here, "quartz-4.5.2-security.patch"),
      ],
      { stdio: "inherit" },
    );
  }
  for (const [relative, hashes] of Object.entries(manifest.files)) {
    if (sha(path.join(root, relative)) !== hashes.patched)
      throw Error(`post-patch SHA-256 mismatch for ${relative}`);
  }
  console.log("==> security patch: verified Quartz 4.5.2 security patch");
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exit(2);
}
