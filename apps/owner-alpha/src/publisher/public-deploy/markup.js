// A careful minimal HTML and CSS tokenizer for the public leak check
// (leak-check.js). It does not build a tree; it yields what the check needs:
// every attribute with its value decoded as a browser would (character
// references included), the contents of raw-text elements (script, style),
// and every URL a style sheet loads (url(...) and @import), with CSS escapes
// decoded. Text between tags is prose and is never treated as an address.
//
// Unknown named character references inside an attribute are reported, so
// the caller can refuse rather than guess what a browser would decode.

// Named references a URL could be hidden with, plus the common ones. Any
// other named reference inside an attribute is reported as unknown.
const NAMED = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', colon: ':', sol: '/', bsol: '\\', period: '.', lpar: '(',
  rpar: ')', num: '#', percnt: '%', equals: '=', quest: '?', commat: '@', lsqb: '[', rsqb: ']', lbrack: '[', rbrack: ']', Tab: '\t',
  NewLine: '\n', excl: '!', dollar: '$', semi: ';', comma: ',', lowbar: '_', hyphen: '-', dash: '-', ndash: '–', mdash: '—',
  plus: '+', ast: '*', midast: '*', verbar: '|', vert: '|', lcub: '{', rcub: '}', lbrace: '{', rbrace: '}', grave: '`', Hat: '^',
  copy: '©', reg: '®', trade: '™', hellip: '…', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”', middot: '·', bull: '•', times: '×', deg: '°', euro: '€',
});
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);

/** Decode HTML character references. Returns { text, unknown } (unknown: named references not decoded). */
export function decodeReferences(value) {
  const unknown = [];
  const text = value.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);?/gu, (match, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '�';
    }
    if (Object.hasOwn(NAMED, body)) return NAMED[body];
    unknown.push(body);
    return match;
  });
  return { text, unknown };
}

/**
 * Tokenize HTML (or SVG markup). Returns
 * { attributes: [{ tag, name, value, unknownReferences }], rawText: [{ tag, text }], text: string }
 * where `text` is all character data (prose), decoded.
 */
export function tokenizeHtml(source) {
  const attributes = [];
  const rawText = [];
  const prose = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const lt = source.indexOf('<', i);
    if (lt < 0) { prose.push(source.slice(i)); break; }
    prose.push(source.slice(i, lt));
    i = lt;
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', i)) {
      const end = source.indexOf(']]>', i + 9);
      prose.push(source.slice(i + 9, end < 0 ? n : end));
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (source[i + 1] === '!' || source[i + 1] === '?') {
      const end = source.indexOf('>', i + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const closing = source[i + 1] === '/';
    let j = i + (closing ? 2 : 1);
    if (!/[A-Za-z]/u.test(source[j] ?? '')) { prose.push('<'); i += 1; continue; }
    const nameStart = j;
    while (j < n && !/[\s/>]/u.test(source[j])) j += 1;
    const tag = source.slice(nameStart, j).toLowerCase();
    // Attributes, as the HTML attribute-name and value states read them.
    for (;;) {
      while (j < n && /[\s/]/u.test(source[j])) j += 1;
      if (j >= n || source[j] === '>') break;
      const attrStart = j;
      while (j < n && !/[\s/>=]/u.test(source[j])) j += 1;
      if (j === attrStart) j += 1;
      const name = source.slice(attrStart, j).toLowerCase();
      while (j < n && /\s/u.test(source[j])) j += 1;
      let raw = null;
      if (source[j] === '=') {
        j += 1;
        while (j < n && /\s/u.test(source[j])) j += 1;
        const quote = source[j];
        if (quote === '"' || quote === "'") {
          const end = source.indexOf(quote, j + 1);
          raw = source.slice(j + 1, end < 0 ? n : end);
          j = end < 0 ? n : end + 1;
        } else {
          const start = j;
          while (j < n && !/[\s>]/u.test(source[j])) j += 1;
          raw = source.slice(start, j);
        }
      }
      if (!closing && name) {
        const decoded = decodeReferences(raw ?? '');
        attributes.push({ tag, name, value: decoded.text, unknownReferences: decoded.unknown });
      }
    }
    i = j + 1;
    if (!closing && RAW_TEXT.has(tag)) {
      const end = source.toLowerCase().indexOf(`</${tag}`, i);
      const body = source.slice(i, end < 0 ? n : end);
      if (tag === 'script' || tag === 'style') rawText.push({ tag, text: body });
      else prose.push(body);
      i = end < 0 ? n : end;
    }
  }
  return { attributes, rawText, text: decodeReferences(prose.join('')).text };
}

function decodeCssEscapes(value) {
  return value.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/gsu, (match, hex, char) => {
    if (hex !== undefined) { const code = parseInt(hex, 16); return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '�'; }
    return char === '\n' ? '' : char;
  });
}

/** Every URL a style sheet (or style attribute) loads: url(...), image-set strings and @import, escapes decoded. */
export function cssUrls(source) {
  const css = source.replace(/\/\*[\s\S]*?\*\//gu, ' ');
  const urls = [];
  const string = /"((?:[^"\\\n]|\\[\s\S])*)"|'((?:[^'\\\n]|\\[\s\S])*)'/u;
  for (const match of css.matchAll(/(?:u|\\0*75\s?|\\u)(?:r|\\0*72\s?|\\r)(?:l|\\0*6c\s?|\\l)\(\s*("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|(?:[^)\\\s]|\\[\s\S])*)\s*\)/giu)) {
    const inner = match[1];
    const quoted = string.exec(inner);
    urls.push(decodeCssEscapes(quoted ? (quoted[1] ?? quoted[2]) : inner));
  }
  for (const match of css.matchAll(/@import\s+("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')/giu)) {
    urls.push(decodeCssEscapes(match[1].slice(1, -1)));
  }
  // image-set("a.png" 1x) and src() take plain strings too.
  for (const match of css.matchAll(/(?:image-set|src)\(([^)]*)\)/giu)) {
    for (const quoted of match[1].matchAll(/"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)'/gu)) urls.push(decodeCssEscapes(quoted[1] ?? quoted[2]));
  }
  return urls;
}
