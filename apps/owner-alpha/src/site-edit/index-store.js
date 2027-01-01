import { createHash, randomBytes } from 'node:crypto';
import {
  CHANGE_SET_MAX_FILE_BYTES, CHANGE_SET_MAX_OPERATIONS, constructCandidate, normalizeOperations,
} from '@cyberbaser/proposal/v2';
import { findFrontmatter } from '../../../../packages/correction/src/frontmatter.js';
import {
  canonicalPublicPagePath, validateSiteEditPin,
} from '../../../../packages/signed-intent/src/public-site-editing.js';

const indexes = new WeakMap();
const entries = new WeakMap();
const check = (ok) => { if (!ok) throw new TypeError('Invalid site edit projection or operation'); };
const text = (s) => typeof s === 'string' && s.length > 0 && !/\p{Cs}/u.test(s);
const offset = (n) => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const unavailable = Object.freeze({ ok: false, code: 'unavailable' });
const unverified = Object.freeze({ ok: false, code: 'page-unverified',
  message: 'Page changed or not verified. Reopen after publishing finishes.' });

function sourceBuffer(bytes) {
  check(bytes instanceof Uint8Array && bytes.length > 0 && bytes.length <= CHANGE_SET_MAX_FILE_BYTES);
  const source = Buffer.from(bytes);
  new TextDecoder('utf-8', { fatal: true }).decode(source);
  check(!source.includes(0));
  return source;
}

function protectedEnd(source) {
  const front = findFrontmatter(source);
  check(front.kind !== 'fence-like');
  return front.protectionEnd ?? (front.leadingBom ? 3 : 0);
}

function checkSpan({ startByte, endByte }, length) {
  check(offset(startByte) && offset(endByte) && startByte < endByte && endByte <= length);
}

const ATX_HEADING_MARKER = /^ {0,3}#{1,6}[ \t]+$/u;
const SETEXT_UNDERLINE = /(?:^|\n)[ \t]*(?:=+|-+)[ \t]*\r?(?=\n|$)/u;

// Only ordinary prose is enrolled. Do not try to sanitize arbitrary Markdown.
// Check the reconstructed lines too: two otherwise harmless operations can
// assemble an inclusion, a new link destination or a tag across a splice.
function safeProse(value) {
  check(!/[<>\[\]{}`\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u{feff}]|~~~|%%|&(?:#|[a-z]+;)|!\s*include\b/iu.test(value));
  check(!/(?:https?|ftp|mailto|javascript|vbscript|data):/iu.test(value.replace(/\s/gu, '')));
  check(!/(?:^|[\s(])www\./iu.test(value));
  check(!/(?:^|\s)#[a-z0-9_-]/iu.test(value) && !/(?:^|[\r\n])\s*#/u.test(value));
  check(!SETEXT_UNDERLINE.test(value));
}

function buildEntry(index, page, metadata) {
  const { pagePath, repoPath, repository, mode, blobSha, publicText, hiddenRanges, blocks } = page;
  const source = sourceBuffer(page.sourceBytes);
  check(text(repository) && text(repoPath) && repoPath.endsWith('.md') && !/[\\\p{Cc}]/u.test(repoPath)
    && repoPath.split('/').every((part) => part && part !== '.' && part !== '..' && part !== '.git'));
  check(['100644', '100755'].includes(mode) && text(blobSha) && blobSha.length === metadata.commit.length);
  const objectId = createHash(blobSha.length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${source.length}\0`).update(source).digest('hex');
  check(blobSha === objectId && text(publicText) && !page.hidden && !page.ambiguous && !page.generated);
  const visible = Buffer.from(publicText);
  const publicBytes = page.publicBytes ?? visible;
  check(publicBytes instanceof Uint8Array && publicBytes.length > 0 && digest(publicBytes) === page.pageDigest);
  const artifact = Buffer.from(publicBytes);
  check(Array.isArray(hiddenRanges) && Array.isArray(blocks) && blocks.length > 0);
  for (const hidden of hiddenRanges) checkSpan(hidden, source.length);
  const byId = Object.create(null);
  let previousEnd = protectedEnd(source);
  let publicEnd = 0;
  let artifactEnd = 0;
  for (const block of blocks) {
    const { startByte, endByte, kind, text: value } = block;
    checkSpan(block, source.length);
    check(['paragraph', 'heading', 'list-item'].includes(kind) && !block.hidden && !block.generated
      && !block.transclusion && text(value) && startByte >= previousEnd);
    check(!hiddenRanges.some((range) => startByte < range.endByte && range.startByte < endByte));
    const slice = source.subarray(startByte, endByte);
    check(slice.equals(Buffer.from(value)));
    safeProse(value);
    const at = block.publicStartByte ?? visible.indexOf(slice, publicEnd);
    check(offset(at) && at >= publicEnd && visible.subarray(at, at + slice.length).equals(slice));
    publicEnd = at + slice.length;
    const witness = artifact.indexOf(slice, artifactEnd);
    check(witness >= 0);
    artifactEnd = witness + slice.length;
    previousEnd = endByte;
    byId[randomBytes(24).toString('base64url')] = Object.freeze({ startByte, endByte, kind, text: value });
  }
  const entry = Object.freeze({ ...metadata, site: index.pin.site, pagePath, pageDigest: page.pageDigest,
    repoPath, blobSha, mode, blocks: Object.freeze(byId) });
  entries.set(entry, { index, sourceDigest: digest(source), repository });
  return entry;
}

/** Trusted, isolated build inputs only. publicText is extracted from the public
 * artifact (publicBytes, or the text itself for a text projection). hiddenRanges
 * is the explicit exclusion ledger from the matching private projection. */
export function buildSiteEditIndex({ pin, deploymentVersion, commit, policyRevision, rendererPin, pages }) {
  pin = validateSiteEditPin(pin);
  check(text(commit) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit) && Array.isArray(pages));
  check([deploymentVersion, policyRevision, rendererPin].every(text));
  const root = new URL(pin.publicBaseUrl).pathname.replace(/\/$/u, '');
  const index = Object.freeze({ pin });
  const routes = new Map();
  const paths = new Set();
  for (const page of pages) {
    const path = canonicalPublicPagePath(page.pagePath);
    check((path === root || path.startsWith(`${root}/`)) && !routes.has(path) && !paths.has(page.repoPath));
    check(page.site === undefined || page.site === pin.site);
    routes.set(path, buildEntry(index, page, { deploymentVersion, commit, policyRevision, rendererPin }));
    paths.add(page.repoPath);
  }
  indexes.set(index, routes);
  return index;
}

