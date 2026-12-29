const NAMED = Object.freeze(new Map([
  [0x00ad, 'SOFT HYPHEN'], [0x034f, 'COMBINING GRAPHEME JOINER'], [0x061c, 'ARABIC LETTER MARK'],
  [0x200b, 'ZERO WIDTH SPACE'], [0x200c, 'ZERO WIDTH NON-JOINER'], [0x200d, 'ZERO WIDTH JOINER'],
  [0x200e, 'LEFT-TO-RIGHT MARK'], [0x200f, 'RIGHT-TO-LEFT MARK'], [0x202a, 'LEFT-TO-RIGHT EMBEDDING'],
  [0x202b, 'RIGHT-TO-LEFT EMBEDDING'], [0x202c, 'POP DIRECTIONAL FORMATTING'], [0x202d, 'LEFT-TO-RIGHT OVERRIDE'],
  [0x202e, 'RIGHT-TO-LEFT OVERRIDE'], [0x2060, 'WORD JOINER'], [0x2066, 'LEFT-TO-RIGHT ISOLATE'],
  [0x2067, 'RIGHT-TO-LEFT ISOLATE'], [0x2068, 'FIRST STRONG ISOLATE'], [0x2069, 'POP DIRECTIONAL ISOLATE'],
  [0xfeff, 'ZERO WIDTH NO-BREAK SPACE'],
]));
const HIDDEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Bidi_Control}\p{Variation_Selector}]/u;
const INDIC = new Set(['Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu',
  'Kannada', 'Malayalam', 'Sinhala', 'Myanmar', 'Khmer', 'Tibetan', 'Javanese', 'Balinese', 'Thaana']);
const JOINING = ['Arabic', 'Syriac', 'Nko', 'Mandaic', 'Mongolian', 'Adlam', 'Hanifi_Rohingya', ...INDIC]
  .map((s) => ({ indic: INDIC.has(s), re: new RegExp(`^\\p{Script_Extensions=${s}}$`, 'u') }));

const isScriptJoiner = (prev, next) => /^[\p{L}\p{M}]$/u.test(prev) && JOINING.some(({ indic, re }) => re.test(prev)
  && ((/^[\p{L}\p{M}]$/u.test(next) && re.test(next)) || (indic && /^\p{M}$/u.test(prev) && !HIDDEN.test(next))));

const hiddenLabel = (cp, ch) => `⟦U+${cp.toString(16).toUpperCase().padStart(4, '0')} ${NAMED.get(cp)
  ?? (cp >= 0xe0000 && cp <= 0xe007f ? 'TAG CHARACTER' : /\p{Variation_Selector}/u.test(ch) ? 'VARIATION SELECTOR'
    : /\p{Bidi_Control}/u.test(ch) ? 'BIDIRECTIONAL CONTROL' : /\p{Cf}/u.test(ch) ? 'FORMAT CHARACTER' : 'HIDDEN CHARACTER')}⟧`;

/** Find hidden or direction-changing characters outside valid RGI emoji and script-needed joiners. */
export function findHiddenCharacters(value, { strict = false } = {}) {
  if (typeof value !== 'string' || !HIDDEN.test(value)) return [];
  const emoji = strict ? [] : [...value.matchAll(/\p{RGI_Emoji}/gv)].map((m) => [m.index, m.index + m[0].length]);
  const found = []; let ei = 0; let prev = '';
  for (let i = 0; i < value.length;) {
    const cp = value.codePointAt(i); const ch = String.fromCodePoint(cp); const end = i + ch.length;
    if (HIDDEN.test(ch)) {
      while (ei < emoji.length && emoji[ei][1] <= i) ei += 1;
      const inEmoji = !strict && ei < emoji.length && i >= emoji[ei][0] && i < emoji[ei][1];
      const next = end < value.length ? String.fromCodePoint(value.codePointAt(end)) : '';
      if (!inEmoji && !(!strict && (cp === 0x200c || cp === 0x200d) && isScriptJoiner(prev, next))) {
        found.push({ start: i, end, codePoint: cp, label: hiddenLabel(cp, ch) });
      }
    }
    prev = ch; i = end;
  }
  return found;
}

export const hasHiddenCharacters = (value, options) => typeof value === 'string' && findHiddenCharacters(value, options).length > 0;

export function exposeInvisibleText(value, options) {
  if (typeof value !== 'string') return value;
  const found = findHiddenCharacters(value, options);
  if (found.length === 0) return value;
  let out = ''; let cursor = 0;
  for (const item of found) { out += value.slice(cursor, item.start) + item.label; cursor = item.end; }
  return out + value.slice(cursor);
}
