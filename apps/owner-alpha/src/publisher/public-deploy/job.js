// The publisher's own public build and deploy of one job
// (design/public-deployment.mdx). It takes a job ID only, never a path,
// commit, file or digest from the node, and derives everything itself:
//
// 1. Eligibility is publisher-held. The job's commit must carry this
//    gatekeeper's own signed push receipt, and a push authorization this
//    publisher wrote when it pushed that commit for that job, while this public
//    website was connected, under the current policy revision of its own
//    config. A private-only push never becomes a first public upload.
// 2. The commit is the head of the branch in this publisher's own mirror; an
//    older job is superseded.
// 3. A restore withdraws every authorization made before it (the site's
//    durable restore generation, never reset by a reconnect): only a commit
//    pushed after it, or the administrator's fresh signed redeploy for that
//    exact target, commit and generation, goes live again.
// 4. The commit's tree is read from that mirror into publisher-owned scratch,
//    projected with publish.yml and rendered in public mode by the renderer
//    named in this publisher's own pin file (administrator-installed, held
//    here, never node config), under mandatory read confinement.
// 5. The output is read once into an in-memory snapshot within the byte
//    budget; that snapshot is checked, uploaded and live-checked.
// 6. Authority is checked again under the deployment lock, right before the
//    upload and before every activation attempt (also after a backoff): the
//    exact target the authorization named, the mirror head, and the latest
//    restore decision. A restore or a reconnect during the build aborts.
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { verifyStatement } from '../../../../../packages/signed-intent/src/index.js';
import { readJsonArtifact } from '../../artifacts.js';
import { computePolicyRevision, validateOwnerAlphaConfig } from '../../config.js';
import { OwnerAlphaError, fail } from '../../errors.js';
import { loadDurableJob, validateJobId } from '../../job-state.js';
import { pipelineArtifactPaths } from '../../pipeline.js';
import { RENDERER_DIGEST_RE } from '../../renderer-slot.js';
import { renderPublicSnapshot } from '../../site.js';
import { removeTree } from '../../safe-remove.js';

const execFileAsync = promisify(execFile);
const COMMIT = /^[0-9a-f]{40}$/u;
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;

async function record(context, relativePath, artifactType, jobId, options) {
  try {
    const value = await readJsonArtifact(context, relativePath, options);
    return value?.artifactType === artifactType && value.jobId === jobId ? value.result : null;
  } catch { return null; }
}

function signedReceipt(pushed, ownerKeys, { commit, config }) {
  if (typeof ownerKeys?.publisher !== 'string' || typeof pushed?.publisherReceiptBase64 !== 'string') return false;
  let receipt;
  try { receipt = JSON.parse(Buffer.from(pushed.publisherReceiptBase64, 'base64').toString('utf8')); } catch { return false; }
  const body = receipt?.body;
  return body?.kind === 'pushed' && body.commit === commit && body.remote === config.repository.remote.url
    && body.branch === config.repository.branch && verifyStatement(body, receipt.signature, ownerKeys.publisher);
}

/** Git as this publisher, against its own mirror only. */
export function mirrorGit(gitDirectory) {
  return (args, options = {}) => execFileAsync('git', ['--git-dir', gitDirectory, '-c', 'core.autocrlf=false', '-c', 'core.symlinks=true',
    '-c', `safe.directory=${gitDirectory}`, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...options.env } });
}

/**
 * The administrator-installed renderer pin, held by the publisher:
 * { v: 1, name, directory, quartzCommit, digest } in one private file of this
 * account. The node's config never chooses the public renderer.
 */
export async function loadRendererPin(file, uid = process.getuid()) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail('renderer-pin-missing', 'no renderer is pinned for the public website');
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch { fail('renderer-pin-missing', 'no renderer is pinned for the public website'); }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.uid !== uid || (metadata.mode & 0o022) !== 0 || metadata.size > 4096) {
      fail('renderer-pin-missing', 'the renderer pin must be one file of the publisher\'s own account');
    }
    const pin = JSON.parse(await handle.readFile('utf8'));
    if (pin?.v !== 1 || Object.keys(pin).sort().join(',') !== 'digest,directory,name,quartzCommit,v' || typeof pin.name !== 'string'
      || !NAME.test(pin.name) || typeof pin.directory !== 'string' || !path.isAbsolute(pin.directory) || typeof pin.digest !== 'string'
      || !RENDERER_DIGEST_RE.test(pin.digest) || typeof pin.quartzCommit !== 'string' || !COMMIT.test(pin.quartzCommit)) {
      fail('renderer-pin-missing', 'the renderer pin is not valid');
    }
    return Object.freeze({ name: pin.name, directory: pin.directory, quartzCommit: pin.quartzCommit, fingerprint: ['build'], digest: pin.digest });
  } catch (error) {
    if (error instanceof OwnerAlphaError) throw error;
    fail('renderer-pin-missing', 'the renderer pin is not valid');
  } finally { await handle.close(); }
}

