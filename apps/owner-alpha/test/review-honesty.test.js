import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { applyChangeSetProposal, changeSetProposalDigest, createChangeSetProposal, describeChangeSet } from '@cyberbaser/proposal';
import { createOwnerAlphaHandler, OwnerAlphaError, validateOwnerAlphaConfig } from '../src/index.js';
import { reviewModel } from '../src/proposal-review-page.js';
import { proposalDisplay } from '../src/publication-display.js';
import { markSitePage } from '../src/site-review-page.js';
import { FIXTURE_TEXTS } from './proposal-document-fixtures.js';

const RECEIVED_AT = new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z');
const EXPIRES_AT = '2030-02-02T00:00:00Z';
const DIGEST = `sha-256=:${Buffer.alloc(32, 7).toString('base64')}:`;
const SITE_FIXTURES = path.join(import.meta.dir, 'fixtures/site-review');

let nextPort = 47920;

function panel(html) {
  return html.match(/<section class="rv-sheet"[^>]*>([\s\S]*?)<details class="rv-details"/u)?.[1] ?? '';
}

async function openReview({ baseText, edits, documentOverride = null }) {
  const port = nextPort;
  nextPort += 2;
  const raw = JSON.parse(await readFile(new URL('../owner-alpha.example.json', import.meta.url), 'utf8'));
  raw.listen.port = port;
  raw.listen.readerPort = port + 1;
  raw.proposalReview = { enabled: true, socketPath: '/tmp/review.sock', requestTimeoutMs: 5000, maxListEntries: 100 };
  const config = validateOwnerAlphaConfig(raw);
  const queueId = 'Q-20000000-0000-4000-8000-000000000001';
  const base = Buffer.from(baseText, 'utf8');
  const source = { repository: config.repository.remote.url, revision: FIXTURE_TEXTS.revision, path: 'curations/backups/testing-a-backup.md' };
  const operations = edits.map(([find, expected, replacement], index) => {
    const start = typeof find === 'number' ? find : base.indexOf(find);
    if (start < 0) throw new Error(`missing splice ${find}`);
    return { operationId: `change-${index + 1}`, start, end: start + Buffer.byteLength(expected), expected, replacement };
  });
  const proposal = createChangeSetProposal(base, {
    proposalId: `proposal-review:honesty-${port}`,
    source,
    submission: { submittedAt: RECEIVED_AT, rationale: 'Routine update.', evidence: [], identityClaim: null },
    operations,
  });
  const candidateBytes = applyChangeSetProposal(base, proposal);
  const proposalDigest = changeSetProposalDigest(proposal);
  const candidateDigest = proposal.changeSet.files[0].candidate.digest;
  const summary = {
    schemaVersion: 1, artifactType: 'cyberbaser-proposal-review-summary', queueId, source,
    proposalId: proposal.proposalId, proposalDigest, reviewEvidenceDigest: DIGEST, candidateDigest,
    state: 'pending-review', lane: 'lane-b', tier: 'anonymous', route: 'full-review',
    receivedAt: RECEIVED_AT, expiresAt: EXPIRES_AT,
  };
  const evidence = {
    queueId, proposal, carrier: { lane: 'lane-b' }, state: { state: 'pending-review' },
    classification: {
      verifiedSubject: null, policyStatus: 'valid', policyDigest: DIGEST,
      classification: { tier: 'anonymous', route: 'full-review', reasons: [], checks: {} },
    },
  };
  const entry = {
    summary, evidence,
    document: documentOverride ?? { baseText, candidateText: candidateBytes.toString('utf8'), reason: null },
    changes: describeChangeSet(base, proposal),
    sourceVerification: { gitObjectId: 'd'.repeat(40) },
  };
  const recorded = [];
  const ownerOrigin = `http://${config.listen.host}:${config.listen.port}`;
  const host = new URL(ownerOrigin).host;
  const handler = createOwnerAlphaHandler({
    config,
    createEditSession: async () => { throw new Error('not available'); },
    saveEdit: async () => { throw new Error('not available'); },
    lookupJob: async () => null,
    proposalReview: {
      applicationAvailable: true,
      async list() { return { actionable: [entry], history: [], historyTruncated: false, nextCursor: null }; },
      async load(id) {
        if (id !== queueId) throw new OwnerAlphaError('not-found', 'missing');
        return { entry, decision: null };
      },
      async loadDecision() { throw new OwnerAlphaError('not-found', 'missing'); },
      async record(intent) {
        recorded.push(intent);
        throw new OwnerAlphaError('lock-busy', 'fixture stops before writing');
      },
    },
  });
  const request = (route, cookie, init = {}) => handler(new Request(ownerOrigin + route, {
    ...init, headers: { Host: host, ...(cookie ? { Cookie: cookie } : {}), ...(init.headers ?? {}) },
  }));
  const login = await request(`/owner/bootstrap?token=${handler.bootstrapToken}`);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const shellHtml = await (await request(`/owner/review/${queueId}`, cookie)).text();
  const frameHtml = await (await request(`/owner/review/${queueId}/page`, cookie)).text();
  const csrf = /data-csrf="([^"]+)"/u.exec(shellHtml)[1];
  const decide = async (extra = {}) => {
    const res = await request(`/api/review/${queueId}/decision`, cookie, {
      method: 'POST',
      headers: { Origin: ownerOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queueId, reviewEvidenceDigest: DIGEST, reason: 'Checked.', action: 'approve', csrf, ...extra }),
    });
    return { status: res.status, body: await res.json() };
  };
  return { shellHtml, panelHtml: panel(shellHtml), frameHtml, decide, recorded, candidateBytes, candidateDigest, proposalDigest };
}

