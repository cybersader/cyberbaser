// Even a short, well-formed error code can be a secret. Only fixed codes and
// sentences leave this boundary. Renderer output can contain notes, credentials
// and host paths: use it to select a reason, never quote or interpolate it.
const REASONS = new Map([
  ['quartz-build-failed', 'Quartz could not build the private site. Check the site settings and renderer.'],
  ['quartz-setup-failed', 'Quartz could not prepare its build workspace.'],
  ['quartz-seed-missing', 'The offline renderer files are missing.'],
  ['quartz-seed-invalid', 'The offline renderer files failed validation.'],
  ['renderer-build-failed', 'The renderer could not build the private site.'],
  ['site-render-failed', 'The renderer could not build the private site.'],
  ['site-selection-failed', 'The publication rules could not select notes. Check publish.yml.'],
  ['site-projection-failed', 'The selected notes could not be prepared for rendering.'],
  ['site-linkcheck-failed', 'The link check could not finish.'],
  ['setup-incomplete', 'The repository connection is incomplete. Check the repository settings.'],
  ['setup-state-invalid', 'The saved setup progress could not be read safely.'],
  ['invalid-config', 'The site configuration failed validation.'],
  ['invalid-config-path', 'The site configuration names an invalid location.'],
  ['unsafe-site-directory', 'A site directory failed the ownership or safety check.'],
  ['site-directory-unavailable', 'A required site directory is unavailable.'],
  ['checkout-not-at-origin-branch', 'The local notes do not match the repository branch.'],
  ['EADDRINUSE', 'Another service is using a site port.'],
  ['EACCES', 'The server lacks permission to access a required file or directory.'],
  ['EPERM', 'The server was denied permission to start the site.'],
  ['ENOSPC', 'The server ran out of storage space.'],
  ['ENOENT', 'A required file or directory is missing.'],
]);

export function startupFailure(error) {
  const problem = REASONS.has(error?.code) ? error.code : 'unexpected-error';
  let reason = REASONS.get(problem) ?? 'The site could not start. Check the server configuration.';
  if (['quartz-build-failed', 'quartz-setup-failed', 'renderer-build-failed', 'site-render-failed'].includes(problem)) {
    const tail = (value) => typeof value === 'string' ? value.slice(-4000) : '';
    const output = [error.details?.stderr, error.details?.stdout, error.message].map(tail).join('\n');
    if (/\b(EACCES|EPERM|permission denied)\b/iu.test(output)) reason = 'The renderer was denied access to a file or directory.';
    else if (/\bENOSPC\b|no space left on device/iu.test(output)) reason = 'The renderer ran out of storage space.';
    else if (/site settings: unknown key/iu.test(output)) reason = 'The renderer found an unsupported setting in site.yml.';
    else if (/site settings: site\.baseUrl/iu.test(output)) reason = 'Check the website address in site.yml. Use the host and path without a protocol.';
    else if (/site settings:|YAMLException/iu.test(output)) reason = 'The renderer rejected the site settings. Check the settings file.';
    else if (/\bENOENT\b|no such file or directory/iu.test(output)) reason = 'The renderer could not find a required file or directory.';
    else if (/heap out of memory|allocation failed/iu.test(output)) reason = 'The renderer ran out of memory.';
  }
  return Object.freeze({ problem, reason });
}
