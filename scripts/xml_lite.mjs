// Небольшой строгий разбор XML. Как и xml.etree, отвергает всё, что не является цельным
// документом: фрагменты GWAR идут в запасной разбор, а не считаются корректными.

export class XmlError extends Error {}

const NAME = /[\p{L}_:][\p{L}\p{N}_:.\-]*/uy;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(text) {
  return text.replace(/&([^;&\s]*)(;?)/g, (whole, body, semicolon) => {
    if (!semicolon) throw new XmlError('незавершённая ссылка на сущность');
    if (Object.hasOwn(ENTITIES, body)) return ENTITIES[body];
    const number = /^#(?:([0-9]+)|x([0-9a-fA-F]+))$/.exec(body);
    if (!number) throw new XmlError(`неизвестная сущность: ${body}`);
    const code = number[1] ? parseInt(number[1], 10) : parseInt(number[2], 16);
    if (code === 0 || code > 0x10ffff) throw new XmlError('недопустимый символ');
    return String.fromCodePoint(code);
  });
}

function readName(text, index) {
  NAME.lastIndex = index;
  const match = NAME.exec(text);
  if (!match) throw new XmlError(`ожидалось имя в позиции ${index}`);
  return match[0];
}

function readTag(text, start) {
  const tag = readName(text, start + 1);
  const attrs = {};
  let index = start + 1 + tag.length;
  for (;;) {
    const before = index;
    while (/\s/.test(text[index] ?? '')) index += 1;
    if (text[index] === undefined) throw new XmlError('незакрытый тег');
    if (text[index] === '>') return { tag, attrs, end: index + 1, closed: false };
    if (text.startsWith('/>', index)) return { tag, attrs, end: index + 2, closed: true };
    if (index === before) throw new XmlError('нужен пробел перед атрибутом');
    const name = readName(text, index);
    index += name.length;
    while (/\s/.test(text[index] ?? '')) index += 1;
    if (text[index] !== '=') throw new XmlError('атрибут без значения');
    index += 1;
    while (/\s/.test(text[index] ?? '')) index += 1;
    const quote = text[index];
    if (quote !== '"' && quote !== "'") throw new XmlError('значение атрибута без кавычек');
    const close = text.indexOf(quote, index + 1);
    if (close < 0) throw new XmlError('незакрытое значение атрибута');
    const value = text.slice(index + 1, close);
    if (value.includes('<')) throw new XmlError('символ < в атрибуте');
    if (Object.hasOwn(attrs, name)) throw new XmlError(`повторный атрибут: ${name}`);
    attrs[name] = decode(value);
    index = close + 1;
  }
}

function skipUntil(text, marker, from) {
  const found = text.indexOf(marker, from);
  if (found < 0) throw new XmlError(`нет завершения ${marker}`);
  return found + marker.length;
}

export function parseXml(text) {
  const stack = [];
  let root = null;
  let index = 0;
  const addText = (value) => {
    if (stack.length) stack.at(-1).text += value;
    else if (value.trim()) throw new XmlError('текст вне корневого элемента');
  };
  while (index < text.length) {
    const open = text.indexOf('<', index);
    const chunk = text.slice(index, open < 0 ? text.length : open);
    if (chunk) addText(decode(chunk));
    if (open < 0) break;
    index = open;
    if (text.startsWith('<!--', index)) index = skipUntil(text, '-->', index + 4);
    else if (text.startsWith('<?', index)) index = skipUntil(text, '?>', index + 2);
    else if (text.startsWith('<![CDATA[', index)) {
      const end = skipUntil(text, ']]>', index + 9);
      if (!stack.length) throw new XmlError('CDATA вне корневого элемента');
      addText(text.slice(index + 9, end - 3));
      index = end;
    } else if (text.startsWith('<!', index)) index = skipUntil(text, '>', index + 2);
    else if (text.startsWith('</', index)) {
      const name = readName(text, index + 2);
      const end = skipUntil(text, '>', index);
      if (stack.at(-1)?.tag !== name) throw new XmlError(`закрывающий тег не совпадает: ${name}`);
      stack.pop();
      index = end;
    } else {
      const { tag, attrs, end, closed } = readTag(text, index);
      const element = { tag, attrs, text: '', children: [] };
      if (stack.length) stack.at(-1).children.push(element);
      else if (root) throw new XmlError('второй корневой элемент');
      else root = element;
      if (!closed) stack.push(element);
      index = end;
    }
  }
  if (!root || stack.length) throw new XmlError('документ не завершён');
  return root;
}

export function iterElements(root) {
  const result = [];
  const visit = (element) => {
    result.push(element);
    element.children.forEach(visit);
  };
  visit(root);
  return result;
}
