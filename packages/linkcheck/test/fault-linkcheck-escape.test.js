import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSite, resolveLink } from '../src/check.js';

test('relative links escaping siteDir must be reported broken even if a matching file exists outside siteDir', () => {
  const parent = mkdtempSync(join(tmpdir(), 'cb-linkcheck-escape-'));
  const siteDir = join(parent, 'site');
  mkdirSync(siteDir);
  try {
    writeFileSync(join(parent, 'outside.html'), '<h1>not part of the built site</h1>');
    writeFileSync(join(siteDir, 'index.html'), '<a href="../outside.html">broken on static host</a>');

    expect(resolveLink(siteDir, join(siteDir, 'index.html'), '../outside.html')).toBeNull();
    const report = checkSite(siteDir);
    expect(report.ok).toBe(0);
    expect(report.broken.map((entry) => entry.href)).toEqual(['../outside.html']);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('encoded dots, root escapes, climb-out-and-back-in, sibling .html, and escaping symlinks are reported broken while in-site links stay ok', () => {
  const parent = mkdtempSync(join(tmpdir(), 'cb-linkcheck-escape-all-'));
  const siteDir = join(parent, 'site');
  mkdirSync(join(siteDir, 'section'), { recursive: true });
  try {
    writeFileSync(join(parent, 'outside.html'), '<h1>outside</h1>');
    writeFileSync(join(parent, 'site.html'), '<h1>sibling named site.html</h1>');
    writeFileSync(join(siteDir, 'guide.html'), '<h1>guide</h1>');
    symlinkSync(join(parent, 'outside.html'), join(siteDir, 'escaped-file.html'));
    symlinkSync(parent, join(siteDir, 'escaped-dir'));
    symlinkSync(join(siteDir, 'guide.html'), join(siteDir, 'local-alias.html'));

    writeFileSync(
      join(siteDir, 'index.html'),
      [
        '<a href="%2e%2e/outside.html">encoded dots</a>',
        '<a href="%2e%2e%2foutside.html">encoded dots and slash</a>',
        '<a href="/../outside.html">root escape</a>',
        '<a href="/%2e%2e/outside.html">root encoded escape</a>',
        '<a href="../site/guide.html">climbs out and back in</a>',
        '<a href="escaped-file.html">symlinked file outside</a>',
        '<a href="escaped-dir/outside.html">symlinked dir outside</a>',
        '<a href="local-alias.html">symlink inside site</a>',
        '<a href="/">site root</a>',
      ].join('\n'),
    );
    writeFileSync(
      join(siteDir, 'section', 'index.html'),
      '<a href="../guide.html">valid relative within site</a><a href="../../outside.html">too far up</a>',
    );

    const report = checkSite(siteDir);
    expect(report.ok).toBe(3); // local-alias.html, /, ../guide.html
    expect(report.broken.map((entry) => entry.href)).toEqual([
      '%2e%2e%2foutside.html',
      '%2e%2e/outside.html',
      '../site/guide.html',
      '/%2e%2e/outside.html',
      '/../outside.html',
      'escaped-dir/outside.html',
      'escaped-file.html',
      '../../outside.html',
    ]);
    // Ensure `<a href="/">` never resolves to sibling `../site.html` when `index.html` is absent.
    rmSync(join(siteDir, 'index.html'));
    expect(resolveLink(siteDir, join(siteDir, 'guide.html'), '/')).toBeNull();
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
