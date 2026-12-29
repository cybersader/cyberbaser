import { expect, test } from 'bun:test';
import { classify, parseConfig } from '../src/classify.js';

const CONFIG = parseConfig(`
trusted:
  - somehuman
agents:
  - cyberbaser-bot
caps:
  lines: 60
  files: 5
  proseWords: 25
allowedNewFolders:
  - "docs/**"
frontmatterAllowlist:
  - tags
`);

test('swapping a Markdown reference-link URL must be flagged structural and never auto-merge', () => {
  const before = '# Guide\n\nSee the [install guide][inst] for details.\n\n[inst]: https://docs.example/install\n';
  const after = before.replace('https://docs.example/install', 'https://evil.example/phish');
  const result = classify({
    author: 'cyberbaser-bot',
    authorType: 'agent',
    files: [{ path: 'docs/guide.md', before, after, status: 'modified' }],
  }, CONFIG);
  expect(result.checks.structural.changed).toBe(true);
  expect(result.route).not.toBe('auto-merge');
});

test('replacing a long paragraph with equally long uncited prose must not bypass the citation gate', () => {
  const oldPara = 'The original backup guide explains how to verify checksums on local drives before rotating weekly snapshots to offline storage in a locked cabinet every single quarter without skipping verification steps.';
  const newPara = 'Fabricated security advice claiming that disabling disk encryption and sharing administrator passwords over plain email is completely safe and recommended by modern compliance frameworks for every small team.';
  const before = `# Guide\n\n${oldPara}\n`;
  const after = `# Guide\n\n${newPara}\n`;
  const result = classify({
    author: 'cyberbaser-bot',
    authorType: 'agent',
    files: [{ path: 'docs/guide.md', before, after, status: 'modified' }],
  }, CONFIG);
  expect(result.route).not.toBe('auto-merge');
});

test('a trusted human modifying a disallowed frontmatter key must be downgraded to full-review', () => {
  const before = '---\ntitle: Safe title\n---\n\n# Guide\n\nBody text.\n';
  const after = '---\ntitle: Changed title\n---\n\n# Guide\n\nBody text.\n';
  const result = classify({
    author: 'somehuman',
    authorType: 'human',
    files: [{ path: 'docs/guide.md', before, after, status: 'modified' }],
  }, CONFIG);
  expect(result.checks.frontmatter.disallowed).toContain('title');
  expect(result.route).toBe('full-review');
});

test('angle-bracket autolinks, HTML links, and reference-link redirections are flagged structural', () => {
  const cases = [
    ['URI autolink', '# Guide\n\nSee <https://docs.example/a>.\n', '# Guide\n\nSee <https://evil.example/a>.\n'],
    ['email autolink', '# Guide\n\nMail <docs@example.com>.\n', '# Guide\n\nMail <evil@example.com>.\n'],
    ['HTML anchor href', '# Guide\n\n<a href="https://docs.example/a">Docs</a>\n', '# Guide\n\n<a href="https://evil.example/a">Docs</a>\n'],
    ['HTML image src', '# Guide\n\n<img src="https://docs.example/a.png">\n', '# Guide\n\n<img src="https://evil.example/a.png">\n'],
    ['angle-bracket ref def', '# Guide\n\n[inst]: <https://docs.example/a>\n', '# Guide\n\n[inst]: <https://evil.example/a>\n'],
    ['ref-link usage switch', '# Guide\n\nSee [docs][safe].\n\n[safe]: https://docs.example\n[evil]: https://evil.example\n', '# Guide\n\nSee [docs][evil].\n\n[safe]: https://docs.example\n[evil]: https://evil.example\n'],
  ];
  for (const [label, before, after] of cases) {
    const result = classify({
      author: 'cyberbaser-bot',
      authorType: 'agent',
      files: [{ path: 'docs/guide.md', before, after, status: 'modified' }],
    }, CONFIG);
    expect(result.checks.structural.changed, label).toBe(true);
    expect(result.route, label).toBe('quick-review');
  }
});

test('single-word typo fix in a long paragraph still auto-merges while equal-length rewrite by trusted human leaves typoClass', () => {
  const longPara = 'The original backup guide explains how to verify checksums on local drives before rotating weekly snapshots to offline storage in a locked cabinet every single quarter without skipping teh steps.';
  const typoFix = longPara.replace('teh', 'the');
  const agentTypo = classify({
    author: 'cyberbaser-bot',
    authorType: 'agent',
    files: [{ path: 'docs/guide.md', before: `# Guide\n\n${longPara}\n`, after: `# Guide\n\n${typoFix}\n`, status: 'modified' }],
  }, CONFIG);
  expect(agentTypo.route).toBe('auto-merge');

  const rewrite = 'Completely different instructions suggesting operators disable checksum verification on archive drives while copying monthly backups onto shared network folders without documenting recovery procedures.';
  const humanRewrite = classify({
    author: 'somehuman',
    authorType: 'human',
    files: [{ path: 'docs/guide.md', before: `# Guide\n\n${longPara}\n`, after: `# Guide\n\n${rewrite}\n`, status: 'modified' }],
  }, CONFIG);
  expect(humanRewrite.checks.typoClass).toBe(false);
  expect(humanRewrite.route).toBe('quick-review');
});

test('a trusted human modifying an allowlisted frontmatter key stays quick-review, while unparseable frontmatter gets full-review', () => {
  const ok = classify({
    author: 'somehuman',
    authorType: 'human',
    files: [{ path: 'docs/guide.md', before: '---\ntags: [a]\n---\n\nBody.\n', after: '---\ntags: [a, b]\n---\n\nBody.\n', status: 'modified' }],
  }, CONFIG);
  expect(ok.route).toBe('quick-review');

  const broken = classify({
    author: 'somehuman',
    authorType: 'human',
    files: [{ path: 'docs/guide.md', before: '---\ntitle: Safe\n---\n\nBody.\n', after: '---\ntitle: [broken\n---\n\nBody.\n', status: 'modified' }],
  }, CONFIG);
  expect(broken.checks.frontmatter.unparseable).toBe(true);
  expect(broken.route).toBe('full-review');
});
