// The public website phase of a job (design/public-deployment.mdx), after the
// private site is live:
//
//   completed -> rendering-public -> public-artifact-ready -> deploying-public
//             -> public-live            (the publisher deployed and checked it)
//             -> public-deploy-failed   (with a reason code; Retry runs it again)
//             -> superseded             (a newer pushed commit deploys instead)
//
// These states live in the job's own public record
// (jobs/<id>/results/public-deploy.json), not in the job's state machine: the
// job is already `completed` (pushed, private site live), and nothing here can
// undo the commit or the private site. The node renders the public build; it
// never holds a deploy credential. The publisher re-checks everything and
// deploys (publisher/public-deploy/).
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createJsonArtifactOnce, readJsonArtifact, replaceJsonArtifactAtomic } from './artifacts.js';
import { hasPublicSite } from './config.js';
import { OwnerAlphaError } from './errors.js';
import { withFileLock } from './flock.js';
import { loadDurableJob, listDurableJobs, validateJobId } from './job-state.js';
import { deepFreeze } from './json.js';
import { publicArtifactStorePath } from './public-artifact.js';
import { removeTree } from './safe-remove.js';
import { resolveStorePath } from './store.js';

export const PUBLIC_RECORD_TYPE = 'owner-alpha-public-deploy';
export const PUBLIC_PHASE_LOCK = 'locks/public-deploy.lock';
export const PUBLIC_STATES = Object.freeze(['rendering-public', 'public-artifact-ready', 'deploying-public', 'public-live',
  'public-deploy-failed', 'superseded']);
const TERMINAL = new Set(['public-live', 'superseded']);
const SUPERSEDED_CODES = new Set(['public-build-head-mismatch', 'public-deploy-superseded']);
const SAFE_CODE = /^[a-z0-9-]{1,64}$/u;

export const publicRecordPath = (jobId) => `jobs/${validateJobId(jobId)}/results/public-deploy.json`;

export async function readPublicRecord(context, jobId, options = {}) {
  try {
    const value = await readJsonArtifact(context, publicRecordPath(jobId), options);
    return value?.artifactType === PUBLIC_RECORD_TYPE && value.jobId === jobId ? deepFreeze(value.result) : null;
  } catch (error) {
    if (error instanceof OwnerAlphaError && error.code === 'artifact-not-found') return null;
    throw error;
  }
}

async function writeRecord(context, jobId, result, options) {
  const value = { schemaVersion: 1, artifactType: PUBLIC_RECORD_TYPE, jobId, result };
  try {
    await replaceJsonArtifactAtomic(context, publicRecordPath(jobId), value, options);
  } catch (error) {
    if (!(error instanceof OwnerAlphaError) || error.code !== 'artifact-not-found') throw error;
    await createJsonArtifactOnce(context, publicRecordPath(jobId), value, options);
  }
}

async function defaultBuild(input) {
  const { buildPublicSite } = await import('./site.js');
  return buildPublicSite(input);
}

async function defaultDeploy({ socketPath, jobId }) {
  const { deployRequest } = await import('./publisher/public-deploy/deploy-control.js');
  return deployRequest({ socketPath, op: 'deploy', jobId });
}

/**
 * Run the public phase for one completed job. Never throws for a deploy
 * failure: the outcome is the returned (and recorded) public record.
 * dependencies: { buildPublicSite, deployPublic, now, mutationLock } for tests.
 */
export async function runPublicPhase({ config, context, projectRoot, jobId }, dependencies = {}) {
  if (!hasPublicSite(config) || !config.publisher) return null;
  const build = dependencies.buildPublicSite ?? defaultBuild;
  const deploy = dependencies.deployPublic ?? defaultDeploy;
  const now = dependencies.now ?? (() => new Date().toISOString());
  const options = { maxBytes: config.limits.maxArtifactBytes };
  return withFileLock(context, PUBLIC_PHASE_LOCK, async () => {
    const job = await loadDurableJob(context, jobId, options);
    if (job.state !== 'completed') return null;
    const existing = await readPublicRecord(context, jobId, options);
    if (existing !== null && TERMINAL.has(existing.state)) return existing;
    const committed = await readJsonArtifact(context, `jobs/${jobId}/effects/committed.json`, options).catch(() => null);
    const commit = committed?.result?.commit;
    let current = { state: 'rendering-public', commit: typeof commit === 'string' ? commit : null, attempts: (existing?.attempts ?? 0) + 1,
      startedAt: now(), code: null };
    const step = async (state, extra = {}) => {
      current = { ...current, state, at: now(), ...extra };
      await writeRecord(context, jobId, current, options);
      return deepFreeze(current);
    };
    const outputRoot = resolveStorePath(context, publicArtifactStorePath(jobId));
    try {
      await step('rendering-public');
      if (current.commit === null) throw new OwnerAlphaError('publication-evidence-missing', 'the job has no commit');
      await removeTree(outputRoot);
      await mkdir(path.dirname(outputRoot), { recursive: true, mode: 0o700 });
      // The render reads the checkout: hold the store-wide mutation lock so no
      // other job moves it meanwhile. The upload below runs without it.
      const renderUnderLock = () => build({ config, projectRoot, outputRoot, commit: current.commit });
      const manifest = dependencies.mutationLock === false ? await renderUnderLock()
        : await withFileLock(context, 'locks/owner-alpha-mutation.lock', renderUnderLock);
      await step('public-artifact-ready', { artifactDigest: manifest.artifactDigest, files: manifest.files.length });
      await step('deploying-public');
      const deployed = await deploy({ socketPath: config.publisher.socketPath, jobId });
      return await step('public-live', { versionId: deployed.versionId ?? null, previousVersionId: deployed.previousVersionId ?? null,
        confirmedPages: Array.isArray(deployed.confirmedPages) ? deployed.confirmedPages.length : 0, reused: deployed.reused === true });
    } catch (error) {
      const code = error instanceof OwnerAlphaError && SAFE_CODE.test(error.code) ? error.code : 'public-deploy-failed';
      return step(SUPERSEDED_CODES.has(code) ? 'superseded' : 'public-deploy-failed', { code }).catch(() => deepFreeze(current));
    } finally {
      await removeTree(outputRoot).catch(() => {});
    }
  });
}

/**
 * After a restart: the newest completed job whose public website is not live
 * yet runs its public phase again (older ones are superseded by it).
 */
export async function resumePublicPhase({ config, context, projectRoot }, dependencies = {}) {
  if (!hasPublicSite(config)) return null;
  const jobs = await listDurableJobs(context, { maxBytes: config.limits.maxArtifactBytes });
  const completed = jobs.filter((job) => job.state === 'completed').sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  if (completed.length === 0) return null;
  const newest = completed[0];
  const record = await readPublicRecord(context, newest.jobId, { maxBytes: config.limits.maxArtifactBytes });
  if (record !== null && TERMINAL.has(record.state)) return record;
  return runPublicPhase({ config, context, projectRoot, jobId: newest.jobId }, dependencies);
}
