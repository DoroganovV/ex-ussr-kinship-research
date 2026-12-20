// Поведение стандартной библиотеки Python, от которого зависят результаты навыка:
// разбор CSV, формат JSON, разбор URL, округление и сравнение строк.

const PY_SPACE = '\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const LEADING_SPACE = new RegExp(`^[${PY_SPACE}]+`);
const TRAILING_SPACE = new RegExp(`[${PY_SPACE}]+$`);
const NEWLINES = new RegExp('\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]', 'g');

export const isDict = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Истинность значения по правилам Python: пустые списки и словари ложны.
export function truthy(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (isDict(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

// dict.get: только собственные ключи, чтобы "constructor" из данных не находил Object.prototype.
export function get(object, key, fallback = null) {
  return isDict(object) && Object.hasOwn(object, key) ? object[key] : fallback;
}

export function pyStr(value) {
  if (value === null || value === undefined) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  return String(value);
}

export function pyRepr(text) {
  const quoteChar = text.includes("'") && !text.includes('"') ? '"' : "'";
  let result = quoteChar;
  for (const char of text) {
    const code = char.codePointAt(0);
    if (char === '\\' || char === quoteChar) result += '\\' + char;
    else if (char === '\n') result += '\\n';
    else if (char === '\r') result += '\\r';
    else if (char === '\t') result += '\\t';
    else if (code < 0x20 || code === 0x7f) result += '\\x' + code.toString(16).padStart(2, '0');
    else result += char;
  }
  return result + quoteChar;
}

export function pyStrip(text, chars = null) {
  if (chars === null) return text.replace(LEADING_SPACE, '').replace(TRAILING_SPACE, '');
  let start = 0;
  let end = text.length;
  while (start < end && chars.includes(text[start])) start += 1;
  while (end > start && chars.includes(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

export const pyLstrip = (text) => text.replace(LEADING_SPACE, '');

// str.split() без аргументов: по пробельным символам Python, без пустых частей.
const SPACE_RUN = new RegExp(`[${PY_SPACE}]+`);
export const pySplit = (text) => text.split(SPACE_RUN).filter(Boolean);

const CASEFOLD_SPECIAL = new Map([['ß', 'ss'], ['ẞ', 'ss'], ['ς', 'σ'], ['ſ', 's'], ['ﬀ', 'ff'], ['ﬁ', 'fi'],
  ['ﬂ', 'fl'], ['ﬃ', 'ffi'], ['ﬄ', 'ffl'], ['ﬅ', 'st'], ['ﬆ', 'st']]);

// Покрывает письменности архивов навыка; полной таблицы Unicode casefold в JS нет.
export function casefold(text) {
  return text.toLowerCase().replace(/[ßẞςſﬀ-ﬆ]/g, (char) => CASEFOLD_SPECIAL.get(char));
}

// Порядок байтов UTF-8 совпадает с порядком кодовых точек, как у sorted() в Python.
export const compareStrings = (left, right) => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
export const sortedStrings = (values) => [...values].sort(compareStrings);

export function splitLines(text) {
  const lines = text.split(NEWLINES);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function decodeUtf8(bytes, { sig = false } = {}) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: !sig }).decode(bytes);
}

export const universalNewlines = (text) => text.replace(/\r\n?/g, '\n');

export function roundHalfEven(value) {
  const floor = Math.floor(value);
  const difference = value - floor;
  if (difference !== 0.5) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
}

// round(x, 2): точная ничья на двух знаках возможна только у нечётных восьмых долей.
export function pyRound2(value) {
  const eighths = value * 8;
  if (Number.isInteger(eighths) && eighths % 2 !== 0) return roundHalfEven(value * 100) / 100;
  return Number(value.toFixed(2));
}

export function dumps(value, { indent = null, sortKeys = false, separators = null } = {}) {
  const [itemSeparator, keySeparator] = separators ?? [indent === null ? ', ' : ',', ': '];
  const render = (item, level) => {
    if (item === null || item === undefined) return 'null';
    if (typeof item === 'string') return JSON.stringify(item);
    if (typeof item === 'number' || typeof item === 'boolean') return String(item);
    const isList = Array.isArray(item);
    let keys = isList ? null : Object.keys(item);
    if (keys && sortKeys) keys = sortedStrings(keys);
    if ((isList ? item.length : keys.length) === 0) return isList ? '[]' : '{}';
    const inner = indent === null ? '' : '\n' + ' '.repeat(indent * (level + 1));
    const outer = indent === null ? '' : '\n' + ' '.repeat(indent * level);
    const parts = isList
      ? item.map((entry) => render(entry, level + 1))
      : keys.map((key) => JSON.stringify(key) + keySeparator + render(item[key], level + 1));
    return (isList ? '[' : '{') + inner + parts.join(itemSeparator + inner) + outer + (isList ? ']' : '}');
  };
  return render(value, 0);
}

// strict=True: кавычка без запятой после закрывающей и конец данных в кавычках — ошибка.
function csvError(message) {
  return Object.assign(new Error(message), { csvError: true });
}

export function csvRecords(text, { strict = false } = {}) {
  const records = [];
  let record = [];
  let field = '';
  let state = 'start';
  let line = 1;
  let quotedField = false;
  const endField = () => { record.push(field); field = ''; quotedField = false; };
  const endRecord = () => {
    // Для пустой строки Python отдаёт [], а DictReader её пропускает.
    if (record.length === 0 && field === '' && !quotedField) records.push({ fields: [], line });
    else { endField(); records.push({ fields: record, line }); }
    record = [];
    state = 'start';
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const newline = char === '\n' || char === '\r';
    if (newline && state !== 'quoted') {
      if (char === '\r' && text[index + 1] === '\n') index += 1;
      endRecord();
      line += 1;
      continue;
    }
    if (state === 'quoted') {
      if (char === '"') state = 'quote-in-quoted';
      else {
        if (newline) {
          if (char === '\r' && text[index + 1] === '\n') { field += '\r'; index += 1; field += '\n'; } else field += char;
          line += 1;
        } else field += char;
      }
    } else if (state === 'quote-in-quoted') {
      if (char === '"') { field += '"'; state = 'quoted'; } else if (char === ',') { endField(); state = 'start'; } else if (strict) {
        throw csvError(`',' expected after '"'`);
      } else { field += char; state = 'field'; }
    } else if (char === ',') {
      endField();
      state = 'start';
    } else if (state === 'start' && char === '"') {
      state = 'quoted';
      quotedField = true;
    } else {
      field += char;
      state = 'field';
    }
  }
  if (strict && state === 'quoted') throw csvError('unexpected end of data');
  if (field !== '' || record.length > 0 || quotedField) endRecord();
  return records;
}

// csv.DictReader: extra — лишние поля (ключ None в Python), недостающие равны null.
export function dictReader(text, options = {}) {
  const records = csvRecords(text, options);
  if (records.length === 0) return { fieldnames: null, rows: [] };
  const fieldnames = records[0].fields;
  const rows = [];
  for (const { fields, line } of records.slice(1)) {
    if (fields.length === 0) continue;
    const row = Object.create(null);
    fieldnames.forEach((name, index) => { row[name] = index < fields.length ? fields[index] : null; });
    const extra = fields.length > fieldnames.length ? fields.slice(fieldnames.length) : null;
    rows.push({ row, extra, lineNum: line });
  }
  return { fieldnames, rows };
}

export function writeCsv(fieldnames, rows, { lineTerminator = '\r\n' } = {}) {
  const cell = (value) => (/[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
  const line = (values) => (values.length === 1 && values[0] === '' ? '""' : values.map(cell).join(','));
  return [line(fieldnames), ...rows.map((row) => line(fieldnames.map((name) => row[name] ?? '')))]
    .map((text) => text + lineTerminator).join('');
}

export function urlsplit(value) {
  let url = value.replace(/^[\x00-\x20]+/, '').replace(/[\t\r\n]/g, '');
  let scheme = '';
  let netloc = '';
  let query = '';
  let fragment = '';
  const colon = url.indexOf(':');
  if (colon > 0 && /^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(url.slice(0, colon))) {
    scheme = url.slice(0, colon).toLowerCase();
    url = url.slice(colon + 1);
  }
  if (url.startsWith('//')) {
    const end = url.slice(2).search(/[/?#]/);
    netloc = end < 0 ? url.slice(2) : url.slice(2, end + 2);
    url = end < 0 ? '' : url.slice(end + 2);
    if (netloc.includes('[') !== netloc.includes(']')) throw new RangeError('Invalid IPv6 URL');
  }
  const hash = url.indexOf('#');
  if (hash >= 0) { fragment = url.slice(hash + 1); url = url.slice(0, hash); }
  const mark = url.indexOf('?');
  if (mark >= 0) { query = url.slice(mark + 1); url = url.slice(0, mark); }
  return { scheme, netloc, path: url, query, fragment };
}

export const quote = (text) => encodeURIComponent(text)
  .replace(/[!'()*]/g, (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase());

export function unquote(text) {
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    const bytes = Buffer.from(run.replaceAll('%', ''), 'hex');
    return new TextDecoder('utf-8').decode(bytes);
  });
}

export function escapeHtml(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#x27;');
}

// Именованные ссылки на символы ASCII и nbsp: только они меняют решение проверки HTML.
const NAMED_REFERENCES = new Map(Object.entries({
  Tab: '\t', NewLine: '\n', excl: '!', quot: '"', QUOT: '"', num: '#', dollar: '$', percnt: '%', amp: '&', AMP: '&',
  apos: "'", lpar: '(', rpar: ')', ast: '*', midast: '*', plus: '+', comma: ',', period: '.', sol: '/', colon: ':',
  semi: ';', lt: '<', LT: '<', equals: '=', gt: '>', GT: '>', quest: '?', commat: '@', lsqb: '[', lbrack: '[',
  bsol: '\\', rsqb: ']', rbrack: ']', Hat: '^', lowbar: '_', UnderBar: '_', grave: '`', DiacriticalGrave: '`',
  lcub: '{', lbrace: '{', verbar: '|', vert: '|', VerticalLine: '|', rcub: '}', rbrace: '}', nbsp: '\xa0',
  NonBreakingSpace: '\xa0',
}));
const LEGACY_REFERENCES = ['quot', 'QUOT', 'amp', 'AMP', 'lt', 'LT', 'gt', 'GT', 'nbsp'];
const WINDOWS_1252 = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';

function numericReference(code) {
  if (code >= 0x80 && code <= 0x9f) return WINDOWS_1252[code - 0x80];
  if (code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff) return '�';
  return String.fromCodePoint(code);
}

export function unescapeHtml(text) {
  return text.replace(/&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\t\n\f <&#;]{1,32};?)/g, (whole, body) => {
    if (body[0] === '#') {
      const digits = body.replace(/^#[xX]?/, '').replace(/;$/, '');
      return numericReference(parseInt(digits, /^#[xX]/.test(body) ? 16 : 10));
    }
    const name = body.replace(/;$/, '');
    if (body.endsWith(';') && NAMED_REFERENCES.has(name)) return NAMED_REFERENCES.get(name);
    const legacy = LEGACY_REFERENCES.find((candidate) => body.startsWith(candidate));
    return legacy ? NAMED_REFERENCES.get(legacy) + body.slice(legacy.length) : whole;
  });
}

// difflib.SequenceMatcher(None, a, b).ratio(), включая эвристику autojunk.
export function ratio(left, right) {
  const a = [...left];
  const b = [...right];
  const total = a.length + b.length;
  if (total === 0) return 1;
  const positions = new Map();
  b.forEach((item, index) => {
    if (!positions.has(item)) positions.set(item, []);
    positions.get(item).push(index);
  });
  if (b.length >= 200) {
    const limit = Math.floor(b.length / 100) + 1;
    for (const [item, indexes] of positions) if (indexes.length > limit) positions.delete(item);
  }
  const longest = (aLow, aHigh, bLow, bHigh) => {
    let bestI = aLow;
    let bestJ = bLow;
    let bestSize = 0;
    let lengths = new Map();
    for (let i = aLow; i < aHigh; i += 1) {
      const next = new Map();
      for (const j of positions.get(a[i]) ?? []) {
        if (j < bLow) continue;
        if (j >= bHigh) break;
        const size = (lengths.get(j - 1) ?? 0) + 1;
        next.set(j, size);
        if (size > bestSize) { bestI = i - size + 1; bestJ = j - size + 1; bestSize = size; }
      }
      lengths = next;
    }
    while (bestI > aLow && bestJ > bLow && a[bestI - 1] === b[bestJ - 1]) { bestI -= 1; bestJ -= 1; bestSize += 1; }
    while (bestI + bestSize < aHigh && bestJ + bestSize < bHigh && a[bestI + bestSize] === b[bestJ + bestSize]) bestSize += 1;
    return [bestI, bestJ, bestSize];
  };
  let matches = 0;
  const queue = [[0, a.length, 0, b.length]];
  while (queue.length) {
    const [aLow, aHigh, bLow, bHigh] = queue.pop();
    const [i, j, size] = longest(aLow, aHigh, bLow, bHigh);
    if (size === 0) continue;
    matches += size;
    if (aLow < i && bLow < j) queue.push([aLow, i, bLow, j]);
    if (i + size < aHigh && j + size < bHigh) queue.push([i + size, aHigh, j + size, bHigh]);
  }
  return (2 * matches) / total;
}
