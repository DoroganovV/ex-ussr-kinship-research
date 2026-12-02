// Терпимый разбор HTML по правилам html.parser из Python: те же регулярные выражения
// для тегов и атрибутов, поэтому проверка отчёта видит документ так же.
import { pyStrip, unescapeHtml } from './py_compat.mjs';

const START_TAG_OPEN = /<[a-zA-Z]/y;
const TAG_NAME = /([a-zA-Z][^\t\n\r\f />\x00]*)(?:\s|\/(?!>))*/y;
const ATTRIBUTE = /((?<=['"\s/])[^\s/>][^\s/=>]*)(\s*=+\s*('[^']*'|"[^"]*"|(?!['"])[^>\s]*))?(?:\s|\/(?!>))*/y;
const START_TAG_END = new RegExp(String.raw`<[a-zA-Z][^\t\n\r\f />\x00]*`
  + String.raw`(?:[\s/]*(?:(?<=['"\s/])[^\s/>][^\s/=>]*(?:\s*=+\s*(?:'[^']*'|"[^"]*"|(?!['"])[^>\s]*)\s*)?(?:\s|/(?!>))*)*)?\s*`, 'y');
const RAW_TEXT_TAGS = new Set(['script', 'style']);

function matchAt(pattern, text, index) {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function startTagEnd(source, index) {
  const match = matchAt(START_TAG_END, source, index);
  const end = index + match[0].length;
  if (end >= source.length) return -1;
  if (source[end] === '>') return end + 1;
  if (source.startsWith('/>', end)) return end + 2;
  return end > index ? end : index + 1;
}

function parseStartTag(source, index, end) {
  const name = matchAt(TAG_NAME, source, index + 1);
  const tag = name[1].toLowerCase();
  const attrs = [];
  let position = index + 1 + name[0].length;
  while (position < end) {
    const match = matchAt(ATTRIBUTE, source, position);
    if (!match || match[0].length === 0) break;
    let value = match[3] ?? null;
    if (!match[2]) value = null;
    else if (value.length >= 2 && (value[0] === "'" || value[0] === '"') && value.at(-1) === value[0]) value = value.slice(1, -1);
    attrs.push([match[1].toLowerCase(), value === null ? null : unescapeHtml(value)]);
    position += match[0].length;
  }
  const tail = pyStrip(source.slice(position, end));
  return { tag, attrs, complete: tail === '>' || tail === '/>', selfClosing: tail.endsWith('/>') };
}

function skipTo(source, marker, from) {
  const found = source.indexOf(marker, from);
  return found < 0 ? source.length : found + marker.length;
}

// Обратные вызовы получают смещение начала фрагмента в source последним аргументом.
// unescape: false передаёт текст без раскрытия ссылок (как convert_charrefs=False).
export function scanHtml(source, { start, end, data, unescape = true }) {
  let index = 0;
  let text = '';
  let textStart = 0;
  const flush = () => {
    if (text) data(unescape ? unescapeHtml(text) : text, textStart);
    text = '';
  };
  while (index < source.length) {
    const open = source.indexOf('<', index);
    if (!text) textStart = index;
    if (open < 0) {
      text += source.slice(index);
      break;
    }
    text += source.slice(index, open);
    index = open;
    if (matchAt(START_TAG_OPEN, source, index)) {
      const stop = startTagEnd(source, index);
      if (stop < 0) {
        text += source.slice(index);
        break;
      }
      const parsed = parseStartTag(source, index, stop);
      if (!parsed.complete) {
        text += source.slice(index, stop);
        index = stop;
        continue;
      }
      flush();
      const tagStart = index;
      start(parsed.tag, parsed.attrs, source.slice(index, stop), tagStart);
      index = stop;
      if (parsed.selfClosing) end(parsed.tag, tagStart);
      else if (RAW_TEXT_TAGS.has(parsed.tag)) {
        const closing = new RegExp(`</${parsed.tag}\\s*>`, 'gi');
        closing.lastIndex = index;
        const match = closing.exec(source);
        const raw = source.slice(index, match ? match.index : source.length);
        if (raw) data(raw, index);
        index = match ? match.index + match[0].length : source.length;
        if (match) end(parsed.tag, match.index);
      }
    } else if (source.startsWith('</', index)) {
      const closing = /^<\/([a-zA-Z][^\t\n\r\f />\x00]*)/.exec(source.slice(index));
      flush();
      if (closing) end(closing[1].toLowerCase(), index);
      index = skipTo(source, '>', index);
    } else if (source.startsWith('<!--', index)) {
      flush();
      index = skipTo(source, '-->', index + 4);
    } else if (source.startsWith('<?', index) || source.startsWith('<!', index)) {
      flush();
      index = skipTo(source, '>', index);
    } else {
      text += '<';
      index += 1;
    }
  }
  flush();
}
