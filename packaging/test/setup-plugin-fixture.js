// Deliberately inert, never loaded into a real Obsidian vault. This fixture is
// only for release-byte verification and the desktop handoff's three files.
export const plugin = Object.freeze({ 'manifest.json': Buffer.from('{"id":"cyberbaser","version":"0.1.0"}'),
  'main.js': Buffer.from('// inert Obsidian fixture\n'), 'styles.css': Buffer.from('/* fixture */\n') });
