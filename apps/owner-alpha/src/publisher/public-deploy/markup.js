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
  const elements = [];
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
    const own = new Map();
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
        if (!own.has(name)) own.set(name, decoded.text);
      }
    }
    if (!closing && (tag === 'link' || tag === 'meta')) elements.push({ tag, attributes: own });
    i = j + 1;
    if (!closing && RAW_TEXT.has(tag)) {
      // A sticky-free search from i: linear over the document as a whole.
      const closer = new RegExp(`</${tag}`, 'giu');
      closer.lastIndex = i;
      const found = closer.exec(source);
      const end = found === null ? -1 : found.index;
      const body = source.slice(i, end < 0 ? n : end);
      if (tag === 'script' || tag === 'style') rawText.push({ tag, text: body });
      else prose.push(body);
      i = end < 0 ? n : end;
    }
  }
  return { attributes, elements, rawText, text: decodeReferences(prose.join('')).text };
}

function decodeCssEscapes(value) {
  return value.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/gsu, (match, hex, char) => {
    if (hex !== undefined) { const code = parseInt(hex, 16); return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '�'; }
    return char === '\n' ? '' : char;
  });
}

const URL_STOP = new Set([' ', '\t', '\n', '\r', '\f', '"', "'", '<', '>', '`', ')', ']', ',', ';', '\\', '{', '}', '|']);
const SCHEME_CHAR = /[A-Za-z0-9+.-]/u;

// RFC 3986 authority characters: unreserved, pct-encoded, sub-delims, ":"
// and "@", plus an IP-literal in brackets.
const AUTHORITY_CHAR = /[A-Za-z0-9\-._~!$&'()*+,;=:@%]/u;
const IP_LITERAL = /^[0-9A-Za-z:.%_~-]+$/u;

// The end of a bracketed IP-literal starting at `at`, or -1.
function ipLiteralEnd(text, at) {
  const close = text.indexOf(']', at + 1);
  return close > 0 && close - at <= 64 && IP_LITERAL.test(text.slice(at + 1, close)) ? close + 1 : -1;
}

/**
 * Every absolute or scheme-relative URL in code (`scheme://...` or `//...`),
 * found in one linear pass. For each "//" two readings are returned:
 * - the authority as RFC 3986 allows it ([userinfo@]host[:port], host an
 *   IP-literal, IPv4 or reg-name, sub-delims included), so a valid authority
 *   such as `a,b@10.0.0.1` is never cut short;
 * - the URL as code delimits it (quotes, brackets, commas, whitespace end it),
 *   so `url(http://10.0.0.1)` is not read as host `10.0.0.1)`.
 * Checking both means neither reading can hide a host.
 */
export function urlsIn(text) {
  const urls = [];
  let i = text.indexOf('//');
  while (i !== -1) {
    let start = i;
    if (text[i - 1] === ':') {
      let k = i - 2;
      while (k >= 0 && i - k <= 34 && SCHEME_CHAR.test(text[k])) k -= 1;
      if (/[A-Za-z]/u.test(text[k + 1] ?? '') && k + 1 < i - 1) start = k + 1;
    }
    // Standards reading of the authority.
    let rfc = i + 2;
    while (rfc < text.length) {
      if (text[rfc] === '[') { const end = ipLiteralEnd(text, rfc); if (end < 0) break; rfc = end; continue; }
      if (!AUTHORITY_CHAR.test(text[rfc])) break;
      rfc += 1;
    }
    // Code reading of the whole URL.
    let end = i + 2;
    let inAuthority = true;
    while (end < text.length) {
      const c = text[end];
      if (inAuthority && c === '[') { const close = ipLiteralEnd(text, end); if (close > 0) { end = close; continue; } }
      if (URL_STOP.has(c)) break;
      if (c === '/' || c === '?' || c === '#') inAuthority = false;
      end += 1;
    }
    if (rfc > i + 2) {
      const authority = text.slice(i + 2, rfc);
      urls.push(text.slice(start, rfc));
      // A host cannot really end in a quote or bracket that code put after it:
      // also read the host up to the first sub-delimiter after the userinfo,
      // so `'http://a,b@10.0.0.1'` is read with host 10.0.0.1.
      const at = authority.lastIndexOf('@');
      const host = authority.slice(at + 1);
      const cut = host.search(/[!$&'()*+,;=]/u);
      if (cut > 0) urls.push(`${text.slice(start, i + 2)}${authority.slice(0, at + 1)}${host.slice(0, cut)}`);
    }
    if (end > i + 2 && end !== rfc) urls.push(text.slice(start, end));
    i = text.indexOf('//', Math.max(end, i + 2));
  }
  return urls;
}

/** CSS without comments, in one pass (an unterminated comment runs to the end). */
function stripCssComments(source) {
  const parts = [];
  let i = 0;
  for (;;) {
    const open = source.indexOf('/*', i);
    if (open < 0) { parts.push(source.slice(i)); break; }
    parts.push(source.slice(i, open), ' ');
    const close = source.indexOf('*/', open + 2);
    if (close < 0) break;
    i = close + 2;
  }
  return parts.join('');
}

/**
 * Every address a style sheet (or style attribute) can load: CSS escapes and
 * comments are removed first, then every absolute or scheme-relative URL is
 * taken, whether in url(), image-set(), @import or anywhere else. Linear.
 */
export function cssUrls(source) {
  return urlsIn(decodeCssEscapes(stripCssComments(source)));
}