/**
 * config: the publisher's own config copy. context: the job store (the
 * publisher's view). service: createPublicDeploy(...). mirror: { head() }
 * and config.publisher.mirror its git directory. ownerKeys: { publisher }.
 * workDirectory: publisher-owned build scratch. rendererPinFile: the pin.
 * render / git: injectable for tests.
 * Returns deployJob(jobId) with .check(jobId) (admission, no build) and
 * .redeploy(commit) (the administrator's explicit redeploy of the head).
 */
export function createPublicJobDeployer({ config, context, service, mirror, ownerKeys, workDirectory, rendererPinFile = null, render = null,
  git = null, byteBudget = null }) {
  const options = { maxBytes: config.limits.maxArtifactBytes };
  const policyRevision = computePolicyRevision(config);
  const gitDirectory = config.publisher?.mirror ?? null;
  const run = () => git ?? mirrorGit(gitDirectory);

  function verifiedHeld(held) {
    if (held === null || held === undefined || typeof held.head !== 'string' || !COMMIT.test(held.head)) {
      fail('publication-evidence-missing', 'this publisher\'s mirror has no branch head');
    }
    if (held.branch !== undefined && held.branch !== config.repository.branch) {
      fail('publication-evidence-missing', 'this publisher\'s mirror is on a different branch');
    }
    if (typeof held.remoteUrl === 'string' && held.remoteUrl !== config.repository.remote.url) {
      fail('publication-evidence-missing', 'this publisher\'s mirror is bound to a different repository');
    }
    if (typeof held.repository === 'string' && `https://github.com/${held.repository}.git` !== config.repository.remote.url) {
      fail('publication-evidence-missing', 'this publisher\'s mirror is bound to a different repository');
    }
    return held.head;
  }

  async function head({ fetchIfEmpty = false } = {}) {
    if (mirror === null || mirror === undefined || typeof gitDirectory !== 'string') {
      fail('publication-evidence-missing', 'this publisher holds no mirror to build the public site from');
    }
    const held = await mirror.head(config.repository.branch).catch(() => null);
    if (held !== null) return verifiedHeld(held);
    if (!fetchIfEmpty || typeof mirror.refresh !== 'function') {
      fail('publication-evidence-missing', 'this publisher\'s mirror has no branch head');
    }
    const fetched = await mirror.refresh({
      expectedRemoteUrl: config.repository.remote.url,
      branch: config.repository.branch,
    }).catch((error) => {
      if (error instanceof OwnerAlphaError && error.code === 'publication-evidence-missing') throw error;
      fail('publication-evidence-missing', 'this publisher could not fetch the configured branch into its mirror');
    });
    const commit = verifiedHeld(fetched);
    const stored = await mirror.head(config.repository.branch).catch(() => null);
    if (verifiedHeld(stored) !== commit) {
      fail('publication-evidence-missing', 'this publisher\'s mirror did not retain the fetched branch head');
    }
    const type = (await run()(['cat-file', '-t', commit]).catch(() => null))?.stdout?.trim?.() ?? '';
    if (type !== 'commit') {
      fail('publication-evidence-missing', 'the fetched branch head is not a valid commit in this mirror');
    }
    return commit;
  }
  const newest = (commit) => async () => {
    if (await head() !== commit) fail('public-deploy-superseded', 'a newer commit is on the branch; it deploys instead');
  };

  async function check(id) {
    const jobId = validateJobId(id);
    const paths = pipelineArtifactPaths(jobId);
    let state;
    try { state = await loadDurableJob(context, jobId, options); }
    catch { fail('publisher-job-not-admitted', 'no such job'); }
    if (state.state !== 'completed' || !config.publicSite) {
      fail('publisher-job-not-admitted', 'only a completed job of a site with a public website deploys');
    }
    const committed = await record(context, paths.committed, 'owner-alpha-committed-effect', jobId, options);
    const pushed = await record(context, paths.pushed, 'owner-alpha-pushed-effect', jobId, options);
    const commit = committed?.commit;
    if (typeof commit !== 'string' || !COMMIT.test(commit) || pushed?.commit !== commit || pushed.branch !== config.repository.branch
      || !['pushed', 'already-pushed'].includes(pushed.status) || !signedReceipt(pushed, ownerKeys, { commit, config })) {
      fail('publication-evidence-missing', 'the job has no push receipt signed by this gatekeeper for its commit');
    }
    const authorization = await authorized(jobId, commit);
    await newest(commit)();
    return { jobId, commit, authorization };
  }

  // The publisher-held authorization, read fresh: null after a restore (its
  // epoch moved on) or a reconnect to another target.
  async function authorized(jobId, commit) {
    const found = await service.pushAuthorization({ jobId, commit, policyRevision });
    if (found !== null) return found;
    const status = await service.status();
    const earlier = (status.generation ?? 0) > 0;
    fail(earlier ? 'public-deploy-withdrawn' : 'public-deploy-not-authorized',
      earlier ? 'a restore withdrew this approval; a newer approved change or a redeploy is needed'
        : 'this commit was not pushed by this publisher for the public website under the current policy');
  }

  async function build(commit) {
    const pinned = render === null ? await loadRendererPin(rendererPinFile) : null;
    const buildConfig = pinned === null ? config : validateOwnerAlphaConfig({ ...config, renderer: pinned });
    if (typeof workDirectory !== 'string' || !path.isAbsolute(workDirectory)) fail('publisher-unsafe-deploy-state', 'no build directory');
    await mkdir(workDirectory, { recursive: true, mode: 0o700 });
    const scratch = await mkdtemp(path.join(workDirectory, 'build-'));
    try {
      const type = (await run()(['cat-file', '-t', commit])).stdout?.trim?.() ?? '';
      if (type !== 'commit') fail('publication-evidence-missing', 'the commit is not in this publisher\'s mirror');
      const source = path.join(scratch, 'source');
      await mkdir(source, { mode: 0o700 });
      const index = { env: { GIT_INDEX_FILE: path.join(scratch, 'index') } };
      await run()(['--work-tree', source, 'read-tree', commit], index);
      await run()(['--work-tree', source, 'checkout-index', '--all', '--force'], index);
      return await renderPublicSnapshot({ config: buildConfig, sourceRoot: source, workRoot: path.join(scratch, 'work'),
        ...(render ? { render } : {}), ...(byteBudget === null ? {} : { byteBudget }) });
    } catch (error) {
      if (error instanceof OwnerAlphaError) {
        if (['site-render-failed', 'quartz-setup-failed', 'quartz-build-failed'].includes(error.code)) {
          fail('renderer-build-failed', 'the public site build failed');
        }
        throw error;
      }
      fail('public-deploy-failed', 'the public site could not be built here');
    } finally {
      await removeTree(scratch);
    }
  }

  async function deployJob(id) {
    const { jobId, commit, authorization } = await check(id);
    const built = await build(commit);
    return service.deploy({ snapshot: built.files, commit, expectedBaseUrl: config.live.baseUrl, expectedTarget: authorization.target,
      revalidate: async () => { await newest(commit)(); await authorized(jobId, commit); } });
  }
  deployJob.check = check;
  deployJob.head = head;
  /**
   * The administrator's fresh signed redeploy of the current head, for the
   * exact target and restore generation it names. target: { provider,
   * target, publicBaseUrl }. Every check before upload and activation
   * requires the signed generation to still be the current one, so a
   * restore that lands during the build aborts it.
   */
  deployJob.redeploy = async (commit, target, signedGeneration, { expectArtifactDigest = null, dryRun = false } = {}) => {
    if (typeof commit !== 'string' || !COMMIT.test(commit) || await head() !== commit) {
      fail('public-deploy-superseded', 'only the current head can be redeployed');
    }
    const sameGeneration = async () => {
      if (!Number.isSafeInteger(signedGeneration) || await service.generation() !== signedGeneration) {
        fail('public-deploy-withdrawn', 'a restore happened since this redeploy was signed; open Public website again');
      }
    };
    await sameGeneration();
    const built = await build(commit);
    // Check only: the digest and file list of exactly what would be uploaded.
    if (dryRun === true) return { ...await service.inspect({ snapshot: built.files }), commit };
    return service.deploy({ snapshot: built.files, commit, expectedBaseUrl: config.live.baseUrl, expectedTarget: target,
      revalidate: async () => { await newest(commit)(); await sameGeneration(); }, redeploy: true, expectArtifactDigest });
  };
  /** The head commit's subject line from this publisher's mirror (for the confirmation), or null. */
  deployJob.headSubject = async () => {
    try {
      const commit = await head();
      const subject = (await run()(['log', '-1', '--format=%s', commit])).stdout?.toString?.() ?? '';
      const clean = subject.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim();
      return clean.length > 0 ? clean.slice(0, 200) : null;
    } catch { return null; }
  };
  return deployJob;
}
