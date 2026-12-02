// Перевод регулярных выражений Python в RegExp. Пользовательские шаблоны --surnames и
// --config написаны в синтаксисе Python re: \b и \w там работают с кириллицей, а в JS — нет.

export class PyRegexError extends Error {}

const WORD = '\\p{L}\\p{N}_';
const SPACE = ' \\t\\n\\r\\f\\v\\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const BOUNDARY = `(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`;
const NOT_BOUNDARY = `(?:(?<=[${WORD}])(?=[${WORD}])|(?<![${WORD}])(?![${WORD}]))`;
const OUTSIDE_ESCAPES = {
  b: BOUNDARY, B: NOT_BOUNDARY, w: `[${WORD}]`, W: `[^${WORD}]`, d: '\\p{Nd}', D: '\\P{Nd}',
  s: `[${SPACE}]`, S: `[^${SPACE}]`, A: '(?<![\\s\\S])', Z: '(?![\\s\\S])',
};
const CLASS_ESCAPES = {
  w: WORD, W: `[^${WORD}]`, d: '\\p{Nd}', D: '\\P{Nd}', s: SPACE, S: `[^${SPACE}]`, b: '\\x08',
};
const CONTROL_ESCAPES = { n: '\\n', t: '\\t', r: '\\r', f: '\\f', v: '\\v', a: '\\x07' };
const SYNTAX_CHARS = '^$\\.*+?()[]{}|/';
const CLASS_RESERVED = SYNTAX_CHARS + '&-!#%,:;<=>@`~';

const unicodeEscape = (hex) => `\\u{${hex}}`;

function numericEscape(pattern, index) {
  const kind = pattern[index];
  const length = { x: 2, u: 4, U: 8 }[kind];
  const hex = pattern.slice(index + 1, index + 1 + length);
  if (hex.length !== length || !/^[0-9a-fA-F]+$/.test(hex)) throw new PyRegexError(`incomplete escape \\${kind}`);
  return [unicodeEscape(hex), index + length];
}

function translateClass(pattern, start) {
  let index = start + 1;
  let output = '[';
  if (pattern[index] === '^') { output += '^'; index += 1; }
  let first = true;
  let singleChar = false; // Левая граница возможного диапазона уже записана.
  for (;;) {
    const char = pattern[index];
    if (char === undefined) throw new PyRegexError('unterminated character set');
    if (char === ']' && !first) return [output + ']', index];
    first = false;
    if (char === '\\') {
      const next = pattern[index + 1];
      if (next === undefined) throw new PyRegexError('bad escape (end of pattern)');
      if (Object.hasOwn(CLASS_ESCAPES, next)) {
        output += CLASS_ESCAPES[next];
        singleChar = next === 'b';
        index += 2;
      } else if (Object.hasOwn(CONTROL_ESCAPES, next)) {
        output += CONTROL_ESCAPES[next];
        singleChar = true;
        index += 2;
      } else if ('xuU'.includes(next)) {
        const [text, end] = numericEscape(pattern, index + 1);
        output += text;
        singleChar = true;
        index = end + 1;
      } else if (/[0-7]/.test(next)) {
        const digits = /^[0-7]{1,3}/.exec(pattern.slice(index + 1))[0];
        output += unicodeEscape(parseInt(digits, 8).toString(16));
        singleChar = true;
        index += 1 + digits.length;
      } else if (/[a-zA-Z0-9]/.test(next)) {
        throw new PyRegexError(`bad escape \\${next}`);
      } else {
        output += CLASS_RESERVED.includes(next) ? '\\' + next : next;
        singleChar = true;
        index += 2;
      }
    } else if (char === '-' && singleChar && pattern[index + 1] !== ']' && pattern[index + 1] !== undefined) {
      output += '-';
      singleChar = false;
      index += 1;
    } else {
      output += CLASS_RESERVED.includes(char) ? '\\' + char : char;
      singleChar = true;
      index += 1;
    }
  }
}

