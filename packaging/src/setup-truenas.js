import { exactKeys } from '../../apps/owner-alpha/src/setup-management.js';

export const TRUENAS_SETUP_PORT = 4517;
const projectName = /^[a-z0-9][a-z0-9_-]{0,62}$/u;
const digest = /^[a-f0-9]{64}$/u;
const actions = Object.freeze({ hold: 'hold', service: 'stream', admin: 'admin' });

// Trusted installation data only. These are identities, not execution options.
export function trueNasSetupApp(app) {
  if (!exactKeys(app, 'kind,project,imageId,containerId') || app.kind !== 'truenas'
      || typeof app.project !== 'string' || !projectName.test(app.project)
      || typeof app.imageId !== 'string' || !app.imageId.startsWith('sha256:') || !digest.test(app.imageId.slice(7))
      || typeof app.containerId !== 'string' || !digest.test(app.containerId)) throw new Error('invalid-truenas-app');
  return Object.freeze({ ...app });
}

const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

// Runs over the pre-authorized management session, with no host files to install.
// Host administration (root, direct engine access or noninteractive sudo) must
// already be trusted. This adapter is not a server-side SSH/sudo permission grant.
const SELECT_AND_EXEC = `
set -euo pipefail
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_API_VERSION DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH
engine=(/usr/bin/docker --host=unix:///var/run/docker.sock)
if [[ ! -w /var/run/docker.sock ]]; then engine=(/usr/bin/sudo -n -- "\${engine[@]}"); fi
project=$1 image=$2 id=$3 action=$4
# Include stopped containers: an old node with the same selector is ambiguity,
# not permission to choose the newer one. One full ID plus newline is 65 bytes.
match=$(/usr/bin/timeout 4 "\${engine[@]}" container ls --all --quiet --no-trunc \\
  --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=node | /usr/bin/head -c 131)
[[ $match == "$id" ]]
observed=$(/usr/bin/timeout 4 "\${engine[@]}" container inspect --format \\
  '{{.Id}} {{.Image}} {{.State.Status}} {{.Config.User}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}' \\
  "$id" | /usr/bin/head -c 512)
[[ $observed == "$id $image running 65532:65530 $project node" ]]
# No lookup by mutable name after this point. If removed between inspect and
# exec the full ID fails instead of selecting a replacement at the old name.
exec "\${engine[@]}" exec --interactive --user 65532:65530 "$id" /opt/cyberbaser/bin/cyberbaser server "$action"
`;

export function trueNasSetupCommands(app) {
  const { project, imageId, containerId } = trueNasSetupApp(app);
  return Object.freeze(Object.fromEntries(Object.entries(actions).map(([operation, action]) =>
    [operation, `/usr/bin/bash -c ${[SELECT_AND_EXEC, 'cyberbaser-truenas-setup', project, imageId, containerId, action].map(quote).join(' ')}`])));
}
