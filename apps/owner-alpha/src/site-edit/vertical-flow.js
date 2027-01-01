// One pinned site's path from a queued public edit to a verified public page.
// Decision, application and publication are three separate owner acts. Each one
// verifies its own fresh ring signature, and none of them starts the next.
//
// In memory, like the dispatcher it wraps: a process restart drops the queue.
// Git and the public host remain the only durable truth.
import { createHash, randomBytes } from 'node:crypto';
import { applyChangeSetProposal } from '@cyberbaser/proposal';
import { admitApproval, canonicalJson, checkCommit, createNonceBook, validateSiteEditPin } from '../../../../packages/signed-intent/src/index.js';
import { applyAcceptedOperation } from '../apply.js';
import { changeSetCorrection } from '../change-set-operation.js';
import { commitAppliedCandidate, pushExactCommit } from '../git-publish.js';
import { pageAddress } from '../publisher/public-deploy/index.js';
import { checkPublicSnapshot } from '../publisher/public-deploy/leak-check.js';
import { describePublish, gitIn, publishIntent as unsignedPublishIntent } from '../signed-publish.js';
import { verifySiteEditOwnerApply, verifySiteEditOwnerDecision } from './dispatcher.js';
import { invalidateSiteEditIndex } from './index-store.js';

export const SAVED_NOT_PUBLISHED = 'Saved, public site not updated';
export const OWNER_CHALLENGE_TTL_MS = 60_000;
export const MAX_APPROVAL_CHALLENGES = 16;
const COMMIT_PREFIX = 'Edit page:';
const TREE_ENTRY = /^(100644|100755) blob ([0-9a-f]{40})\t([\s\S]+)$/u;

const check = (ok, code = 'unavailable') => { if (!ok) throw Object.assign(new TypeError('Site edit unavailable'), { code }); };
const refuse = (code, extra = {}) => Object.freeze({ ok: false, code, ...extra });
const done = (value) => Object.freeze({ ok: true, ...value });
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const utf8 = (bytes) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

/** Regular files of one commit, read from Git objects and never from a worktree. */
async function readCommit(git, commit) {
  const files = new Map();
  for (const line of utf8(await git(['ls-tree', '-r', '-z', '--full-tree', commit])).split('\0')) {
    const match = TREE_ENTRY.exec(line);
    if (match) files.set(match[3], Object.freeze({ path: match[3], mode: match[1], blobSha: match[2] }));
  }
  return Object.freeze({
    commit,
    files: Object.freeze([...files.values()]),
    read(path) {
      check(files.has(path));
      return git(['cat-file', 'blob', files.get(path).blobSha]);
    },
  });
}

/**
 * pin            the validated site-edit pin.
 * target         { remote, branch }: the https repository identity and branch the
 *                owner signs. remoteDir is where that repository is reached, and
 *                must be the checkout's only `origin` URL.
 * ring           { view(pin) }: a fresh, independently verified ring view.
 * dispatcher     (ports) => createSiteEditDispatcher({ ...ports, ...own settings }).
 *                A factory, so its inbox, index and source can only be this site's.
 * confirmedDeployment { commit, deploymentVersion }: the edition live at start.
 * renderPublicSnapshot({ pin, source }) => [{ path, bytes }] from one commit.
 * deploySnapshot({ pin, commit, snapshot }) => { deploymentVersion }.
 * fetchLive(url) => the bytes a reader gets. It is separate from deploySnapshot
 *                because an accepted upload does not prove what the page shows.
 * buildIndex({ pin, source, snapshot, deploymentVersion, repository })
 *                => { index, policyRevision }, private and never uploaded.
 */
