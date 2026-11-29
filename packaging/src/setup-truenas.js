import { exactKeys } from '../../apps/owner-alpha/src/setup-management.js';

export const TRUENAS_SETUP_PORT = 4517;
const projectName = /^[a-z0-9][a-z0-9_-]{0,62}$/u;
const digest = /^[a-f0-9]{64}$/u;
const installed = '/opt/cyberbaser/bin/cyberbaser';
const actions = Object.freeze({ hold: 'hold', service: 'stream', admin: 'admin' });
const pluginActions = Object.freeze({ 'plugin-manifest': 'plugin-manifest', 'plugin-main': 'plugin-main', 'plugin-style': 'plugin-style' });

// Trusted installation data only. These are identities, not execution options.
export function trueNasSetupApp(app, paired = app?.publisherId !== undefined) {
  if (!exactKeys(app, paired ? 'kind,project,imageId,containerId,publisherId' : 'kind,project,imageId,containerId') || app.kind !== 'truenas'
      || typeof app.project !== 'string' || !projectName.test(app.project)
      || typeof app.imageId !== 'string' || !app.imageId.startsWith('sha256:') || !digest.test(app.imageId.slice(7))
      || typeof app.containerId !== 'string' || !digest.test(app.containerId)
      || (paired && (typeof app.publisherId !== 'string' || !digest.test(app.publisherId) || app.publisherId === app.containerId))) {
    throw new Error('invalid-truenas-app');
  }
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
project=$1 image=$2 id=$3 role=$4 runas=$5
shift 5
# Include stopped containers. One full ID plus newline is 65 bytes.
match=$(/usr/bin/timeout 4 "\${engine[@]}" container ls --all --quiet --no-trunc \\
  --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$role" | /usr/bin/head -c 131)
[[ $match == "$id" ]]
observed=$(/usr/bin/timeout 4 "\${engine[@]}" container inspect --format \\
  '{{.Id}} {{.Image}} {{.State.Status}} {{.Config.User}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}' \\
  "$id" | /usr/bin/head -c 512)
[[ $observed == "$id $image running $runas $project $role" ]]
# No lookup by mutable name after this point. Replacement fails on the full ID.
exec "\${engine[@]}" exec --interactive --user "$runas" "$id" "$@"
`;

export function trueNasSetupCommands(app) {
  const { project, imageId, containerId, publisherId } = trueNasSetupApp(app);
  const call = (id, role, user, ...args) => `/usr/bin/bash -c ${[SELECT_AND_EXEC, 'cyberbaser-truenas-setup', project, imageId, id, role, user, installed, ...args].map(quote).join(' ')}`;
  const node = (action) => call(containerId, 'node', '65532:65530', 'server', action);
  const publisher = (action) => call(publisherId, 'publisher', '65533:65530', 'publisher', action);
  const commands = Object.fromEntries(Object.entries(actions).map(([operation, action]) => [operation, node(action)]));
  if (publisherId) Object.assign(commands,
    Object.fromEntries(Object.entries(pluginActions).map(([operation, action]) => [operation, node(action)])),
    { 'ring-claim-open': publisher('ring-claim-open'), 'ring-site': publisher('ring-site') });
  return Object.freeze(commands);
}