export function resolveEditablePage({ index, pagePath, currentCommit, currentPolicyRevision,
  confirmedDeploymentVersion, currentPageDigest }) {
  let entry;
  try { entry = indexes.get(index)?.get(canonicalPublicPagePath(pagePath)); } catch { return unavailable; }
  if (!entry) return unavailable;
  if (entry.commit !== currentCommit || entry.policyRevision !== currentPolicyRevision
    || entry.deploymentVersion !== confirmedDeploymentVersion || entry.pageDigest !== currentPageDigest) return unverified;
  return { ok: true, entry };
}

// Invalidating an index also retires *all* capabilities referencing its entries.
export function invalidateSiteEditIndex(store, site, reason) {
  const index = store instanceof Map ? store.get(site) : store;
  if (!indexes.has(index) || index.pin.site !== site) return false;
  check(text(reason));
  indexes.delete(index);
  if (store instanceof Map) store.delete(site);
  return true;
}

export function verifiedSource(entry, sourceBytes) {
  const state = entries.get(entry);
  check(state && indexes.has(state.index));
  const source = sourceBuffer(sourceBytes);
  check(digest(source) === state.sourceDigest);
  return { source, repository: state.repository };
}

export function mapBlockOperationsToFileUtf8({ entry, sourceBytes, operations }) {
  const { source } = verifiedSource(entry, sourceBytes);
  check(Array.isArray(operations) && operations.length >= 1 && operations.length <= CHANGE_SET_MAX_OPERATIONS);
  const mapped = operations.map((op, i) => {
    check(Object.keys(op).length === 5 && ['blockId', 'startByte', 'endByte', 'expectedText', 'replacementText']
      .every((key) => Object.hasOwn(op, key)) && typeof op.blockId === 'string');
    const block = entry.blocks[op.blockId];
    check(block && offset(op.startByte) && offset(op.endByte) && op.startByte <= op.endByte
      && op.endByte <= block.endByte - block.startByte && typeof op.replacementText === 'string' && !/[\r\n]/u.test(op.replacementText));
    return { operationId: `edit-${i + 1}`, start: block.startByte + op.startByte, end: block.startByte + op.endByte,
      expected: op.expectedText, replacement: op.replacementText };
  });
  // Use the exact same count, changed-byte, whole-file, candidate-size, UTF-8
  // and CRLF boundary rules as v2, including the union of touching ranges.
  const normalized = normalizeOperations(mapped, source.length).operations;
  const candidate = constructCandidate(source, normalized);
  const prefix = protectedEnd(source);
  check(protectedEnd(candidate) === prefix && source.subarray(0, prefix).equals(candidate.subarray(0, prefix)));
  const blocks = Object.values(entry.blocks);
  let delta = 0;
  let checkedTo = -1;
  for (const op of normalized) {
    const prevDelta = delta;
    const start = op.start + prevDelta;
    const end = start + Buffer.byteLength(op.replacement);
    delta = end - op.end;
    if (end <= checkedTo) continue;
    const lineStart = start === 0 ? 0 : candidate.lastIndexOf(10, start - 1) + 1;
    const newline = candidate.indexOf(10, end);
    checkedTo = newline < 0 ? candidate.length : newline;
    const candStart = Math.max(prefix, lineStart);
    const srcStart = candStart - prevDelta;
    const block = blocks.find((b) => b.startByte <= op.start && op.end <= b.endByte);
    if (block?.kind === 'heading') {
      const srcLineEnd = source.indexOf(10, srcStart);
      const lineLimit = srcLineEnd < 0 ? source.length : srcLineEnd;
      const headingOnlyLine = !blocks.some((b) => b.kind !== 'heading' && b.startByte < lineLimit && b.endByte > srcStart);
      const origMarker = headingOnlyLine && block.startByte > srcStart && block.endByte <= lineLimit
        ? source.subarray(srcStart, block.startByte) : null;
      if (origMarker && ATX_HEADING_MARKER.test(origMarker.toString('utf8'))) {
        check(candidate.subarray(candStart, candStart + origMarker.length).equals(origMarker));
        const body = candidate.toString('utf8', candStart + origMarker.length, checkedTo);
        safeProse(body);
        check(/\S/u.test(body) && !/[ \t]+#+[ \t]*\r?$/u.test(body));
        continue;
      }
      const line = candidate.toString('utf8', candStart, checkedTo);
      safeProse(line);
      check(/\S/u.test(line));
      continue;
    }
    safeProse(candidate.toString('utf8', candStart, checkedTo));
  }
  return normalized;
}
