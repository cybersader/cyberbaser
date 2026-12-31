// Strict zero-fuzz unified diff applier for pinned Quartz checkouts.
// Runs in-process using plain read/write so it never invokes chmod/setxattr
// (which render-offline's seccomp filter deliberately denies).
import fs from "node:fs";
import path from "node:path";

export function applyUnifiedPatch(root, patchText, allowedFiles) {
  const allowed = new Set(allowedFiles);
  const patchLines = patchText.split("\n");
  let i = 0;
  const touched = new Set();

  while (i < patchLines.length) {
    const line = patchLines[i];
    if (!line.startsWith("--- ")) {
      i += 1;
      continue;
    }
    const oldHeader = line.slice(4).split("\t")[0];
    const next = patchLines[i + 1] ?? "";
    if (!next.startsWith("+++ ")) throw Error(`malformed patch header at line ${i + 1}`);
    const newHeader = next.slice(4).split("\t")[0];
    if (!oldHeader.startsWith("a/") || !newHeader.startsWith("b/")) {
      throw Error(`unexpected patch path header: ${oldHeader} / ${newHeader}`);
    }
    const relative = newHeader.slice(2);
    if (oldHeader.slice(2) !== relative || !allowed.has(relative)) {
      throw Error(`unexpected patch target: ${relative}`);
    }
    const target = path.join(root, relative);
    if (fs.lstatSync(target).isSymbolicLink() || fs.realpathSync(target) !== target) {
      throw Error(`substituted patch target: ${relative}`);
    }
    i += 2;

    const originalText = fs.readFileSync(target, "utf8");
    const trailingNewline = originalText.endsWith("\n");
    const source = trailingNewline ? originalText.slice(0, -1).split("\n") : originalText.split("\n");
    const out = [];
    let cursor = 0;
    let sawHunk = false;

    while (i < patchLines.length && patchLines[i].startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(patchLines[i]);
      if (!m) throw Error(`malformed hunk header in ${relative}: ${patchLines[i]}`);
      const oldStart = Number(m[1]) - 1;
      const oldCount = m[2] === undefined ? 1 : Number(m[2]);
      const newCount = m[4] === undefined ? 1 : Number(m[4]);
      if (oldStart < cursor || oldStart + oldCount > source.length) {
        throw Error(`hunk out of range in ${relative} at line ${oldStart + 1}`);
      }
      while (cursor < oldStart) out.push(source[cursor++]);
      i += 1;
      let seenOld = 0;
      let seenNew = 0;
      while (seenOld < oldCount || seenNew < newCount) {
        if (i >= patchLines.length) throw Error(`truncated hunk in ${relative}`);
        const entry = patchLines[i++];
        const tag = entry[0];
        const body = entry.slice(1);
        if (tag === " ") {
          if (source[cursor] !== body) throw Error(`context mismatch in ${relative} at line ${cursor + 1}`);
          out.push(source[cursor++]);
          seenOld += 1;
          seenNew += 1;
        } else if (tag === "-") {
          if (source[cursor] !== body) throw Error(`removal mismatch in ${relative} at line ${cursor + 1}`);
          cursor += 1;
          seenOld += 1;
        } else if (tag === "+") {
          out.push(body);
          seenNew += 1;
        } else {
          throw Error(`unexpected hunk line in ${relative}: ${entry}`);
        }
      }
      sawHunk = true;
    }

    if (!sawHunk) throw Error(`no hunks for ${relative}`);
    while (cursor < source.length) out.push(source[cursor++]);
    fs.writeFileSync(target, out.join("\n") + (trailingNewline ? "\n" : ""), "utf8");
    touched.add(relative);
  }

  for (const relative of allowed) {
    if (!touched.has(relative)) throw Error(`patch did not cover manifest file: ${relative}`);
  }
}
