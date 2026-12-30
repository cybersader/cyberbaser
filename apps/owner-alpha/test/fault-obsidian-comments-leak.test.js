import { afterEach, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RENDERER_DIR = path.join(PROJECT_ROOT, 'renderers/quartz-cyberbase');
const SEED_DIR = process.env.QUARTZ_SEED_DIR
  || path.join(PROJECT_ROOT, '.workspace/suggestions-rehearsal-renderer');
// These build a real site. Without a renderer copy they skip; the site starter
// workflow provides one, and a QUARTZ_SEED_DIR that is wrong fails instead.
const rendererTest = test.skipIf(!process.env.QUARTZ_SEED_DIR && !existsSync(SEED_DIR));

const cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

rendererTest('Obsidian comments after code containing %% and unclosed comments at EOF do not leak into public output', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-fault-obsidian-comments-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));

  const contentDir = path.join(root, 'content');
  const quartzDir = path.join(root, 'quartz');
  const publicDir = path.join(root, 'public');

  await mkdir(path.join(contentDir, 'pub'), { recursive: true });
  await writeFile(path.join(contentDir, 'index.md'), '---\ntitle: Home\n---\nHome page.\n');
  await writeFile(path.join(contentDir, 'pub/comments.md'), [
    '---',
    'title: Batch Notes',
    '---',
    'Run `for %%i in (*.txt) do echo %i` in a batch script.',
    '',
    'Visible middle paragraph.',
    '',
    '%% SECRET_OBSIDIAN_COMMENT_AFTER_CODE %%',
    '',
    'Closing paragraph.',
    '',
    '%% UNCLOSED_OBSIDIAN_SECRET',
    '',
  ].join('\n'));

  const env = { ...process.env, QUARTZ_OFFLINE: '1', QUARTZ_SEED_DIR: SEED_DIR };
  await exec(path.join(RENDERER_DIR, 'setup.sh'), [quartzDir], { env, timeout: 120_000 });
  await exec(path.join(RENDERER_DIR, 'build.sh'), [contentDir, quartzDir], {
    env: { ...env, OUTPUT_DIR: publicDir, CYBERBASER_EDIT_LINK_MODE: 'public' },
    timeout: 120_000,
  });

  const html = await readFile(path.join(publicDir, 'pub/comments.html'), 'utf8');
  const contentIndex = await readFile(path.join(publicDir, 'static/contentIndex.json'), 'utf8');
  const rss = await readFile(path.join(publicDir, 'index.xml'), 'utf8');

  expect({
    htmlHasVisibleText: html.includes('Visible middle paragraph.'),
    htmlLeaksAfterCode: html.includes('SECRET_OBSIDIAN_COMMENT_AFTER_CODE'),
    htmlLeaksUnclosed: html.includes('UNCLOSED_OBSIDIAN_SECRET'),
    indexLeaksAfterCode: contentIndex.includes('SECRET_OBSIDIAN_COMMENT_AFTER_CODE'),
    indexLeaksUnclosed: contentIndex.includes('UNCLOSED_OBSIDIAN_SECRET'),
    rssLeaksAfterCode: rss.includes('SECRET_OBSIDIAN_COMMENT_AFTER_CODE'),
    rssLeaksUnclosed: rss.includes('UNCLOSED_OBSIDIAN_SECRET'),
  }).toEqual({
    htmlHasVisibleText: true,
    htmlLeaksAfterCode: false,
    htmlLeaksUnclosed: false,
    indexLeaksAfterCode: false,
    indexLeaksUnclosed: false,
    rssLeaksAfterCode: false,
    rssLeaksUnclosed: false,
  });
}, 120_000);

