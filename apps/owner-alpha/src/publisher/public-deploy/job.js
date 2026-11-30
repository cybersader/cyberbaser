// The publisher's own check before it deploys a job's public build. It takes
// a job ID only, never a path, commit or address from the node, and re-reads
// everything itself:
// - the job is completed (pushed, private site rebuilt) under the current
//   publication policy, with matching commit and push evidence;
// - the commit is the head of the branch this publisher holds in its mirror,
//   so only the newest pushed commit goes public (an older job is superseded);
// - the public build's manifest names that commit and this site's address;
// - the bytes are re-hashed and leak-checked by the service before upload.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { readJsonArtifact } from '../../artifacts.js';
import { computePolicyRevision } from '../../config.js';
import { OwnerAlphaError, fail } from '../../errors.js';
import { loadDurableJob, validateJobId } from '../../job-state.js';
import { pipelineArtifactPaths } from '../../pipeline.js';
import { publicArtifactStorePath } from '../../public-artifact.js';
import { PUBLIC_SITE_ARTIFACT_TYPE } from '../../site.js';
import { resolveStorePath } from '../../store.js';

const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;

async function readManifest(file) {
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch { fail('public-artifact-missing', 'the public build is missing'); }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > MAX_MANIFEST_BYTES) fail('public-artifact-missing', 'the public build manifest is invalid');
    return JSON.parse(await handle.readFile('utf8'));
  } catch (error) {
    if (error instanceof OwnerAlphaError) throw error;
    fail('public-artifact-missing', 'the public build manifest is invalid');
  } finally { await handle.close(); }
}

async function record(context, relativePath, artifactType, jobId, options) {
  try {
    const value = await readJsonArtifact(context, relativePath, options);
    return value?.artifactType === artifactType && value.jobId === jobId ? value.result : null;
  } catch { return null; }
}

/** mirror: the publisher's mirror (head() without network), or null in a fixture without one. */
export function createPublicJobDeployer({ config, context, service, mirror = null }) {
  const options = { maxBytes: config.limits.maxArtifactBytes };
  const policyRevision = computePolicyRevision(config);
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
    if (committed === null || pushed === null || !['pushed', 'already-pushed'].includes(pushed.status) || pushed.commit !== committed.commit
      || pushed.branch !== config.repository.branch) {
      fail('publication-evidence-missing', 'the job has no matching push evidence');
    }
    const commit = committed.commit;
    if (mirror !== null) {
      const held = await mirror.head().catch(() => null);
      if (held?.head !== commit) fail('public-deploy-superseded', 'a newer commit is on the branch; it deploys instead');
    }
    const root = resolveStorePath(context, publicArtifactStorePath(jobId));
    const manifest = await readManifest(path.join(root, 'manifest.json'));
    if (manifest?.artifactType !== PUBLIC_SITE_ARTIFACT_TYPE || manifest.commit !== commit || manifest.publicBaseUrl !== config.live.baseUrl
      || manifest.renderer?.mode !== 'public' || typeof manifest.artifactDigest !== 'string') {
      fail('public-artifact-missing', 'the public build does not belong to this commit and address');
    }
    return service.deploy({ siteDir: path.join(root, 'site'), commit, expectedBaseUrl: config.live.baseUrl,
      expectedArtifactDigest: manifest.artifactDigest });
  };
}
