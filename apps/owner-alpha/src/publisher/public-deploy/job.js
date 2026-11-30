// The publisher's own public build and deploy of one job
// (design/public-deployment.mdx). It takes a job ID only, never a path,
// commit, file or digest from the node, and derives everything itself:
//
// 1. The job is completed under the current public website policy, with
//    commit and push evidence, and the push evidence carries this
//    gatekeeper's own signed receipt for that commit, remote and branch.
// 2. The commit is the head of the branch in this publisher's own mirror (the
//    newest pushed commit); an older job is superseded.
// 3. The commit's tree is read from that mirror (not the node's checkout)
//    into publisher-owned scratch, projected with publish.yml, and rendered
//    in public mode by the pinned renderer under render isolation.
// 4. The rendered output is read once into an in-memory snapshot; that
//    snapshot is what is leak-checked, hashed, uploaded and live-checked.
// 5. Just before activation the mirror head is checked again.
// Missing evidence refuses the deploy.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { verifyStatement } from '../../../../../packages/signed-intent/src/index.js';
import { readJsonArtifact } from '../../artifacts.js';
import { computePolicyRevision } from '../../config.js';
import { OwnerAlphaError, fail } from '../../errors.js';
import { loadDurableJob, validateJobId } from '../../job-state.js';
import { pipelineArtifactPaths } from '../../pipeline.js';
import { renderPublicSnapshot } from '../../site.js';
import { removeTree } from '../../safe-remove.js';

const execFileAsync = promisify(execFile);
const COMMIT = /^[0-9a-f]{40}$/u;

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
 * config: the publisher's own config copy. context: the job store (the
 * publisher's view). service: createPublicDeploy(...). mirror: the publisher's
 * mirror ({ head() }) and config.publisher.mirror its git directory.
 * ownerKeys: this gatekeeper ({ publisher }). workDirectory: publisher-owned
 * scratch for builds (outside its credential directory).
 * render / git: injectable for tests; by default the configured renderer.
 */
export function createPublicJobDeployer({ config, context, service, mirror, ownerKeys, workDirectory, render = null, git = null }) {
  const options = { maxBytes: config.limits.maxArtifactBytes };
  const policyRevision = computePolicyRevision(config);
  const gitDirectory = config.publisher?.mirror ?? null;
  return async function deployJob(id) {
    const jobId = validateJobId(id);
    const paths = pipelineArtifactPaths(jobId);
    let state;
    try { state = await loadDurableJob(context, jobId, options); }
    catch { fail('publisher-job-not-admitted', 'no such job'); }
    if (state.state !== 'completed' || state.policyRevision !== policyRevision || !config.publicSite) {
      fail('publisher-job-not-admitted', 'only a completed job under the public website policy deploys');
    }
    const committed = await record(context, paths.committed, 'owner-alpha-committed-effect', jobId, options);
    const pushed = await record(context, paths.pushed, 'owner-alpha-pushed-effect', jobId, options);
    const commit = committed?.commit;
    if (typeof commit !== 'string' || !COMMIT.test(commit) || pushed?.commit !== commit || pushed.branch !== config.repository.branch
      || !['pushed', 'already-pushed'].includes(pushed.status) || !signedReceipt(pushed, ownerKeys, { commit, config })) {
      fail('publication-evidence-missing', 'the job has no push receipt signed by this gatekeeper for its commit');
    }
    if (mirror === null || mirror === undefined || typeof gitDirectory !== 'string') {
      fail('publication-evidence-missing', 'this publisher holds no mirror to build the public site from');
    }
    const newest = async () => {
      const held = await mirror.head().catch(() => null);
      if (held?.head !== commit || (held.branch !== undefined && held.branch !== config.repository.branch)) {
        fail('public-deploy-superseded', 'a newer commit is on the branch; it deploys instead');
      }
    };
    await newest();
    if (typeof workDirectory !== 'string' || !path.isAbsolute(workDirectory)) fail('publisher-unsafe-deploy-state', 'no build directory');
    await mkdir(workDirectory, { recursive: true, mode: 0o700 });
    const scratch = await mkdtemp(path.join(workDirectory, 'build-'));
    try {
      const run = git ?? mirrorGit(gitDirectory);
      // The exact tree of the commit, from this publisher's own objects.
      const type = (await run(['cat-file', '-t', commit])).stdout?.trim?.() ?? '';
      if (type !== 'commit') fail('publication-evidence-missing', 'the commit is not in this publisher\'s mirror');
      const source = path.join(scratch, 'source');
      await mkdir(source, { mode: 0o700 });
      const index = { env: { GIT_INDEX_FILE: path.join(scratch, 'index') } };
      await run(['--work-tree', source, 'read-tree', commit], index);
      await run(['--work-tree', source, 'checkout-index', '--all', '--force'], index);
      const built = await renderPublicSnapshot({ config, sourceRoot: source, workRoot: path.join(scratch, 'work'), ...(render ? { render } : {}) });
      return await service.deploy({ snapshot: built.files, commit, expectedBaseUrl: config.live.baseUrl, beforeActivate: newest });
    } catch (error) {
      if (error instanceof OwnerAlphaError) throw error;
      fail('public-deploy-failed', 'the public site could not be built here');
    } finally {
      await removeTree(scratch);
    }
  };
}