rendererTest('fenced code, block comments, descriptions, and transcluded blocks preserve code %% and hide all Obsidian comments', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-fault-comments-full-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));

  const contentDir = path.join(root, 'content');
  const quartzDir = path.join(root, 'quartz');
  const publicDir = path.join(root, 'public');

  await mkdir(path.join(contentDir, 'pub'), { recursive: true });
  await writeFile(path.join(contentDir, 'index.md'), [
    '---',
    'title: Home',
    '---',
    'See [[pub/source]] and embed:',
    '',
    '![[pub/source#^shared-block]]',
    '',
    '![[pub/source#Shared Section]]',
    '',
  ].join('\n'));
  await writeFile(path.join(contentDir, 'pub/source.md'), [
    '---',
    'title: "100%% Safe Title"',
    '---',
    'Inline code `echo %%VAR%%` stays visible. %% SECRET_INLINE_ONE %%',
    '',
    '```bat',
    'for %%i in (*.txt) do echo %%i',
    '```',
    '',
    '~~~sh',
    'printf "%%s\\n" "$1"',
    '~~~',
    '',
    '%% ',
    'SECRET_MULTILINE_BLOCK',
    '```',
    'SECRET_INSIDE_COMMENT_FENCE',
    '```',
    '#secret-comment-tag',
    '%%',
    '',
    '## Shared Section',
    '',
    'Transcluded line with `%%CODE_TOKEN%%` visible. %% SECRET_IN_TRANSCLUDE %% ^shared-block',
    '',
    'Section visible tail. %% SECRET_IN_SECTION %%',
    '',
    '%% SECRET_UNCLOSED_TAIL',
    '',
  ].join('\n'));

  const env = { ...process.env, QUARTZ_OFFLINE: '1', QUARTZ_SEED_DIR: SEED_DIR };
  await exec(path.join(RENDERER_DIR, 'setup.sh'), [quartzDir], { env, timeout: 120_000 });
  await exec(path.join(RENDERER_DIR, 'build.sh'), [contentDir, quartzDir], {
    env: { ...env, OUTPUT_DIR: publicDir, CYBERBASER_EDIT_LINK_MODE: 'public' },
    timeout: 120_000,
  });

  const sourceHtml = await readFile(path.join(publicDir, 'pub/source.html'), 'utf8');
  const indexHtml = await readFile(path.join(publicDir, 'index.html'), 'utf8');
  const contentIndex = await readFile(path.join(publicDir, 'static/contentIndex.json'), 'utf8');
  const rss = await readFile(path.join(publicDir, 'index.xml'), 'utf8');

  // Every code %% stays visible in HTML (syntax highlighting wraps tokens in spans), including inside transcluded blocks.
  const sourcePlain = sourceHtml.replace(/<[^>]+>/g, '');
  expect(sourceHtml.includes('100%% Safe Title')).toBe(true);
  expect(sourcePlain.includes('echo %%VAR%%')).toBe(true);
  expect(sourcePlain.includes('for %%i in (*.txt) do echo %%i')).toBe(true);
  expect(sourcePlain.includes('%%s')).toBe(true);
  expect(indexHtml.includes('%%CODE_TOKEN%%')).toBe(true);
  expect(indexHtml.includes('Section visible tail.')).toBe(true);

  const secrets = [
    'SECRET_INLINE_ONE',
    'SECRET_MULTILINE_BLOCK',
    'SECRET_INSIDE_COMMENT_FENCE',
    'secret-comment-tag',
    'SECRET_IN_TRANSCLUDE',
    'SECRET_IN_SECTION',
    'SECRET_UNCLOSED_TAIL',
  ];
  for (const secret of secrets) {
    expect(sourceHtml.includes(secret), `sourceHtml leaked ${secret}`).toBe(false);
    expect(indexHtml.includes(secret), `indexHtml (transclude) leaked ${secret}`).toBe(false);
    expect(contentIndex.includes(secret), `contentIndex leaked ${secret}`).toBe(false);
    expect(rss.includes(secret), `rss leaked ${secret}`).toBe(false);
  }

  // Meta description on source page must not leak comments.
  const metaDesc = sourceHtml.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? '';
  for (const secret of secrets) {
    expect(metaDesc.includes(secret), `meta description leaked ${secret}`).toBe(false);
  }
}, 120_000);