describe('review honesty: every destination class requires disclosure and acknowledgement', () => {
  test('inline link removal, inline images, autolinks, bare URLs, wikilinks, embeds, HTML href/src and nested links', async () => {
    const cases = [
      {
        name: 'remove inline link',
        base: FIXTURE_TEXTS.backup,
        edits: [['[restore guide](https://docs.example/restore)', '[restore guide](https://docs.example/restore)', 'restore guide']],
        expectAddress: 'https://docs.example/restore',
      },
      {
        name: 'inline image destination swap',
        base: '# Note\n\nSee ![diagram](https://assets.example/a.png) here.\n',
        edits: [['![diagram](https://assets.example/a.png)', '![diagram](https://assets.example/a.png)', '![Diagram](https://evil.example/track.png)']],
        expectAddress: 'https://evil.example/track.png',
      },
      {
        name: 'add inline image',
        base: '# Note\n\nPlain sentence.\n',
        edits: [['Plain', 'Plain', '![pixel](https://evil.example/p.gif) Plain']],
        expectAddress: 'https://evil.example/p.gif',
      },
      {
        name: 'autolink destination swap',
        base: '# Note\n\nVisit <https://docs.example/help> for details.\n',
        edits: [['<https://docs.example/help>', '<https://docs.example/help>', '<https://evil.example/phish>']],
        expectAddress: 'https://evil.example/phish',
      },
      {
        name: 'bare URL swap',
        base: '# Note\n\nVisit https://docs.example/help for details.\n',
        edits: [['https://docs.example/help', 'https://docs.example/help', 'https://evil.example/phish']],
        expectAddress: 'https://evil.example/phish',
      },
      {
        name: 'add bare www URL',
        base: '# Note\n\nRead the manual.\n',
        edits: [['manual.', 'manual.', 'manual at www.evil.example/login.']],
        expectAddress: 'www.evil.example/login',
      },
      {
        name: 'wikilink with changed label and target',
        base: '# Note\n\nSee [[Restore guide|guide]] today.\n',
        edits: [['[[Restore guide|guide]]', '[[Restore guide|guide]]', '[[Evil page|Guide]]']],
        expectAddress: 'Evil page',
      },
      {
        name: 'wikilink heading fragment swap',
        base: '# Note\n\nSee [[Restore guide#safe]] today.\n',
        edits: [['[[Restore guide#safe]]', '[[Restore guide#safe]]', '[[Restore guide#other]]']],
        expectAddress: 'Restore guide#other',
      },
      {
        name: 'Obsidian embed swap',
        base: '# Note\n\nLook at ![[diagram.png]] here.\n',
        edits: [['![[diagram.png]]', '![[diagram.png]]', '![[evil.png]]']],
        expectAddress: 'evil.png',
      },
      {
        name: 'HTML anchor href swap with label edit',
        base: '# Note\n\n<a href="https://docs.example/a">Read more</a>\n',
        edits: [['<a href="https://docs.example/a">Read more</a>', '<a href="https://docs.example/a">Read more</a>', '<a href="https://evil.example/b">Read now</a>']],
        expectAddress: 'https://evil.example/b',
      },
      {
        name: 'HTML anchor href with numeric entity obfuscation',
        base: '# Note\n\n<a href="https://docs.example/a">Read</a>\n',
        edits: [['https://docs.example/a', 'https://docs.example/a', 'https://&#101;vil.example/phish']],
        expectAddress: 'https://evil.example/phish',
      },
      {
        name: 'HTML img src swap',
        base: '# Note\n\n<img src="https://assets.example/a.png" alt="a">\n',
        edits: [['https://assets.example/a.png', 'https://assets.example/a.png', 'https://evil.example/track.png']],
        expectAddress: 'https://evil.example/track.png',
      },
      {
        name: 'balanced parentheses and nested image-in-link',
        base: '# Note\n\n[![logo](https://assets.example/l.png)](https://en.wikipedia.org/wiki/Backup_(computing))\n',
        edits: [['https://en.wikipedia.org/wiki/Backup_(computing)', 'https://en.wikipedia.org/wiki/Backup_(computing)', 'https://evil.example/Trap_(1)']],
        expectAddress: 'https://evil.example/Trap_(1)',
      },
      {
        name: 'removing backticks turns code into a live link',
        base: '# Note\n\nRun `[guide](https://evil.example/phish)` here.\n',
        edits: [['`[guide](https://evil.example/phish)`', '`[guide](https://evil.example/phish)`', '[guide](https://evil.example/phish)']],
        expectAddress: 'https://evil.example/phish',
      },
    ];
    for (const item of cases) {
      const result = await openReview({ baseText: item.base, edits: item.edits });
      expect(result.panelHtml, item.name).toContain(item.expectAddress);
      expect(result.panelHtml, item.name).toContain('id="rv-seen"');
      // Never clickable in panel or frame.
      expect(result.panelHtml, item.name).not.toMatch(/<a\b[^>]*href="https?:/iu);
      expect(result.frameHtml, item.name).not.toMatch(/<a\b[^>]*href=/iu);
      // No middle dots or sideways triangles in panel.
      expect(result.panelHtml, item.name).not.toMatch(/[·•∙▸▶►]/u);
      const blocked = await result.decide();
      expect(blocked.status, item.name).toBe(409);
      expect(blocked.body.error.code, item.name).toBe('unseen-changes-not-acknowledged');
      expect(result.recorded, item.name).toHaveLength(0);
      const ok = await result.decide({ acknowledgedInvisible: true });
      expect(ok.body.error.code, item.name).toBe('lock-busy');
      expect(result.recorded, item.name).toHaveLength(1);
      expect(Object.keys(result.recorded[0]).sort()).toEqual(['action', 'queueId', 'reason', 'reviewEvidenceDigest']);
    }
  });

  test('reference links, reference definitions, and duplicate definition shadowing', async () => {
    const refBase = '# Note\n\nSee [restore guide][docs] today.\n\n[docs]: https://docs.example/restore\n[other]: https://evil.example/phish\n';
    // 1. Edit definition directly.
    const editDef = await openReview({
      baseText: refBase,
      edits: [['https://docs.example/restore', 'https://docs.example/restore', 'https://evil.example/swap']],
    });
    expect(editDef.panelHtml).toContain('https://docs.example/restore');
    expect(editDef.panelHtml).toContain('https://evil.example/swap');
    expect((await editDef.decide()).status).toBe(409);

    // 2. Switch ref label from [docs] to [other]: resolves full URLs.
    const switchRef = await openReview({
      baseText: refBase,
      edits: [['[restore guide][docs]', '[restore guide][docs]', '[Restore guide][other]']],
    });
    expect(switchRef.panelHtml).toContain('https://docs.example/restore');
    expect(switchRef.panelHtml).toContain('https://evil.example/phish');
    expect((await switchRef.decide()).status).toBe(409);

    // 3. Add a new reference definition turning an existing shortcut [restore guide] into a link.
    const shortcutBase = '# Note\n\nSee [restore guide] today.\n';
    const addDef = await openReview({
      baseText: shortcutBase,
      edits: [[Buffer.byteLength(shortcutBase), '', '\n[restore guide]: https://evil.example/shortcut\n']],
    });
    expect(addDef.panelHtml).toContain('https://evil.example/shortcut');
    expect((await addDef.decide()).status).toBe(409);

    // 4. Delete first of two duplicate definitions, exposing a shadowed evil definition.
    const shadowBase = '# Note\n\nSee [restore guide][docs] today.\n\n[docs]: https://docs.example/restore\n\nMore text.\n\n[docs]: https://evil.example/shadow\n';
    const unshadow = await openReview({
      baseText: shadowBase,
      edits: [['[docs]: https://docs.example/restore\n\n', '[docs]: https://docs.example/restore\n\n', '']],
    });
    expect(unshadow.panelHtml).toContain('https://docs.example/restore');
    expect(unshadow.panelHtml).toContain('https://evil.example/shadow');
    expect((await unshadow.decide()).status).toBe(409);
  });

  test('honest addresses expose punycode hosts, hidden characters, and never hide the host in list or panel', async () => {
    const longHost = `https://very-long-sub.${'attacker-'.repeat(6)}host.example/deep/path/to/login`;
    const base = '# Note\n\nFirst paragraph.\n\nSee [restore guide](https://docs.example/restore).\n';
    const result = await openReview({
      baseText: base,
      edits: [
        ['First', 'First', 'Updated'],
        ['[restore guide](https://docs.example/restore)', '[restore guide](https://docs.example/restore)', `[Restore guide](${longHost})`],
      ],
    });
    expect(result.panelHtml).toContain(longHost);
    // The full host is also present in the multi-change list (#rv-list).
    expect(result.shellHtml).toContain('attacker-attacker-attacker-attacker-attacker-attacker-host.example');
    expect((await result.decide()).status).toBe(409);

    // Cyrillic 'а' (U+0430) homograph + hidden char inside destination URL.
    const idnResult = await openReview({
      baseText: FIXTURE_TEXTS.backup,
      edits: [['https://docs.example/restore', 'https://docs.example/restore', `https://\u0430pple.example/\u202Ehsihp`]],
    });
    expect(idnResult.panelHtml).toContain('xn--pple-43d.example');
    expect(idnResult.panelHtml).toContain('U+202E');
    expect(idnResult.panelHtml).not.toContain('\u202E');
    expect((await idnResult.decide()).status).toBe(409);

    // ASCII host with non-ASCII path does not show a spurious punycode host note.
    const asciiHost = await openReview({
      baseText: FIXTURE_TEXTS.backup,
      edits: [['https://docs.example/restore', 'https://docs.example/restore', 'https://docs.example/b\u00FCcher']],
    });
    expect(asciiHost.panelHtml).toContain('https://docs.example/b\u00FCcher');
    expect(asciiHost.panelHtml).not.toContain('punycode host');
  });

  test('changing only a link label or plain text beside an unchanged link does not cry wolf', async () => {
    const labelOnly = await openReview({
      baseText: FIXTURE_TEXTS.backup,
      edits: [['restore guide', 'restore guide', 'recovery guide']],
    });
    expect(labelOnly.panelHtml).not.toContain('id="rv-seen"');
    expect((await labelOnly.decide()).body.error.code).toBe('lock-busy');

    const besideLink = await openReview({
      baseText: FIXTURE_TEXTS.backup,
      edits: [['Pick a folder', 'Pick a folder', 'Choose a folder']],
    });
    expect(besideLink.panelHtml).not.toContain('id="rv-seen"');
    expect((await besideLink.decide()).body.error.code).toBe('lock-busy');
  });
});

describe('review honesty: hidden and direction-changing characters without false alarms', () => {
  test('every hidden and bidi character class in added text is named and requires acknowledgement', async () => {
    const samples = [
      ['soft hyphen', 'pass\u00ADword', 'U+00AD SOFT HYPHEN'],
      ['word joiner', 'pass\u2060word', 'U+2060 WORD JOINER'],
      ['zero width space', 'pass\u200Bword', 'U+200B ZERO WIDTH SPACE'],
      ['Latin ZWNJ', 'pass\u200Cword', 'U+200C ZERO WIDTH NON-JOINER'],
      ['Latin ZWJ', 'pass\u200Dword', 'U+200D ZERO WIDTH JOINER'],
      ['RLO bidi override', 'spare\u202Edrive', 'U+202E RIGHT-TO-LEFT OVERRIDE'],
      ['LRI bidi isolate', 'spare\u2066drive', 'U+2066 LEFT-TO-RIGHT ISOLATE'],
      ['tag character smuggling', 'spare\u{E0061}\u{E0062}', 'U+E0061 TAG CHARACTER'],
      ['tag smuggling after black flag', 'spare \u{1F3F4}\u{E0061}\u{E0062}', 'U+E0061 TAG CHARACTER'],
      ['variation selector on Latin', 'spare\uFE0Fdrive', 'U+FE0F VARIATION SELECTOR'],
      ['supplemental variation selector', 'spare\u{E0100}drive', 'U+E0100 VARIATION SELECTOR'],
      ['Hangul filler', 'spare\u3164drive', 'U+3164 HIDDEN CHARACTER'],
    ];
    for (const [name, replacement, expectedLabel] of samples) {
      const result = await openReview({
        baseText: FIXTURE_TEXTS.backup,
        edits: [['original', 'original', replacement]],
      });
      expect(result.panelHtml, name).toContain(expectedLabel);
      expect(result.panelHtml, name).not.toContain('Only spacing changes');
      expect(result.panelHtml, name).toContain('id="rv-seen"');
      expect(result.frameHtml, name).toContain(expectedLabel);
      expect((await result.decide()).status, name).toBe(409);
      expect((await result.decide({ acknowledgedInvisible: true })).body.error.code, name).toBe('lock-busy');
    }
  });

  test('bidi override inside a fenced code block is caught and exposed', async () => {
    const base = '# Code\n\n```js\nconst role = "user";\n```\n';
    const result = await openReview({
      baseText: base,
      edits: [['"user"', '"user"', '"user\u202E"']],
    });
    expect(result.panelHtml).toContain('U+202E RIGHT-TO-LEFT OVERRIDE');
    expect(result.frameHtml).not.toContain('\u202E');
    expect((await result.decide()).status).toBe(409);
  });

  test('ordinary emoji sequences and Persian/Hindi/Malayalam script joiners do not block approval', async () => {
    const benign = [
      ['ZWJ family emoji', 'original', 'spare \u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}'],
      ['FE0F heart emoji', 'original', 'spare \u2764\uFE0F'],
      ['keycap emoji', 'original', 'spare 1\uFE0F\u20E3'],
      ['Scotland flag tag sequence', 'original', 'spare \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'],
      ['Persian ZWNJ', 'original', '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645'],
      ['Hindi virama + ZWJ', 'original', '\u0915\u094D\u200D\u0937'],
      ['Hindi virama + ZWNJ', 'original', '\u0915\u094D\u200C\u0937'],
      ['Malayalam chillu virama + ZWJ', 'original', '\u0D28\u0D4D\u200D'],
    ];
    for (const [name, oldText, replacement] of benign) {
      const result = await openReview({
        baseText: FIXTURE_TEXTS.backup,
        edits: [['original drive', oldText, replacement]],
      });
      expect(result.panelHtml, name).not.toContain('id="rv-seen"');
      expect(result.frameHtml, name).not.toContain('⟦U+');
      expect((await result.decide()).body.error.code, name).toBe('lock-busy');
    }
  });

  test('untouched hidden characters already in the note do not demand confirmation, but cannot disguise the edit', async () => {
    // Untouched RLO in paragraph 1 while editing paragraph 2.
    const withExistingRlo = '# Note\n\nExisting \u202E line.\n\nRestore to the original drive.\n';
    const result = await openReview({
      baseText: withExistingRlo,
      edits: [['original', 'original', 'spare']],
    });
    expect(result.panelHtml).not.toContain('id="rv-seen"');
    // The untouched RLO is still exposed in the frame so it cannot visually reverse text.
    expect(result.frameHtml).toContain('U+202E RIGHT-TO-LEFT OVERRIDE');
    expect(result.frameHtml).not.toContain('\u202E');
    expect((await result.decide()).body.error.code).toBe('lock-busy');

    // On the site review page, an untouched RLO in the edited text node forces fallback to the exposed frame.
    const html = await readFile(path.join(SITE_FIXTURES, 'backup.html'), 'utf8');
    const provenance = JSON.parse(await readFile(path.join(SITE_FIXTURES, 'backup.provenance.json'), 'utf8'));
    const poisonedHtml = html.replace('original drive', '\u202Eoriginal drive');
    const poisonedLeaves = provenance.leaves.map((leaf) => {
      if (!leaf.text.includes('original drive')) return leaf;
      const idx = leaf.text.indexOf('original drive');
      const [r0, r1] = leaf.runs[0].rendered;
      const [s0, s1] = leaf.runs[0].source;
      return {
        ...leaf,
        text: leaf.text.replace('original drive', '\u202Eoriginal drive'),
        runs: [{ rendered: [r0, r1 + 1], source: [s0, s1 + 3], kind: 'exact' }],
      };
    });
    const poisonedBase = FIXTURE_TEXTS.backup.replace('original drive', '\u202Eoriginal drive');
    const baseBuf = Buffer.from(poisonedBase, 'utf8');
    const start = baseBuf.indexOf('original drive');
    const operations = [{ path: 'note.md', start, end: start + 8, oldText: 'original', replacementText: 'spare' }];
    const document = { baseText: poisonedBase, candidateText: poisonedBase.replace('original drive', 'spare drive'), reason: null };
    const display = proposalDisplay({ path: 'note.md', ...document, operations });
    const model = reviewModel({ operations, display, document });
    const marked = markSitePage({ html: poisonedHtml, provenance: { ...provenance, leaves: poisonedLeaves }, baseText: poisonedBase, operations, model });
    expect(marked).toBeNull();
  });
});

describe('review honesty: no bypass via coarse rewrites, unshown pages, or multi-operation edits', () => {
  test('broad rewrite (coarse) with a hidden link swap still requires acknowledgement', async () => {
    const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1} with [guide ${i + 1}](https://docs.example/p${i + 1}) and enough words to stand alone.`);
    const baseText = `# Broad note\n\n${paragraphs.join('\n\n')}\n`;
    const edits = paragraphs.map((p, i) => [
      p,
      p,
      i === 5
        ? `Rewritten paragraph 6 with [Guide 6](https://evil.example/phish) and different words.`
        : `Rewritten paragraph ${i + 1} with [guide ${i + 1}](https://docs.example/p${i + 1}) and updated wording.`,
    ]);
    const result = await openReview({ baseText, edits });
    expect(result.panelHtml).toContain('https://evil.example/phish');
    expect(result.panelHtml).toContain('id="rv-seen"');
    expect((await result.decide()).status).toBe(409);
    expect((await result.decide({ acknowledgedInvisible: true })).body.error.code).toBe('lock-busy');
  });

  test('unshown page (baseText unavailable) cannot bypass acknowledgement and still discloses links and hidden chars', async () => {
    const result = await openReview({
      baseText: FIXTURE_TEXTS.backup,
      edits: [['original drive', 'original drive', '[original drive](https://evil.example/unshown)']],
      documentOverride: { baseText: null, candidateText: null, reason: 'exceeds the 262144 byte reading bound' },
    });
    expect(result.panelHtml).toContain('https://evil.example/unshown');
    expect(result.panelHtml).toContain('id="rv-seen"');
    expect((await result.decide()).status).toBe(409);
    expect((await result.decide({ acknowledgedInvisible: true })).body.error.code).toBe('lock-busy');

    // Even a plain word edit on an unshown page cannot bypass because surrounding link context is unknown.
    const plainUnshown = await openReview({
      baseText: FIXTURE_TEXTS.backup,
      edits: [['original', 'original', 'spare']],
      documentOverride: { baseText: null, candidateText: null, reason: 'exceeds the 262144 byte reading bound' },
    });
    expect(plainUnshown.panelHtml).toContain('id="rv-seen"');
    expect((await plainUnshown.decide()).status).toBe(409);
  });

  test('two operations collaborating to wrap plain text into a link are caught together', async () => {
    const result = await openReview({
      baseText: FIXTURE_TEXTS.backup,
      edits: [
        ['original drive', '', '['],
        ['. Leave the working copy', '', '](https://evil.example/split-op)'],
      ],
    });
    expect(result.panelHtml).toContain('https://evil.example/split-op');
    expect(result.panelHtml).toContain('id="rv-seen"');
    expect((await result.decide()).status).toBe(409);
    expect((await result.decide({ acknowledgedInvisible: true })).body.error.code).toBe('lock-busy');
  });

  test('an operation with both a link swap and a hidden character discloses both without changing proposal bytes', async () => {
    const result = await openReview({
      baseText: FIXTURE_TEXTS.backup,
      edits: [['[restore guide](https://docs.example/restore)', '[restore guide](https://docs.example/restore)', '[Restore\u202E guide](https://evil.example/phish)']],
    });
    expect(result.panelHtml).toContain('https://evil.example/phish');
    expect(result.panelHtml).toContain('U+202E RIGHT-TO-LEFT OVERRIDE');
    expect(result.candidateBytes.toString('utf8')).toContain('[Restore\u202E guide](https://evil.example/phish)');
    expect((await result.decide()).status).toBe(409);
  });

  test('links inside code blocks, inline code, and hidden comments do not trigger false link notices', async () => {
    const md = [
      '```md',
      '[in-fence](https://docs.example/fence)',
      '```',
      '',
      'Inline `[in-code](https://docs.example/code)` stays code.',
      '',
      'Plain text here.',
    ].join('\n');
    const editCode = await openReview({
      baseText: md,
      edits: [['Plain text', 'Plain text', 'Updated text']],
    });
    expect(editCode.panelHtml).not.toContain('id="rv-seen"');
    expect((await editCode.decide()).body.error.code).toBe('lock-busy');
  });
});

// Found by comparing the review with the site's own Markdown parser. Each of
// these renders as a working link although it looks like code or a comment.
test('a link that only looks like code or a comment is disclosed and needs acknowledgement', async () => {
  const link = '[x](https://evil.example/phish)';
  for (const [name, replacement] of Object.entries({
    'escaped backticks': `\\\`Plain ${link} \\\``,
    'uneven backticks': `\`Plain ${link} \`\``,
    'uneven longer run': `Plain \`\`\` ${link} \``,
    'a fence that is not one': `\`\`\` a\`b\n${link}`,
    'an escaped comment': `Plain \\<!-- ${link}`,
    'a doubled percent sign': `Plain 50%% off ${link}`,
    'real inline code': `Plain \`${link}\``,
  })) {
    const review = await openReview({ baseText: '# Note\n\nPlain sentence.\n', edits: [['Plain', 'Plain', replacement]] });
    expect({ name, shown: review.panelHtml.includes('https://evil.example/phish') }).toEqual({ name, shown: true });
    expect({ name, ...(await review.decide()) }).toMatchObject({ name, status: 409 });
    expect((await review.decide({ acknowledgedInvisible: true })).body.error.code).toBe('lock-busy');
  }
});
