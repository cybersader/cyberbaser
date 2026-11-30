// The public website phase of a job (design/public-deployment.mdx), after the
// private site is live. The node only asks: the publisher builds the public
// site itself from the exact approved, pushed commit in its own mirror,
// checks it and deploys it. The node never renders, holds or uploads the
// public build, and never holds a deploy credential.
//
//   completed -> deploying-public -> public-live            (built, deployed, checked live)
//                                 -> public-queued          (another deploy runs; the publisher
//                                                            runs the newest waiting job next)
//                                 -> public-deploy-failed   (reason code; a restart asks again)
//                                 -> superseded             (a newer pushed commit deploys instead)
//
// These states live in the job's own public record
// (jobs/<id>/results/public-deploy.json), not in the job's state machine:
// nothing here can undo the commit or the private site.
import { createJsonArtifactOnce, readJsonArtifact, replaceJsonArtifactAtomic } from './artifacts.js';
import { hasPublicSite } from './config.js';
import { OwnerAlphaError } from './errors.js';
import { loadDurableJob, listDurableJobs, validateJobId } from './job-state.js';
import { deepFreeze } from './json.js';

export const PUBLIC_RECORD_TYPE = 'owner-alpha-public-deploy';
export const PUBLIC_STATES = Object.freeze(['deploying-public', 'public-queued', 'public-live', 'public-deploy-failed', 'superseded']);
const TERMINAL = new Set(['public-live', 'superseded']);
const SUPERSEDED_CODES = new Set(['public-deploy-superseded']);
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

async function defaultDeploy({ socketPath, jobId }) {
  const { deployRequest } = await import('./publisher/public-deploy/deploy-control.js');
  return deployRequest({ socketPath, op: 'deploy', jobId });
}

/**
 * Ask the publisher to deploy one completed job. Never throws for a deploy
 * failure: the outcome is the returned (and recorded) public record.
 * dependencies: { deployPublic, now } for tests.
 */
export async function runPublicPhase({ config, context, jobId }, dependencies = {}) {
  if (!hasPublicSite(config) || !config.publisher) return null;
  const deploy = dependencies.deployPublic ?? defaultDeploy;
  const now = dependencies.now ?? (() => new Date().toISOString());
  const options = { maxBytes: config.limits.maxArtifactBytes };
  const job = await loadDurableJob(context, jobId, options);
  if (job.state !== 'completed') return null;
  const existing = await readPublicRecord(context, jobId, options);
  if (existing !== null && TERMINAL.has(existing.state)) return existing;
  let current = { state: 'deploying-public', attempts: (existing?.attempts ?? 0) + 1, startedAt: now(), code: null };
  const step = async (state, extra = {}) => {
    current = { ...current, state, at: now(), ...extra };
    await writeRecord(context, jobId, current, options);
    return deepFreeze(current);
  };
  try {
    await step('deploying-public');
    const deployed = await deploy({ socketPath: config.publisher.socketPath, jobId });
    if (deployed?.state === 'queued') return await step('public-queued');
    return await step('public-live', { commit: typeof deployed?.commit === 'string' ? deployed.commit : null,
      versionId: deployed?.versionId ?? null, previousVersionId: deployed?.previousVersionId ?? null,
      confirmedPages: Array.isArray(deployed?.confirmedPages) ? deployed.confirmedPages.length : 0, reused: deployed?.reused === true });
  } catch (error) {
    const code = error instanceof OwnerAlphaError && SAFE_CODE.test(error.code) ? error.code : 'public-deploy-failed';
    return step(SUPERSEDED_CODES.has(code) ? 'superseded' : 'public-deploy-failed', { code }).catch(() => deepFreeze(current));
  }
}

/**
 * After a restart: every completed job whose public record is not final yet
 * (or, for the newest, missing) is asked for again, oldest first, through all
 * jobs in pages of PAGE (no job is skipped for being old). The publisher
 * answers older ones "superseded" and runs its own claimed or waiting work
 * itself, so nothing acknowledged is left behind.
 */
const PAGE = 20;
export async function resumePublicPhase({ config, context }, dependencies = {}) {
  if (!hasPublicSite(config)) return null;
  const options = { maxBytes: config.limits.maxArtifactBytes };
  const jobs = (await listDurableJobs(context, options)).filter((job) => job.state === 'completed')
    .sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
  let last = null;
  for (let start = 0; start < jobs.length; start += PAGE) {
    for (const [offset, job] of jobs.slice(start, start + PAGE).entries()) {
      const record = await readPublicRecord(context, job.jobId, options);
      if (record !== null && TERMINAL.has(record.state)) { last = record; continue; }
      if (record === null && start + offset !== jobs.length - 1) continue;
      last = await runPublicPhase({ config, context, jobId: job.jobId }, dependencies);
    }
  }
  return last;
}