function translateGroup(pattern, index, state) {
  const rest = pattern.slice(index);
  let match;
  if ((match = /^\(\?P<([^>]*)>/.exec(rest))) {
    if (!/^[\p{L}_][\p{L}\p{N}_]*$/u.test(match[1])) throw new PyRegexError('bad character in group name');
    return [`(?<${match[1]}>`, index + match[0].length];
  }
  if ((match = /^\(\?P=([^)]*)\)/.exec(rest))) return [`\\k<${match[1]}>`, index + match[0].length];
  if ((match = /^\(\?#[^)]*\)/.exec(rest))) return ['', index + match[0].length];
  if ((match = /^\(\?(?::|=|!|<=|<!)/.exec(rest))) return [match[0], index + match[0].length];
  if ((match = /^\(\?i:/.exec(rest))) return [match[0], index + match[0].length];
  if ((match = /^\(\?([aiLmsux]+)\)/.exec(rest))) {
    if (index !== 0) throw new PyRegexError('global flags not at the start of the expression');
    for (const flag of match[1]) {
      if (flag === 'i') state.ignoreCase = true;
      else if (flag === 'm') state.multiline = true;
      else if (flag === 's') state.dotAll = true;
      else if (flag !== 'u') throw new PyRegexError(`неподдерживаемый флаг ${flag}`);
    }
    return ['', index + match[0].length];
  }
  throw new PyRegexError('unknown extension');
}

function translate(pattern, state) {
  let output = '';
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index];
    if (char === '\\') {
      const next = pattern[index + 1];
      if (next === undefined) throw new PyRegexError('bad escape (end of pattern)');
      if (Object.hasOwn(OUTSIDE_ESCAPES, next)) {
        output += OUTSIDE_ESCAPES[next];
        index += 2;
      } else if (Object.hasOwn(CONTROL_ESCAPES, next)) {
        output += CONTROL_ESCAPES[next];
        index += 2;
      } else if ('xuU'.includes(next)) {
        const [text, end] = numericEscape(pattern, index + 1);
        output += text;
        index = end + 1;
      } else if (next === '0') {
        const digits = /^0[0-7]{0,2}/.exec(pattern.slice(index + 1))[0];
        output += unicodeEscape(parseInt(digits, 8).toString(16));
        index += 1 + digits.length;
      } else if (/[1-9]/.test(next)) {
        const digits = /^[0-9]{1,2}/.exec(pattern.slice(index + 1))[0];
        output += `(?:\\${digits})`;
        index += 1 + digits.length;
      } else if (/[a-zA-Z]/.test(next)) {
        throw new PyRegexError(`bad escape \\${next}`);
      } else {
        output += SYNTAX_CHARS.includes(next) ? '\\' + next : next;
        index += 2;
      }
    } else if (char === '[') {
      const [text, end] = translateClass(pattern, index);
      output += text;
      index = end + 1;
    } else if (char === '(' && pattern[index + 1] === '?') {
      const [text, end] = translateGroup(pattern, index, state);
      output += text;
      index = end;
    } else if (char === '^') {
      output += state.multiline ? '(?<![^\\n])' : '(?<![\\s\\S])';
      index += 1;
    } else if (char === '$') {
      output += state.multiline ? '(?![^\\n])' : '(?=\\n?(?![\\s\\S]))';
      index += 1;
    } else if (char === '.') {
      output += state.dotAll ? '[\\s\\S]' : '[^\\n]';
      index += 1;
    } else if (char === '{') {
      const quantifier = /^\{(\d*)(,?)(\d*)\}/.exec(pattern.slice(index));
      if (!quantifier || (!quantifier[1] && !quantifier[2])) {
        output += '\\{';
        index += 1;
      } else {
        const [whole, low, comma, high] = quantifier;
        output += `{${low || 0}${comma}${high}}`;
        index += whole.length;
      }
    } else if (char === '}' || char === ']') {
      output += '\\' + char;
      index += 1;
    } else {
      output += char;
      index += 1;
    }
  }
  return output;
}

export class PyRegex {
  constructor(pattern, regexp) {
    this.pattern = pattern;
    this.regexp = regexp;
  }

  search(text) {
    return this.regexp.test(text);
  }
}

export function pyCompile(pattern, { ignoreCase = false } = {}) {
  const state = { ignoreCase, multiline: false, dotAll: false };
  const source = translate(pattern, state);
  try {
    return new PyRegex(pattern, new RegExp(source, state.ignoreCase ? 'iv' : 'v'));
  } catch (error) {
    throw new PyRegexError(error.message);
  }
}
