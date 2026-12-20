#!/usr/bin/env node
// Поиск в локальном индексе CSV/XLSX и группировка строк по явно указанным полям.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { ArgumentParser, runMain } from './cli.mjs';
import { casefold, decodeUtf8, dumps, pyRepr, pySplit, pyStrip } from './py_compat.mjs';
import { SourceError, expandUser, outsideSkill } from './research_common.mjs';
import { XmlError, parseXml } from './xml_lite.mjs';

// Ограничивают этот помощник в памяти, а не охват исследования. Изменяемы для тестов.
export const LIMITS = {
  MAX_INPUT_BYTES: 32 * 1024 * 1024,
  MAX_EXPANDED_BYTES: 128 * 1024 * 1024,
  MAX_ZIP_MEMBERS: 1024,
  MAX_ROWS: 100_000,
  MAX_COLUMNS: 256,
  MAX_CELLS: 1_000_000,
  MAX_LOGICAL_TEXT: 16 * 1024 * 1024,
};

export class TableError extends Error {}

// len() в Python считает кодовые точки, а не единицы UTF-16.
const length = (text) => {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
};

export function readPayload(file) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(expandUser(file), flags);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new TableError('источник должен быть обычным файлом');
    const buffer = Buffer.alloc(Math.min(LIMITS.MAX_INPUT_BYTES + 1, 64 * 1024 * 1024));
    let size = 0;
    while (size < buffer.length) {
      const read = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (read === 0) break;
      size += read;
    }
    if (size > LIMITS.MAX_INPUT_BYTES) throw new TableError('файл превышает лимит локального помощника');
    return buffer.subarray(0, size);
  } finally {
    fs.closeSync(fd);
  }
}

function checkRowSize(rows, columns, cells) {
  if (rows > LIMITS.MAX_ROWS || columns > LIMITS.MAX_COLUMNS || cells > LIMITS.MAX_CELLS) {
    throw new TableError('таблица превышает лимит строк, столбцов или ячеек');
  }
}

function checkTextSize(characters) {
  if (characters > LIMITS.MAX_LOGICAL_TEXT) throw new TableError('таблица превышает лимит логического текста');
}

export const normalize = (value) => pySplit(casefold(value.normalize('NFKC'))).join(' ');

// csv.reader(strict=True) с номером физической строки начала каждой записи.
function csvRows(text) {
  const records = [];
  let record = [];
  let field = '';
  let state = 'start';
  let line = 1;
  let start = 1;
  const endField = () => { record.push(field); field = ''; };
  const newline = (index) => (text[index] === '\r' && text[index + 1] === '\n' ? 2 : 1);
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const isNewline = char === '\n' || char === '\r';
    if (state === 'quoted') {
      if (char === '"') state = 'quote';
      else {
        if (isNewline) {
          const step = newline(index);
          field += text.slice(index, index + step);
          index += step - 1;
          line += 1;
        } else field += char;
      }
      continue;
    }
    if (state === 'quote') {
      if (char === '"') { field += '"'; state = 'quoted'; continue; }
      if (char !== ',' && !isNewline) throw new TableError(`',' expected after '"' (строка ${line})`);
    }
    if (isNewline) {
      if (state === 'start' && record.length === 0) records.push([start, []]);
      else { endField(); records.push([start, record]); }
      record = [];
      state = 'start';
      index += newline(index) - 1;
      line += 1;
      start = line;
    } else if (char === ',') {
      endField();
      state = 'after-comma';
    } else if ((state === 'start' || state === 'after-comma') && char === '"') {
      state = 'quoted';
    } else {
      field += char;
      state = 'field';
    }
  }
  if (state === 'quoted') throw new TableError('unexpected end of data');
  if (state !== 'start' || record.length) { endField(); records.push([start, record]); }
  return records;
}

