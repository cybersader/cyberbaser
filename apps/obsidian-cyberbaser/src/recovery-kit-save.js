// Electron Obsidian only: the browser and mobile have no trusted path for
// verifying a native save. Those clients can choose the print check instead.
export async function outsideVaultDestination(selected, { fs, path, roots }) {
  if (typeof selected !== 'string' || !path.isAbsolute(selected) || path.extname(selected).toLowerCase() !== '.html') throw new Error('kit-path');
  const inside = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  };
  const canonicalParent = await fs.realpath(path.dirname(selected));
  const destination = path.join(canonicalParent, path.basename(selected));
  for (const root of roots) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) continue;
    const canonical = await fs.realpath(root).catch((error) => { if (error.code !== 'ENOENT') throw error; return null; });
    if (inside(root, selected) || (canonical !== null && inside(canonical, destination))) throw new Error('kit-in-vault');
  }
  // Other vaults not in Obsidian's registry still have a .obsidian marker.
  for (let parent = canonicalParent; ; parent = path.dirname(parent)) {
    const marker = await fs.lstat(path.join(parent, '.obsidian')).catch((error) => { if (error.code !== 'ENOENT') throw error; return null; });
    if (marker !== null) throw new Error('kit-in-vault');
    if (path.dirname(parent) === parent) break;
  }
  return destination;
}

export function desktopRecoveryStorage(app, { load = globalThis.require?.bind(globalThis) } = {}) {
  try {
    const vault = app.vault.adapter.getBasePath();
    let remote;
    try { remote = load('electron')?.remote; } catch { /* fallback below */ }
    if (!remote?.dialog) remote = load('@electron/remote');
    const fs = load('fs/promises'), path = load('path'), os = load('os'), proc = load('process');
    const home = os.homedir();
    if (!path.isAbsolute(vault) || !remote?.dialog?.showSaveDialog) return null;
    const sync = [proc.env.OneDrive, proc.env.OneDriveConsumer, proc.env.OneDriveCommercial,
      path.join(home, 'Dropbox'), path.join(home, 'OneDrive'), path.join(home, 'Google Drive'),
      path.join(home, 'Nextcloud'), path.join(home, 'Syncthing'),
      path.join(home, 'Library', 'CloudStorage'), path.join(home, 'Library', 'Mobile Documents')];
    return Object.freeze({
      async choose(filename) {
        const { canceled, filePath } = await remote.dialog.showSaveDialog({ title: 'Save your recovery kit',
          defaultPath: path.join(home, filename), filters: [{ name: 'Recovery kit', extensions: ['html'] }] });
        return canceled ? null : filePath;
      },
      async checkPath(selected) {
        const userData = remote.app?.getPath('userData');
        const registry = userData && await fs.readFile(path.join(userData, 'obsidian.json'), 'utf8')
          .catch((error) => { if (error.code !== 'ENOENT') throw error; return '{}'; });
        const known = registry ? Object.values(JSON.parse(registry).vaults ?? {}).map((entry) => entry?.path) : [];
        return outsideVaultDestination(selected, { fs, path, roots: [vault, ...known, ...sync] });
      },
      async writeNew(destination, bytes) {
        const handle = await fs.open(destination, 'wx', 0o600);
        try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      },
      async read(destination, limit) {
        const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = load('fs').constants;
        const handle = await fs.open(destination, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
        try {
          if (!(await handle.stat()).isFile()) throw new Error('kit-readback');
          const bytes = new Uint8Array(limit);
          let total = 0;
          while (total < limit) {
            const { bytesRead } = await handle.read(bytes, total, limit - total, total);
            if (bytesRead === 0) break;
            total += bytesRead;
          }
          return bytes.subarray(0, total);
        } finally { await handle.close(); }
      },
    });
  } catch { return null; }
}