export async function createSiteEditVertical({ pin, target, repoDir, remoteDir, ring, dispatcher, confirmedDeployment,
  deploySnapshot, fetchLive, renderPublicSnapshot, buildIndex, publicEditEnabled = false,
  applyOperation = applyAcceptedOperation, maxApprovalChallenges = MAX_APPROVAL_CHALLENGES, now: clock = Date.now }) {
  pin = validateSiteEditPin(pin);
  check([dispatcher, deploySnapshot, fetchLive, renderPublicSnapshot, buildIndex, applyOperation, clock, ring?.view]
    .every((fn) => typeof fn === 'function'));
  check(Number.isSafeInteger(maxApprovalChallenges) && maxApprovalChallenges > 0 && maxApprovalChallenges <= 64);
  const { remote, branch } = target;
  const publicBaseUrl = pin.publicBaseUrl.replace(/\/?$/u, '/');
  const localGit = gitIn(repoDir);
  const remoteGit = gitIn(remoteDir);
  // No repository hook runs inside an owner act.
  const gitOverrides = { mutateGit: (checkout, args) => gitIn(checkout)(args) };
  const inbox = new Map();
  const queueByReceipt = new Map();
  const decisions = new Map(); // queueId -> { body, signature }
  const progress = new Map(); // queueId -> what happened after the approval
  const nonces = createNonceBook({ random: randomBytes });
  const approvalNonces = createNonceBook({ random: randomBytes, ttlMs: OWNER_CHALLENGE_TTL_MS, max: maxApprovalChallenges });
  const approvalChallenges = new Map(); // `${queueId}\0${act}` -> { challenge, issuedAt, expiresAt }
  const ringView = () => ring.view(pin);
  const statusOf = (receipt) => progress.get(receipt.queueId)?.status ?? receipt.status;

  function purgeExpiredApprovalChallenges(now) {
    for (const [key, entry] of approvalChallenges) {
      if (entry.expiresAt <= now) {
        approvalChallenges.delete(key);
        approvalNonces.consume(entry.challenge, now);
      }
    }
  }

  function takeApprovalChallenge(queueId, act, now) {
    if (!Number.isSafeInteger(now) || now <= 0) return null;
    const key = `${queueId}\0${act}`;
    const entry = approvalChallenges.get(key);
    if (!entry) return null;
    approvalChallenges.delete(key);
    return approvalNonces.consume(entry.challenge, now) ? entry.challenge : null;
  }

  // One owner act at a time, so two approvals can never interleave Git writes.
  let tail = Promise.resolve();
  const exclusive = (act) => (input) => {
    const result = tail.then(() => act(input)).catch((error) => refuse(typeof error?.code === 'string' ? error.code : 'unavailable'));
    tail = result;
    return result;
  };

  async function render(source) {
    const files = await renderPublicSnapshot({ pin, source });
    const policy = publicEditEnabled
      ? { publicBaseUrl, ownerOrigins: [], publicEdit: { editorOrigin: pin.origin, site: pin.site } }
      : { publicBaseUrl, ownerOrigins: [pin.origin] };
    return checkPublicSnapshot(files, policy);
  }
  // Exactly one public file may answer a route. `/a.html` beside `/a/index.html`
  // is ambiguous, so neither can be verified or edited.
  function pageFile(snapshot, pagePath) {
    const matches = snapshot.files.filter(({ path }) => /\.html?$/u.test(path)
      && (new URL(pageAddress(publicBaseUrl, path)).pathname.replace(/\/$/u, '') || '/') === pagePath);
    return matches.length === 1 ? matches[0].path : null;
  }
  const readLive = async (file) => Buffer.from(await fetchLive(pageAddress(publicBaseUrl, file)));
  async function createEdition(source, snapshot, deploymentVersion) {
    const { index, policyRevision } = await buildIndex({ pin, source, snapshot, deploymentVersion, repository: remote });
    check(canonicalJson(index.pin) === canonicalJson(pin));
    return Object.freeze({ index, policyRevision, commit: source.commit, deploymentVersion, snapshot });
  }

  const headOf = async (git) => utf8(await git(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`])).trim();
  // While a commit waits for publication, or the remote moved, the two heads
  // differ. No edition is then current, which closes both editing and Apply.
  async function currentCommit() {
    const [local, pushed] = await Promise.all([headOf(localGit), headOf(remoteGit)]);
    return local === pushed ? local : null;
  }

  const start = await readCommit(localGit, confirmedDeployment.commit);
  let edition = await createEdition(start, await render(start), confirmedDeployment.deploymentVersion);

  async function getIndex({ site, pagePath }) {
    const current = edition;
    if (site !== pin.site || current === null) return null;
    const file = pageFile(current.snapshot, pagePath);
    const [commit, live] = await Promise.all([currentCommit(), file && readLive(file).catch(() => null)]);
    return { index: current.index, currentCommit: commit, currentPolicyRevision: current.policyRevision,
      confirmedDeploymentVersion: current.deploymentVersion, currentPageDigest: live && sha256(live) };
  }

  const receiver = dispatcher({ pin, getRingView: ringView, getIndex, ownerInbox: inbox,
    readSourceBytes: ({ commit, repoPath }) => localGit(['cat-file', 'blob', `${commit}:${repoPath}`]) });
  check(canonicalJson(receiver.pin) === canonicalJson(pin));

  // The receiver only knows decisions. Editors must also see what happened
  // afterwards, so an approved edit does not look finished before it is live.
  async function dispatch(input) {
    const { action } = input;
    const result = await receiver.dispatch(input);
    if (result?.ok !== true) return result;
    if (action === 'submit' && !queueByReceipt.has(result.receiptId)) {
      for (const receipt of inbox.values()) {
        if (receipt.proposalDigest === result.proposalDigest) queueByReceipt.set(result.receiptId, receipt.queueId);
      }
    }
    return action === 'status'
      ? Object.freeze({ ...result, status: statusOf(inbox.get(queueByReceipt.get(result.receiptId))) }) : result;
  }

  function lookup(queueId) {
    const receipt = inbox.get(queueId);
    check(receipt);
    const { repository, baseRevision, files: [file] } = receipt.proposal.changeSet;
    check(repository === remote);
    return { receipt, base: baseRevision, file };
  }

  async function inspectProposal(queueId) {
    try {
      const { receipt, base, file } = lookup(queueId);
      const before = await localGit(['cat-file', 'blob', `${base}:${file.path}`]);
      const after = applyChangeSetProposal(before, receipt.proposal);
      const { authAttested, scopedPrincipal, certificateDigest, pagePath, submittedAt } = receipt.evidence;
      const { commit = null, message = null } = progress.get(queueId) ?? {};
      return done({ queueId, site: pin.site, pagePath, publicAddress: new URL(pagePath, publicBaseUrl).href,
        repoPath: file.path, baseCommit: base, submittedAt,
        diff: Object.freeze({ before: utf8(before), after: utf8(after), beforeSha256: sha256(before), afterSha256: sha256(after),
          changes: Object.freeze(file.operations.map((op) => Object.freeze({ startByte: op.start, endByte: op.end,
            before: op.expected, after: op.replacement }))) }),
        authAttested, scopedPrincipal, certificateDigest, revokedAfterSubmission: receipt.revokedAfterSubmission,
        proposalDigest: receipt.proposalDigest, evidenceDigest: receipt.evidenceDigest, status: statusOf(receipt),
        decision: decisions.get(queueId) ?? null, commit, message });
    } catch { return refuse('unavailable'); }
  }

  /** Issues one server-generated, one-use challenge bound to a single proposal
   * and owner act (decision or apply). Asking again for the same pair retires
   * the earlier challenge so repeated requests never lock out other proposals.
   * This grants nothing by itself and lives only in memory. */
  const issueChallenge = exclusive(async ({ queueId, act, now = clock() }) => {
    check(Number.isSafeInteger(now) && now > 0 && (act === 'decision' || act === 'apply'), 'challenge-refused');
    const { receipt } = lookup(queueId);
    check(act === 'decision' ? statusOf(receipt) === 'waiting-for-owner' : statusOf(receipt) === 'approved', 'challenge-refused');
    purgeExpiredApprovalChallenges(now);
    const key = `${queueId}\0${act}`;
    const previous = approvalChallenges.get(key);
    if (previous) {
      approvalChallenges.delete(key);
      approvalNonces.consume(previous.challenge, now);
    }
    const issued = approvalNonces.issue(now);
    check(issued, 'challenge-refused');
    const entry = Object.freeze({ challenge: issued.nonce, issuedAt: issued.issuedAt, expiresAt: issued.expiresAt });
    approvalChallenges.set(key, entry);
    return done({ queueId, act, ...entry });
  });

  /** Records approve or reject for this exact revision, and touches nothing else. */
  const recordOwnerDecision = exclusive(async (input) => {
    check(input && typeof input === 'object' && !Object.hasOwn(input, 'expectedChallenge'), 'decision-refused');
    const { queueId, body, signature, now = clock() } = input;
    const { receipt } = lookup(queueId);
    const expectedChallenge = takeApprovalChallenge(queueId, 'decision', now);
    check(expectedChallenge !== null, 'decision-refused');
    const proof = await verifySiteEditOwnerDecision({ pin, ringView: await ringView(), body, signature, expectedChallenge, receipt, now });
    check(proof.ok, 'decision-refused');
    decisions.set(queueId, Object.freeze({ body: proof.body, signature }));
    return done({ queueId, action: proof.body.action, decisionDigest: proof.digest, status: statusOf(receipt) });
  });

  /** Creates one local commit from the approved bytes. It never pushes. */
  const applyApprovedProposal = exclusive(async (input) => {
    check(input && typeof input === 'object' && !Object.hasOwn(input, 'expectedChallenge'), 'apply-refused');
    const { queueId, body, signature, decisionBody, now = clock() } = input;
    const { receipt, base, file } = lookup(queueId);
    check(statusOf(receipt) === 'approved', 'apply-refused');
    const expectedChallenge = takeApprovalChallenge(queueId, 'apply', now);
    check(expectedChallenge !== null, 'apply-refused');
    // Refuse before the proposal's one-use Apply state is spent when the
    // checkout cannot take it. The challenge itself was spent above, so
    // retrying after cleanup still requires a fresh owner challenge.
    check(await currentCommit() === base, 'moved-base');
    check((await localGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'])).length === 0, 'worktree-not-clean');
    check(utf8(await localGit(['symbolic-ref', '--short', 'HEAD'])).trim() === branch, 'wrong-branch');
    const proof = await verifySiteEditOwnerApply({ pin, ringView: await ringView(), body, signature, expectedChallenge,
      receipt, decisionBody, now });
    check(proof.ok, 'apply-refused');
    // The approval is spent from here on. Keep an in-progress status while the
    // commit runs, and record apply-failed only if saving actually throws.
    progress.set(queueId, { status: 'applying', message: null });
    let application;
    let commit;
    try {
      const correction = changeSetCorrection(receipt.proposal);
      application = await applyOperation({ checkout: repoDir, lock: tail, operation: { decision: 'accept',
        baseCommit: base, sourcePath: file.path, correction, candidateDigest: correction.candidateDigest } },
      { assertLockHeld: async () => {} }); // `exclusive` holds the only writer.
      ({ commit } = await commitAppliedCandidate({ checkout: repoDir, application, branch,
        commitMessagePrefix: COMMIT_PREFIX, useHooks: false }, gitOverrides));
    } catch (error) {
      progress.set(queueId, { status: 'apply-failed', message: 'Not saved. Check the local copy before editing again.' });
      throw error;
    }
    progress.set(queueId, { status: 'awaiting-publish-approval', commit, application });
    return done({ queueId, commit, baseCommit: base, status: 'awaiting-publish-approval' });
  });

  function applied(queueId) {
    const { receipt } = lookup(queueId);
    const item = progress.get(queueId);
    check(['awaiting-publish-approval', 'saved-not-published'].includes(item?.status), 'publish-refused');
    return { receipt, item };
  }
  // The same coverage and strength rules as the publisher's own ring gate.
  async function publishingRing() {
    const view = await ringView();
    check(view?.head?.ringId === pin.ringId && view.pendingRecovery === null && view.policy.sites.includes(pin.publisher)
      && view.policy.approvalStrength === 'device', 'publish-refused');
    return view;
  }

  /** The unsigned v1 intent, with this publisher's fresh one-use nonce, for the
   * owner's device to compare with what it reviewed. Asking again retires the
   * previous nonce. This grants nothing by itself. */
  const preparePublication = exclusive(async ({ queueId, keyId, now = clock() }) => {
    const { item } = applied(queueId);
    const { head } = await publishingRing();
    const description = await describePublish({ git: localGit, commit: item.commit, remote, branch });
    const challenge = nonces.issue(now);
    check(challenge, 'publish-refused');
    item.challenge = { nonce: challenge.nonce, head: head.hash };
    return done({ intent: unsignedPublishIntent({ challenge: { ...challenge, publisher: pin.publisher }, keyId, description }) });
  });

  async function deployAndVerify(commit, pagePath) {
    // Build from the repository that was pushed to, not from the local copy.
    const source = await readCommit(remoteGit, commit);
    const snapshot = await render(source);
    const file = pageFile(snapshot, pagePath);
    check(file);
    const { deploymentVersion } = await deploySnapshot({ pin, commit, snapshot });
    check(typeof deploymentVersion === 'string' && deploymentVersion.length > 0);
    check((await readLive(file)).equals(snapshot.read(file)));
    return { source, snapshot, deploymentVersion };
  }

  /** Pushes the one signed commit, deploys it and verifies the edited page. After
   * a failed deployment, a freshly signed publish of the same commit tries the
   * deployment again without a second push. */
  const publishAppliedCommit = exclusive(async ({ queueId, publishIntent, publishSignature, now = clock() }) => {
    const { receipt, item } = applied(queueId);
    const view = await publishingRing();
    check(item.challenge && publishIntent?.nonce === item.challenge.nonce && view.head.hash === item.challenge.head, 'publish-refused');
    const roster = new Map(view.devices.filter(({ type }) => type === 'ed25519')
      .map((device) => [device.keyId, { ...device, may: ['publish'] }]));
    const admitted = admitApproval({ intent: publishIntent, approval: { type: 'ed25519', signature: publishSignature },
      roster, publisherId: pin.publisher, nonces, now });
    check(admitted.ok, 'publish-refused');
    const { intent } = admitted;
    check(intent.target.remote === remote && intent.target.branch === branch
      && (await checkCommit(localGit, intent, item.commit)).ok, 'publish-refused');
    // Last look before the push: a removed device or an expired approval stops it.
    check((await publishingRing()).head.hash === view.head.hash && clock() < intent.expiresAt, 'publish-refused');
    await pushExactCommit({ checkout: repoDir, application: item.application, commit: item.commit, remote: 'origin',
      remoteUrl: remoteDir, branch, useHooks: false }, gitOverrides);

    const { commit } = item;
    Object.assign(item, { status: 'publishing', message: null });
    let live;
    try { live = await deployAndVerify(commit, receipt.evidence.pagePath); } catch {
      // The old edition stays intact but is no longer current, so editing stays closed.
      Object.assign(item, { status: 'saved-not-published', message: SAVED_NOT_PUBLISHED });
      return refuse('saved-not-published', { queueId, commit, status: item.status, message: item.message });
    }
    Object.assign(item, { status: 'published', message: null });
    const { index: previous } = edition;
    // If the private index cannot be rebuilt the page is still published, but
    // editing stays closed for this site.
    edition = await createEdition(live.source, live.snapshot, live.deploymentVersion).catch(() => null);
    invalidateSiteEditIndex(previous, pin.site, 'new edition published');
    return done({ queueId, commit, status: item.status, deploymentVersion: live.deploymentVersion,
      artifactDigest: live.snapshot.artifactDigest, editingOpen: edition !== null });
  });

  return Object.freeze({
    pin,
    // The only part an ingress may hold. It carries no owner method.
    dispatcher: Object.freeze({ pin, dispatch, registerRevocation: receiver.registerRevocation }),
    listInbox: () => [...inbox.keys()],
    inspectProposal, issueChallenge, recordOwnerDecision, applyApprovedProposal, preparePublication, publishAppliedCommit,
  });
}