function readCsv(payload) {
  let text;
  try {
    text = decodeUtf8(payload, { sig: true });
  } catch {
    throw new TableError("'utf-8' codec can't decode the file");
  }
  const records = csvRows(text);
  if (!records.length) throw new TableError('пустой CSV');
  const [, header] = records[0];
  let cells = header.length;
  checkRowSize(1, header.length, cells);
  const headerText = header.reduce((total, value) => total + length(value), 0);
  let textSize = headerText;
  checkTextSize(textSize);
  const result = [];
  for (const [start, row] of records.slice(1)) {
    cells += Math.max(header.length, row.length);
    checkRowSize(result.length + 2, row.length, cells);
    textSize += headerText + row.reduce((total, value) => total + length(value), 0);
    checkTextSize(textSize);
    result.push([start, row]);
  }
  return [header, result, null];
}

// --- XLSX без сторонних пакетов: ZIP через node:zlib и строгий разбор XML ---

const BAD_XLSX = 'некорректный или неподдерживаемый XLSX';

function zipEntries(payload) {
  const minimum = Math.max(0, payload.length - 65557);
  let end = -1;
  for (let index = payload.length - 22; index >= minimum; index -= 1) {
    if (payload.readUInt32LE(index) === 0x06054b50) { end = index; break; }
  }
  if (end < 0) throw new TableError('File is not a zip file');
  const count = payload.readUInt16LE(end + 10);
  let offset = payload.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff) throw new TableError(BAD_XLSX);
  const entries = [];
  for (let number = 0; number < count; number += 1) {
    if (offset + 46 > payload.length || payload.readUInt32LE(offset) !== 0x02014b50) throw new TableError('File is not a zip file');
    const nameLength = payload.readUInt16LE(offset + 28);
    entries.push({
      flags: payload.readUInt16LE(offset + 8),
      method: payload.readUInt16LE(offset + 10),
      compressedSize: payload.readUInt32LE(offset + 20),
      size: payload.readUInt32LE(offset + 24),
      local: payload.readUInt32LE(offset + 42),
      name: payload.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'),
    });
    offset += 46 + nameLength + payload.readUInt16LE(offset + 30) + payload.readUInt16LE(offset + 32);
  }
  return entries;
}

function checkPackage(entries) {
  if (entries.length > LIMITS.MAX_ZIP_MEMBERS
    || entries.reduce((total, item) => total + item.size, 0) > LIMITS.MAX_EXPANDED_BYTES
    || new Set(entries.map((item) => item.name)).size !== entries.length) {
    throw new TableError('XLSX превышает лимит распаковки или содержит повторные части');
  }
  if (entries.some((item) => item.flags & 1)) throw new TableError('зашифрованный XLSX не поддерживается');
}

function readMember(payload, entries, name) {
  const entry = entries.find((item) => item.name === name);
  if (!entry) return null;
  const local = entry.local;
  if (local + 30 > payload.length || payload.readUInt32LE(local) !== 0x04034b50) throw new TableError(BAD_XLSX);
  const start = local + 30 + payload.readUInt16LE(local + 26) + payload.readUInt16LE(local + 28);
  const data = payload.subarray(start, start + entry.compressedSize);
  let content;
  try {
    if (entry.method === 0) content = data;
    else if (entry.method === 8) content = zlib.inflateRawSync(data, { maxOutputLength: entry.size + 1 });
    else throw new TableError(BAD_XLSX);
  } catch (error) {
    if (error instanceof TableError) throw error;
    throw new TableError(BAD_XLSX);
  }
  if (content.length !== entry.size) throw new TableError(BAD_XLSX);
  return content;
}

// Защита как у defusedxml: DTD и объявления сущностей не принимаются.
function xml(content) {
  const text = decodeUtf8(content, { sig: true });
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new TableError(BAD_XLSX);
  return parseXml(text);
}

const local = (tag) => tag.slice(tag.indexOf(':') + 1);
const childrenNamed = (element, name) => element.children.filter((child) => local(child.tag) === name);
const childNamed = (element, name) => element.children.find((child) => local(child.tag) === name);
const attr = (element, name) => {
  for (const [key, value] of Object.entries(element.attrs)) if (key === name || (key.includes(':') && local(key) === name && name !== 'id')) return value;
  return undefined;
};
const relId = (element) => Object.entries(element.attrs).find(([key]) => /(^|:)id$/.test(key) && key !== 'sheetId')?.[1];