rendererTest('seeded random Markdown fuzzing agrees with Quartz real remark-parse/remark-gfm parser on code vs comments', async () => {
  const { unified } = await import(path.join(SEED_DIR, 'node_modules/unified/index.js'));
  const { default: remarkParse } = await import(path.join(SEED_DIR, 'node_modules/remark-parse/index.js'));
  const { default: remarkFrontmatter } = await import(path.join(SEED_DIR, 'node_modules/remark-frontmatter/index.js'));
  const { default: remarkGfm } = await import(path.join(SEED_DIR, 'node_modules/remark-gfm/index.js'));
  const { visit } = await import(path.join(SEED_DIR, 'node_modules/unist-util-visit/index.js'));
  const { stripObsidianComments } = await import('../../../renderers/quartz-cyberbase/plugins/obsidianCommentsCore.ts');

  const parser = unified()
    .use(remarkParse)
    .use(remarkFrontmatter, ['yaml', 'toml'])
    .use(remarkGfm);

  const findProtected = (md) => {
    const tree = parser.parse(md);
    const ranges = [];
    visit(tree, (node) => {
      if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'yaml' || node.type === 'toml') {
        const s = node.position?.start?.offset;
        const e = node.position?.end?.offset;
        if (Number.isInteger(s) && Number.isInteger(e) && e > s) ranges.push([s, e]);
      }
    });
    return ranges;
  };

  // Deterministic PRNG (mulberry32) so every failure is reproducible.
  let seed = 0x5eed2026;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];

  for (let trial = 0; trial < 250; trial++) {
    const blocks = [];
    const expectedVisible = [];
    const expectedCode = [];
    const expectedHidden = [];

    if (rand() < 0.5) {
      blocks.push(`---\ntitle: "FM_${trial}_%%_TITLE"\n---`);
    }

    const numBlocks = 3 + Math.floor(rand() * 6);
    let closedWithUnclosedComment = false;
    for (let b = 0; b < numBlocks; b++) {
      const kind = pick([
        'inline-code',
        'multi-backtick-code',
        'backtick-fence',
        'tilde-fence',
        'blockquote-fence',
        'list-fence',
        'indented-code',
        'fake-backtick-info-fence',
        'paragraph-4space-cont',
        'inline-comment',
        'block-comment',
        'comment-with-backtick',
        'gfm-table-code',
        'unclosed-backtick-plus-comment',
      ]);

      const visTok = `VIS_${trial}_${b}`;
      const codeTok = `CODE_%%_${trial}_${b}`;
      const secTok = `SEC_${trial}_${b}`;

      if (kind === 'inline-code') {
        blocks.push(`${visTok} \`${codeTok}\` end`);
        expectedVisible.push(visTok);
        expectedCode.push(codeTok);
      } else if (kind === 'multi-backtick-code') {
        blocks.push(`${visTok} \`\` \`${codeTok}\` \`\` end`);
        expectedVisible.push(visTok);
        expectedCode.push(codeTok);
      } else if (kind === 'backtick-fence') {
        const ticks = pick(['```', '````']);
        const indent = pick(['', ' ', '  ', '   ']);
        blocks.push(`${indent}${ticks}bat\n${indent}echo ${codeTok}\n${indent}${ticks}`);
        expectedCode.push(codeTok);
      } else if (kind === 'tilde-fence') {
        const tildes = pick(['~~~', '~~~~']);
        blocks.push(`${tildes}sh info\`with\`ticks\n${codeTok}\n${tildes}`);
        expectedCode.push(codeTok);
      } else if (kind === 'blockquote-fence') {
        blocks.push(`> \`\`\`\n> ${codeTok}\n> \`\`\`\n> ${visTok} %% ${secTok} %%`);
        expectedCode.push(codeTok);
        expectedVisible.push(visTok);
        expectedHidden.push(secTok);
      } else if (kind === 'list-fence') {
        blocks.push(`- ${visTok}\n\n  \`\`\`\n  ${codeTok}\n  \`\`\`\n- %% ${secTok} %%`);
        expectedVisible.push(visTok);
        expectedCode.push(codeTok);
        expectedHidden.push(secTok);
      } else if (kind === 'indented-code') {
        // CommonMark §5.2: a 4-space indented line immediately following a list
        // item continues that list item as a paragraph; precede with a heading
        // so this fixture is genuinely a CommonMark indented code block.
        blocks.push(`### Indented ${b}\n\n    ${codeTok}`);
        expectedCode.push(codeTok);
      } else if (kind === 'fake-backtick-info-fence') {
        // CommonMark §4.5: backtick fence info string cannot contain backtick -> NOT a code fence!
        blocks.push(`\`\`\`foo\`bar\n%% ${secTok} %%`);
        expectedHidden.push(secTok);
      } else if (kind === 'paragraph-4space-cont') {
        // CommonMark: 4 spaces on line 2 of a paragraph is paragraph text, NOT an indented code block.
        blocks.push(`${visTok}\n    %% ${secTok} %%`);
        expectedVisible.push(visTok);
        expectedHidden.push(secTok);
      } else if (kind === 'inline-comment') {
        blocks.push(`${visTok} %% ${secTok} %% tail`);
        expectedVisible.push(visTok);
        expectedHidden.push(secTok);
      } else if (kind === 'block-comment') {
        blocks.push(`%%\n${secTok}\nline two\n%%`);
        expectedHidden.push(secTok);
      } else if (kind === 'comment-with-backtick') {
        blocks.push(`${visTok} %% ${secTok} \` unmatched %% after`);
        expectedVisible.push(visTok);
        expectedHidden.push(secTok);
      } else if (kind === 'gfm-table-code') {
        blocks.push(`| A | B |\n| --- | --- |\n| \`${codeTok}\` | ${visTok} %% ${secTok} %% |`);
        expectedCode.push(codeTok);
        expectedVisible.push(visTok);
        expectedHidden.push(secTok);
      } else if (kind === 'unclosed-backtick-plus-comment') {
        blocks.push(`${visTok} lone \` backtick and %% ${secTok} %% here`);
        expectedVisible.push(visTok);
        expectedHidden.push(secTok);
      }
    }

    if (rand() < 0.4) {
      const eofSec = `SEC_EOF_${trial}`;
      blocks.push(`%% ${eofSec}\nstill secret after newline`);
      expectedHidden.push(eofSec);
      closedWithUnclosedComment = true;
    }

    const doc = blocks.join('\n\n') + '\n';
    const stripped = stripObsidianComments(doc, findProtected);

    // Parse stripped output with the real parser and verify AST invariants.
    const ast = parser.parse(stripped);
    const codeText = [];
    visit(ast, (node) => {
      if (node.type === 'code' || node.type === 'inlineCode') codeText.push(node.value);
    });
    const joinedCode = codeText.join('\n');

    for (const sec of expectedHidden) {
      expect(stripped.includes(sec), `trial ${trial} leaked ${sec}\nDOC:\n${doc}\nSTRIPPED:\n${stripped}`).toBe(false);
    }
    for (const vis of expectedVisible) {
      expect(stripped.includes(vis), `trial ${trial} dropped visible ${vis}\nDOC:\n${doc}\nSTRIPPED:\n${stripped}`).toBe(true);
    }
    for (const code of expectedCode) {
      expect(joinedCode.includes(code), `trial ${trial} dropped code ${code}\nDOC:\n${doc}\nSTRIPPED:\n${stripped}`).toBe(true);
    }
    if (!closedWithUnclosedComment && expectedHidden.length === 0) {
      // Document with only code %% and no comments must remain byte-identical.
      expect(stripped).toBe(doc);
    }

    // Invariant: in the real parser's AST of the stripped document, no prose text node may contain %%.
    visit(ast, 'text', (node) => {
      expect(node.value.includes('%%'), `trial ${trial} left %% in prose text node: ${JSON.stringify(node.value)}`).toBe(false);
    });
  }

  // Adversarial soup: arbitrary mixes of backticks, tildes, quotes, lists, indents, and %%
  // must NEVER leave %% in any prose text node when parsed by Quartz's real parser.
  const soupTokens = ['`', '``', '```', '~~~', '%% ', ' %%', '%%', '\n', '\n\n', '    ', '> ', '- ', 'foo`bar', 'text', '| ', ' |'];
  for (let trial = 0; trial < 250; trial++) {
    let doc = '';
    const len = 10 + Math.floor(rand() * 25);
    for (let i = 0; i < len; i++) doc += pick(soupTokens);
    const stripped = stripObsidianComments(doc, findProtected);
    const ast = parser.parse(stripped);
    visit(ast, 'text', (node) => {
      expect(
        node.value.includes('%%'),
        `soup trial ${trial} left %% in prose: ${JSON.stringify(node.value)}\nDOC:\n${JSON.stringify(doc)}\nSTRIPPED:\n${JSON.stringify(stripped)}`,
      ).toBe(false);
    });
  }
});