function textOf(element, skip = new Set()) {
  if (skip.has(local(element.tag))) return '';
  if (local(element.tag) === 't') return element.text;
  return element.children.map((child) => textOf(child, skip)).join('');
}

function partPath(target) {
  if (target.startsWith('/')) return target.slice(1);
  const parts = [];
  for (const part of ('xl/' + target).split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

// openpyxl.styles.numbers.is_date_format: без кавычек, скобок и экранирования.
function isDateFormat(code) {
  const stripped = code.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, '');
  return /[dmyhs]/i.test(stripped.split(';')[0]);
}

function dateStyles(styles) {
  if (!styles) return new Set();
  const root = xml(styles);
  const custom = new Map();
  const numFmts = childNamed(root, 'numFmts');
  for (const item of numFmts ? childrenNamed(numFmts, 'numFmt') : []) custom.set(Number(attr(item, 'numFmtId')), attr(item, 'formatCode') ?? '');
  const result = new Set();
  const xfs = childNamed(root, 'cellXfs');
  (xfs ? childrenNamed(xfs, 'xf') : []).forEach((xf, index) => {
    const id = Number(attr(xf, 'numFmtId') ?? 0);
    if (BUILTIN_DATE_FORMATS.has(id) || (custom.has(id) && isDateFormat(custom.get(id)))) result.add(index);
  });
  return result;
}

const pad = (value, width = 2) => String(value).padStart(width, '0');

// openpyxl.utils.datetime.from_excel и str() результата: datetime или time.
function excelDate(value, epoch1904) {
  const day = Math.floor(value);
  const milliseconds = Math.round((value - day) * 86400 * 1000);
  const clock = (ms) => {
    const fraction = ms % 1000;
    const seconds = Math.floor(ms / 1000);
    const text = `${pad(Math.floor(seconds / 3600) % 24)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
    return fraction ? `${text}.${pad(fraction * 1000, 6)}` : text;
  };
  if (value >= 0 && value < 1 && milliseconds < 86400 * 1000) return clock(milliseconds);
  let days = day;
  if (!epoch1904 && value > 0 && value < 60) days += 1;
  const base = epoch1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const date = new Date(base + days * 86400000 + milliseconds);
  const ms = date.getUTCHours() * 3600000 + date.getUTCMinutes() * 60000 + date.getUTCSeconds() * 1000 + date.getUTCMilliseconds();
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${clock(ms)}`;
}

// str(float) в Python: целое значение с «.0», показатель степени с двумя цифрами.
function pyFloat(number) {
  if (!Number.isFinite(number)) return number > 0 ? 'inf' : number < 0 ? '-inf' : 'nan';
  if (Number.isInteger(number) && Math.abs(number) < 1e16) return number.toFixed(1);
  return String(number).replace(/e([+-])(\d)$/, 'e$10$2');
}

function cellValue(cell, shared, dates, epoch1904) {
  const type = attr(cell, 't') ?? 'n';
  const v = childNamed(cell, 'v');
  if (type === 'inlineStr') {
    const inline = childNamed(cell, 'is');
    return inline ? textOf(inline, new Set(['rPh'])) : null;
  }
  if (!v) return null;
  const raw = v.text;
  if (type === 's') {
    const index = Number(raw);
    if (!Number.isInteger(index) || index < 0 || index >= shared.length) throw new TableError(BAD_XLSX);
    return shared[index];
  }
  if (type === 'b') return raw === '1' || raw.toLowerCase() === 'true' ? 'True' : 'False';
  if (type === 'str' || type === 'e' || type === 'd') return raw;
  if (!/^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(raw)) throw new TableError(BAD_XLSX);
  const isFloat = /[.eE]/.test(raw);
  const number = Number(raw);
  if (dates.has(Number(attr(cell, 's') ?? 0))) return excelDate(number, epoch1904);
  return isFloat ? pyFloat(number) : BigInt(pyStrip(raw).replace(/^\+/, '')).toString();
}

function columnIndex(letters) {
  let number = 0;
  for (const char of letters) number = number * 26 + (char.charCodeAt(0) - 64);
  return number;
}

function readXlsx(payload, sheet) {
  let entries;
  try {
    entries = zipEntries(payload);
  } catch (error) {
    if (error instanceof TableError) throw error;
    throw new TableError('File is not a zip file');
  }
  checkPackage(entries);
  try {
    const workbook = readMember(payload, entries, 'xl/workbook.xml');
    const rels = readMember(payload, entries, 'xl/_rels/workbook.xml.rels');
    if (!workbook || !rels) throw new TableError(BAD_XLSX);
    const book = xml(workbook);
    const pr = childNamed(book, 'workbookPr');
    const epoch1904 = pr ? ['1', 'true'].includes(attr(pr, 'date1904') ?? '') : false;
    const targets = new Map(childrenNamed(xml(rels), 'Relationship').map((item) => [attr(item, 'Id'), item]));
    const sheetsElement = childNamed(book, 'sheets');
    const sheets = (sheetsElement ? childrenNamed(sheetsElement, 'sheet') : []).map((item) => ({ name: attr(item, 'name'), rel: targets.get(relId(item)) }));
    if (sheet === null && sheets.length !== 1) throw new TableError('укажите --sheet: в книге несколько листов');
    const name = sheet ?? sheets[0].name;
    const chosen = sheets.find((item) => item.name === name);
    if (!chosen) throw new TableError(`лист ${pyRepr(name)} не найден`);
    if (!chosen.rel || !String(attr(chosen.rel, 'Type') ?? '').endsWith('/worksheet')) throw new TableError('выберите лист таблицы, а не диаграммы');
    const sheetXml = readMember(payload, entries, partPath(attr(chosen.rel, 'Target') ?? ''));
    if (!sheetXml) throw new TableError('неподдерживаемый потоковый лист XLSX');
    const sharedXml = readMember(payload, entries, 'xl/sharedStrings.xml');
    const shared = sharedXml ? childrenNamed(xml(sharedXml), 'si').map((item) => textOf(item, new Set(['rPh']))) : [];
    const dates = dateStyles(readMember(payload, entries, 'xl/styles.xml'));
    const data = childNamed(xml(sheetXml), 'sheetData');
    // Порядок строк и ячеек проверяется до выдачи результата: повторные или убывающие
    // адреса не должны молча вытеснять значения. Размеры листа из метаданных не используются.
    const rows = new Map();
    let rowNumber = 0;
    for (const row of data ? childrenNamed(data, 'row') : []) {
      const number = attr(row, 'r') === undefined ? rowNumber + 1 : Number(attr(row, 'r'));
      if (!Number.isInteger(number) || number <= rowNumber) throw new TableError('некорректный порядок строк XLSX');
      checkRowSize(number, 0, 0);
      rowNumber = number;
      let columnNumber = 0;
      const cells = [];
      for (const cell of childrenNamed(row, 'c')) {
        let column = columnNumber + 1;
        let cellRow = rowNumber;
        const reference = attr(cell, 'r');
        if (reference) {
          const match = /^\$?([A-Z]{1,3})\$?([0-9]+)$/.exec(reference.toUpperCase());
          if (!match) throw new TableError('некорректный порядок или адрес ячеек XLSX');
          column = columnIndex(match[1]);
          cellRow = Number(match[2]);
        }
        if (cellRow !== rowNumber || column <= columnNumber) throw new TableError('некорректный порядок или адрес ячеек XLSX');
        checkRowSize(cellRow, column, 0);
        columnNumber = column;
        while (cells.length < column - 1) cells.push({ value: null, formula: false });
        cells.push({ value: cellValue(cell, shared, dates, epoch1904), formula: Boolean(childNamed(cell, 'f')) });
      }
      rows.set(number, cells);
    }
    return [name, rows, rowNumber];
  } catch (error) {
    if (error instanceof TableError) throw error;
    if (error instanceof XmlError || error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError) {
      throw new TableError(BAD_XLSX);
    }
    throw error;
  }
}

function readTableXlsx(payload, sheet) {
  const [name, rows, lastRow] = readXlsx(payload, sheet);
  const rowAt = (number) => rows.get(number) ?? [];
  if (lastRow < 1) throw new TableError('пустой лист');
  const headerRow = rowAt(1);
  checkRowSize(1, headerRow.length, headerRow.length);
  if (headerRow.some((cell) => cell.formula)) throw new TableError('формула в строке 1: сохраните копию со значениями');
  const headerText = headerRow.reduce((total, cell) => total + (cell.value === null ? 0 : length(cell.value)), 0);
  let textSize = headerText;
  checkTextSize(textSize);
  const header = headerRow.map((cell) => (cell.value === null ? '' : pyStrip(cell.value)));
  const result = [];
  let cells = header.length;
  for (let number = 2; number <= lastRow; number += 1) {
    const row = rowAt(number);
    cells += Math.max(header.length, row.length);
    checkRowSize(number, row.length, cells);
    // Каждое раскрытое вхождение общей строки и повтор имён полей в каждой строке.
    textSize += headerText + row.reduce((total, cell) => total + (cell.value === null ? 0 : length(cell.value)), 0);
    checkTextSize(textSize);
    if (row.some((cell) => cell.formula)) throw new TableError(`формула в строке ${number}: сохраните копию со значениями`);
    result.push([number, row.map((cell) => cell.value ?? '')]);
  }
  return [header, result, name];
}

// Хвостовая запятая или отформатированные пустые ячейки XLSX — не столбцы.
function dropTrailingEmpty(values) {
  let end = values.length;
  while (end && !pyStrip(String(values[end - 1]))) end -= 1;
  return values.slice(0, end);
}

// Число JSON с исходной записью: Python различает int и float.
class JsonNumber {
  constructor(text) {
    this.text = text;
    this.isFloat = /[.eE]/.test(text) || ['NaN', 'Infinity', '-Infinity'].includes(text);
  }

  get finite() {
    return !this.isFloat || Number.isFinite(Number(this.text));
  }

  toString() {
    return this.isFloat ? pyFloatRepr(Number(this.text)) : BigInt(this.text).toString();
  }
}

// repr(float) в Python: кратчайшие цифры, экспонента при порядке < -4 или ≥ 16.
export function pyFloatRepr(value) {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
  if (value === 0) return Object.is(value, -0) ? '-0.0' : '0.0';
  const sign = value < 0 ? '-' : '';
  const [mantissa, exponentText] = Math.abs(value).toExponential().split('e');
  const digits = mantissa.replace('.', '');
  const exponent = parseInt(exponentText, 10);
  if (exponent >= -4 && exponent < 16) {
    if (exponent < 0) return sign + '0.' + '0'.repeat(-exponent - 1) + digits;
    const whole = digits.padEnd(exponent + 1, '0');
    const fraction = digits.slice(exponent + 1);
    return sign + whole.slice(0, exponent + 1) + '.' + (fraction || '0');
  }
  const body = digits.length > 1 ? digits[0] + '.' + digits.slice(1) : digits;
  return sign + body + 'e' + (exponent < 0 ? '-' : '+') + String(Math.abs(exponent)).padStart(2, '0');
}

// json.loads с object_pairs_hook, запрещающим повторные ключи; объекты — массивы пар.
function parseJsonPairs(text) {
  let at = 0;
  const fail = (message, position = at) => {
    const before = text.slice(0, position);
    const line = before.split('\n').length;
    const column = position - before.lastIndexOf('\n');
    throw new TableError(`${message}: line ${line} column ${column} (char ${position})`);
  };
  const space = () => { while (at < text.length && ' \t\n\r'.includes(text[at])) at += 1; };
  const string = () => {
    at += 1;
    let result = '';
    for (;;) {
      if (at >= text.length) fail('Unterminated string starting at');
      const char = text[at];
      if (char === '"') { at += 1; return result; }
      if (char < ' ') fail('Invalid control character at');
      if (char !== '\\') { result += char; at += 1; continue; }
      const escape = text[at + 1];
      const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
      if (escape in simple) { result += simple[escape]; at += 2; continue; }
      if (escape !== 'u' || !/^[0-9a-fA-F]{4}$/.test(text.slice(at + 2, at + 6))) fail('Invalid \\escape');
      result += String.fromCharCode(parseInt(text.slice(at + 2, at + 6), 16));
      at += 6;
    }
  };
  const value = () => {
    space();
    const char = text[at];
    if (char === '"') return string();
    if (char === '{') {
      at += 1;
      const pairs = [];
      const seen = new Set();
      space();
      if (text[at] === '}') { at += 1; return { pairs }; }
      for (;;) {
        space();
        if (text[at] !== '"') fail('Expecting property name enclosed in double quotes');
        const key = string();
        space();
        if (text[at] !== ':') fail("Expecting ':' delimiter");
        at += 1;
        const item = value();
        if (seen.has(key)) throw new TableError(`повторяющийся ключ JSON: ${pyRepr(key)}`);
        seen.add(key);
        pairs.push([key, item]);
        space();
        if (text[at] === '}') { at += 1; return { pairs }; }
        if (text[at] !== ',') fail("Expecting ',' delimiter");
        at += 1;
      }
    }
    if (char === '[') {
      at += 1;
      const items = [];
      space();
      if (text[at] === ']') { at += 1; return items; }
      for (;;) {
        items.push(value());
        space();
        if (text[at] === ']') { at += 1; return items; }
        if (text[at] !== ',') fail("Expecting ',' delimiter");
        at += 1;
      }
    }
    for (const [word, result] of [['true', true], ['false', false], ['null', null]]) {
      if (text.startsWith(word, at)) { at += word.length; return result; }
    }
    const number = /^(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?|NaN|-?Infinity)/.exec(text.slice(at));
    if (!number) fail('Expecting value');
    at += number[0].length;
    return new JsonNumber(number[0]);
  };
  const result = value();
  space();
  if (at !== text.length) fail('Extra data');
  return result;
}

const isJsonObject = (item) => item !== null && typeof item === 'object' && Array.isArray(item.pairs);
const pyText = (item) => (item === true ? 'True' : item === false ? 'False' : String(item));

function readJsonTable(payload, recordsKey) {
  let data = parseJsonPairs(decodeUtf8(payload, { sig: true }));
  if (recordsKey !== null) {
    const pair = isJsonObject(data) ? data.pairs.find(([key]) => key === recordsKey) : undefined;
    if (!pair) throw new TableError(`нет массива JSON: ${pyRepr(recordsKey)}`);
    data = pair[1];
  }
  if (!Array.isArray(data)) throw new TableError('JSON должен быть массивом записей; для объекта укажите --records-key');
  if (data.length > LIMITS.MAX_ROWS) throw new TableError('JSON превышает лимит записей');
  const header = [];
  const seen = new Set();
  let textSize = 0;
  for (const [index, row] of data.entries()) {
    if (!isJsonObject(row)) throw new TableError(`запись JSON ${index}: ожидался объект`);
    for (const [key, item] of row.pairs) {
      if (!pyStrip(key)) throw new TableError(`запись JSON ${index}: пустой ключ`);
      if (key !== pyStrip(key)) throw new TableError(`запись JSON ${index}: пробелы по краям ключа ${pyRepr(key)}`);
      if (Array.isArray(item) || isJsonObject(item)) {
        throw new TableError(`запись JSON ${index}, поле ${pyRepr(key)}: поддерживаются только скалярные значения`);
      }
      if (item instanceof JsonNumber && !item.finite) throw new TableError(`запись JSON ${index}, поле ${pyRepr(key)}: недопустимое число`);
      if (!key.isWellFormed() || (typeof item === 'string' && !item.isWellFormed())) {
        throw new TableError(`запись JSON ${index}: непарный символ Unicode`);
      }
      if (!seen.has(key)) {
        seen.add(key);
        header.push(key);
        if (header.length > LIMITS.MAX_COLUMNS) throw new TableError('JSON превышает лимит столбцов');
      }
      textSize += item === null ? 0 : length(pyText(item));
      if (textSize > LIMITS.MAX_LOGICAL_TEXT) throw new TableError('JSON превышает лимит текста');
    }
  }
  if (!header.length) throw new TableError('пустой JSON или записи без полей');
  if (data.length * header.length > LIMITS.MAX_CELLS) throw new TableError('JSON превышает лимит ячеек');
  // Разреженный ввод всё равно разворачивает каждый заголовок в каждой строке вывода.
  textSize += data.length * header.reduce((total, key) => total + length(key), 0);
  if (textSize > LIMITS.MAX_LOGICAL_TEXT) throw new TableError('JSON превышает лимит текста');
  const rows = data.map((row, index) => {
    const values = new Map(row.pairs);
    return [index + 1, header.map((key) => (values.get(key) == null ? '' : pyText(values.get(key))))];
  });
  return [header, rows, null];
}

function readTable(file, payload, sheet, recordsKey = null) {
  const suffix = path.extname(file).toLowerCase();
  if (suffix !== '.json' && recordsKey !== null) throw new TableError('--records-key применяется только к JSON');
  if (suffix === '.json') {
    if (sheet !== null) throw new TableError('--sheet применяется только к XLSX');
    return readJsonTable(payload, recordsKey);
  }
  if (suffix === '.csv') {
    if (sheet !== null) throw new TableError('--sheet применяется только к XLSX');
    return readCsv(payload);
  }
  if (suffix !== '.xlsx') throw new TableError('поддерживаются CSV, XLSX и JSON');
  return readTableXlsx(payload, sheet);
}

export function analyze(file, rawSheet, nameColumns, variants, groupColumns, contains = false, recordsKey = null) {
  const isJson = path.extname(String(file)).toLowerCase() === '.json';
  const payload = readPayload(file);
  const [rawHeader, sourceRows, sheet] = readTable(file, payload, rawSheet ?? null, recordsKey ?? null);
  const header = dropTrailingEmpty(rawHeader).map((name) => pyStrip(name));
  if (header.some((name) => !name) || new Set(header).size !== header.length) {
    throw new TableError('заголовки должны быть непустыми и уникальными');
  }
  if (new Set(nameColumns).size !== nameColumns.length || new Set(groupColumns).size !== groupColumns.length) {
    throw new TableError('столбец повторяется');
  }
  const missing = [...nameColumns, ...groupColumns].filter((name) => !header.includes(name));
  if (missing.length) throw new TableError('нет столбцов: ' + missing.join(', '));
  const terms = [...new Set(variants.map(normalize))];
  if (!terms.length || terms.includes('')) throw new TableError('укажите непустые варианты поиска');
  const rows = [];
  let examined = 0;
  const emptySearchFields = Object.fromEntries(nameColumns.map((column) => [column, 0]));
  for (const [number, sourceValues] of sourceRows) {
    let rawValues = sourceValues;
    if (!isJson) {
      rawValues = dropTrailingEmpty(rawValues);
      if (!rawValues.length) continue;
    }
    examined += 1;
    if (rawValues.length > header.length) throw new TableError(`строка ${number}: полей больше, чем заголовков`);
    const values = [...rawValues, ...Array(header.length - rawValues.length).fill('')];
    const data = Object.fromEntries(header.map((name, index) => [name, values[index]]));
    const searchValues = Object.keys(emptySearchFields).map((column) => [column, normalize(data[column])]);
    for (const [column, value] of searchValues) if (!value) emptySearchFields[column] += 1;
    const found = [];
    const matchedColumns = new Set();
    for (const term of terms) {
      const matches = searchValues.filter(([, value]) => (contains ? value.includes(term) : term === value)).map(([column]) => column);
      if (matches.length) {
        found.push(term);
        for (const column of matches) matchedColumns.add(column);
      }
    }
    if (!found.length && !groupColumns.length) continue;
    const key = groupColumns.map((column) => normalize(data[column]));
    const entry = { row: number, values: data, matched_variants: found,
      matched_columns: searchValues.map(([column]) => column).filter((column) => matchedColumns.has(column)), key };
    if (isJson) entry.record_index = number - 1;
    rows.push(entry);
  }
  const buckets = new Map();
  const ungrouped = [];
  for (const row of rows) {
    const { key } = row;
    delete row.key;
    if (groupColumns.length && key.every(Boolean)) {
      const id = JSON.stringify(key);
      if (!buckets.has(id)) buckets.set(id, { key, entries: [] });
      buckets.get(id).entries.push(row);
    } else if (row.matched_variants.length) ungrouped.push(row);
  }
  const groups = [...buckets.values()]
    .filter(({ entries }) => entries.some((entry) => entry.matched_variants.length))
    .map(({ key, entries }) => ({ key: Object.fromEntries(groupColumns.map((column, index) => [column, key[index]])), rows: entries }));
  const result = {
    source: { file: String(file), sha256: createHash('sha256').update(payload).digest('hex'), sheet },
    search: { columns: nameColumns, variants, mode: contains ? 'contains' : 'exact', group_by: groupColumns },
    rows_examined: examined, groups, ungrouped_matches: ungrouped,
    notice: 'Группы — совпадения полей, а не установленные личности или родство. Проверьте исходные записи и охват.',
  };
  if (isJson) {
    result.source.records_key = recordsKey ?? null;
    result.empty_search_fields = emptySearchFields;
  }
  return result;
}

// Граница вывода дела та же, что у других помощников, но запись только в новый файл:
// результат никогда не заменяет существующий источник, вывод или висячую ссылку.
export function writeNewResult(file, encoded) {
  outsideSkill(file);
  const absolute = path.resolve(expandUser(String(file)));
  const destination = path.join(fs.realpathSync.native(path.dirname(absolute)), path.basename(absolute));
  const temporary = path.join(path.dirname(destination), `.table-${randomBytes(6).toString('hex')}`);
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, encoded);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export async function main(argv, { stdout = (text) => process.stdout.write(text), stderr = (text) => process.stderr.write(text) } = {}) {
  const parser = new ArgumentParser({ description: 'Поиск в локальном индексе CSV/XLSX/JSON и группировка строк по выбранным полям.' });
  parser.addArgument({ name: 'file' });
  parser.addArgument({ flag: '--sheet', help: 'имя листа XLSX' });
  parser.addArgument({ flag: '--records-key', help: 'ключ массива записей в объекте JSON; для корневого массива не нужен' });
  parser.addArgument({ flag: '--name-column', action: 'append', required: true, help: 'столбец поиска; можно повторить' });
  parser.addArgument({ flag: '--variant', action: 'append', required: true, help: 'вариант написания; можно повторить' });
  parser.addArgument({ flag: '--group-by', action: 'append', default: [], help: 'поле группировки; можно повторить' });
  parser.addArgument({ flag: '--contains', action: 'store_true', help: 'искать подстроку вместо полного совпадения поля' });
  parser.addArgument({ flag: '--out', help: 'новый JSON-файл; существующие файлы не перезаписываются' });
  const args = parser.parse(argv);
  try {
    const result = analyze(args.file, args.sheet, args.name_column, args.variant, args.group_by, args.contains, args.records_key);
    const encoded = dumps(result, { indent: 2 }) + '\n';
    if (args.out) writeNewResult(args.out, Buffer.from(encoded, 'utf8'));
    else stdout(encoded);
  } catch (error) {
    if (error instanceof TableError || error instanceof SourceError || error instanceof RangeError) stderr(`Ошибка: ${error.message}\n`);
    else if (error.code) stderr(`Ошибка: [${error.code}] ${error.message}\n`);
    else throw error;
    return 2;
  }
  return 0;
}

runMain(import.meta.url, main);
