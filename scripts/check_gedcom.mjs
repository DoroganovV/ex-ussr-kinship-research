#!/usr/bin/env node
// Проверяет отдельные правила экспорта GEDCOM в UTF-8 и, по желанию, связи с реестрами дела.
// Это не полная проверка схемы, календарей, доказательств или импорта.
import fs from 'node:fs';
import path from 'node:path';

import { duplicateIds, readCsv } from './audit_evidence.mjs';
import { ArgumentParser, runMain } from './cli.mjs';
import { casefold, compareStrings, dumps, pyRepr, pyStrip, sortedStrings } from './py_compat.mjs';
import { expandUser, resolvePath } from './research_common.mjs';

const ESTABLISHED = new Set(['single-source', 'corroborated', 'strongly-corroborated']);

export const POINTER_TARGETS = {
  FAMC: 'FAM', FAMS: 'FAM',
  HUSB: 'INDI', WIFE: 'INDI', CHIL: 'INDI', ASSO: 'INDI', ALIA: 'INDI',
  SUBM: 'SUBM', ANCI: 'SUBM', DESI: 'SUBM', SUBN: 'SUBN',
  SOUR: 'SOUR', REPO: 'REPO', OBJE: 'OBJE', NOTE: 'NOTE', SNOTE: 'SNOTE',
};

const EVENT_TAGS = new Set([
  'BIRT', 'CHR', 'BAPM', 'DEAT', 'BURI', 'CREM', 'ADOP', 'CENS', 'EMIG', 'IMMI', 'NATU',
  'RESI', 'OCCU', 'RELI', 'EDUC', 'EVEN', 'MARR', 'MARB', 'ENGA', 'DIV', 'ANUL',
]);

const GREG = 'JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC';
const HEB = 'TSH|CSH|KSL|TVT|SHV|ADR|ADS|NSN|IYR|SVN|TMZ|AAV|ELL';
const FREN = 'VEND|BRUM|FRIM|NIVO|PLUV|VENT|GERM|FLOR|PRAI|MESS|THER|FRUC|COMP';
const DAY_551 = '(?:0?[1-9]|[12][0-9]|3[01])';

// re.fullmatch: якоря вокруг всего выражения; «s», чтобы «.» принимала любой символ значения, как в Python.
const full = (source) => new RegExp(`^(?:${source})$`, 's');

function date551() {
  const day = DAY_551;
  const year = '[0-9]{3,4}';
  const dual = year + '(?:/[0-9]{2})?';
  const greg = `(?:(?:${day} )?(?:${GREG}) ${dual}|${dual}(?: B\\.C\\.)?)`;
  const julian = `(?:(?:${day} )?(?:${GREG}) ${year}|${year}(?: B\\.C\\.)?)`;
  const hebrew = `(?:(?:${day} )?(?:${HEB}) ${year}|${year}(?: B\\.C\\.)?)`;
  const french = `(?:(?:${day} )?(?:${FREN}) ${year}|${year}(?: B\\.C\\.)?)`;
  const date = `(?:(?:@#DGREGORIAN@ )?${greg}|@#DJULIAN@ ${julian}|@#DHEBREW@ ${hebrew}`
    + `|@#DFRENCH R@ ${french}|@#D(?:ROMAN|UNKNOWN)@ [^ ].*?)`;
  return full(`${date}|FROM ${date}(?: TO ${date})?|TO ${date}|BEF ${date}|AFT ${date}`
    + `|BET ${date} AND ${date}|(?:ABT|CAL|EST) ${date}|INT ${date} \\(.*\\)|\\(.*\\)`);
}

function date7() {
  const ext = '_[A-Z0-9_]+';
  const cal = `(?:GREGORIAN|JULIAN|FRENCH_R|HEBREW|${ext})`;
  const month = `(?:${GREG}|${HEB}|${FREN}|${ext})`;
  const date = `(?:${cal} )?(?:(?:[0-9]+ )?${month} )?[0-9]+(?: (?:BCE|${ext}))?`;
  return full(`|${date}|TO ${date}|FROM ${date}(?: TO ${date})?|BET ${date} AND ${date}`
    + `|(?:BEF|AFT) ${date}|(?:ABT|CAL|EST) ${date}`);
}

const DATE_VALUE = { '5.5.1': date551(), 7: date7() };
const DATE_EXACT = { '5.5.1': full(`${DAY_551} (?:${GREG}) [0-9]+(?:/[0-9]{2})?`), 7: full(`0*${DAY_551} (?:${GREG}) [0-9]+`) };
const LEVEL = { '5.5.1': full('0|[1-9][0-9]?'), 7: full('0|[1-9][0-9]*') };
const XREF = { '5.5.1': full('@[A-Za-z0-9][^@]{0,19}@'), 7: full('@[A-Z0-9_]+@') };
const TAG = { '5.5.1': full('[A-Za-z0-9_]{1,31}'), 7: full('_[A-Z0-9_]+|[A-Z][A-Z0-9_]*') };
const LINE = /^(?<level>[0-9]+) (?:(?<xref>@[^@ ]+@) )?(?<tag>[^ ]+)(?: (?<value>.*))?$/s;
const ANY_POINTER = full('@[^@# ][^@ ]*@');
const CONC_PREFIX = /^[ \t]*[0-9]+ CONC /;
const SUPPORTED = new Set(['5.5.1', '7']);
const PY_WHITESPACE = new RegExp('^[\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+');

const codePoints = (text) => {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
};

class Node {
  constructor(line, rawLevel, xref, tag, value) {
    this.line = line;
    this.raw_level = rawLevel;
    this.level = Number(rawLevel);
    this.levelText = BigInt(rawLevel).toString();
    this.xref = xref ?? null;
    this.tag = tag;
    this.value = value ?? null;
    this.children = [];
    this.parent = null;
  }

  first(tag) {
    return this.children.find((child) => child.tag === tag) ?? null;
  }

  values(tag) {
    return this.children.filter((child) => child.tag === tag && child.value).map((child) => child.value);
  }
}

// Пары [строка, длина перевода строки]; GEDCOM допускает CR, LF и CRLF.
export function splitLines(text) {
  return (text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? []).map((piece) => {
    const line = piece.replace(/[\r\n]+$/, '');
    return [line, piece.length - line.length];
  });
}

function splitByteLines(raw) {
  const lines = [];
  let start = 0;
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] === 0x0a || raw[index] === 0x0d) {
      const end = raw[index] === 0x0d && raw[index + 1] === 0x0a ? index + 2 : index + 1;
      lines.push(raw.subarray(start, end));
      start = end;
      index = end - 1;
    }
  }
  if (start < raw.length) lines.push(raw.subarray(start));
  return lines;
}

// Проверка UTF-8 по таблице Unicode, как у строгого декодера Python:
// invalidAt — начало первой ошибочной последовательности, tail — длина незавершённого допустимого хвоста.
function utf8Scan(bytes) {
  for (let index = 0; index < bytes.length;) {
    const lead = bytes[index];
    let size;
    let low = 0x80;
    let high = 0xbf;
    if (lead < 0x80) { index += 1; continue; }
    if (lead >= 0xc2 && lead <= 0xdf) size = 2;
    else if (lead === 0xe0) { size = 3; low = 0xa0; } else if (lead >= 0xe1 && lead <= 0xec) size = 3;
    else if (lead === 0xed) { size = 3; high = 0x9f; } else if (lead === 0xee || lead === 0xef) size = 3;
    else if (lead === 0xf0) { size = 4; low = 0x90; } else if (lead >= 0xf1 && lead <= 0xf3) size = 4;
    else if (lead === 0xf4) { size = 4; high = 0x8f; } else return { invalidAt: index, tail: 0 };
    for (let offset = 1; offset < size; offset += 1) {
      if (index + offset >= bytes.length) return { invalidAt: -1, tail: bytes.length - index };
      const byte = bytes[index + offset];
      const [min, max] = offset === 1 ? [low, high] : [0x80, 0xbf];
      if (byte < min || byte > max) return { invalidAt: index, tail: 0 };
    }
    index += size;
  }
  return { invalidAt: -1, tail: 0 };
}

// Длина незавершённой последовательности UTF-8 в конце data или 0.
function cutUtf8Tail(data) {
  const { invalidAt, tail } = utf8Scan(data);
  return invalidAt >= 0 ? 0 : tail;
}

// Завершают ли первые байты value обрезанную последовательность tail.
function completesUtf8(tail, value) {
  for (let size = 1; size < 4; size += 1) {
    const { invalidAt, tail: rest } = utf8Scan(Buffer.concat([tail, value.subarray(0, size)]));
    if (invalidAt < 0 && rest === 0) return true;
  }
  return false;
}

// Восстанавливает символы на соседних границах продолжения для проверки.
export function joinConcSplitCharacters(raw) {
  // Однобайтовое чтение сохраняет строки, уровни и теги, не принимая
  // нераскодированные значения за текст.
  const records = parse(raw.toString('latin1'), [], []);
  if (detectVersion(records) !== '5.5.1') return [raw, []];
  const char = records[0].first('CHAR');
  if (char === null || char.value !== 'UTF-8') return [raw, []];
  const nodes = new Map(walk(records).map((node) => [node.line, node]));
  const lines = splitByteLines(raw);
  const joined = [];
  for (let index = 0; index < lines.length - 1; index += 1) {
    const conc = CONC_PREFIX.exec(lines[index + 1].toString('latin1'));
    if (!conc) continue;
    const previous = nodes.get(index + 1);
    const current = nodes.get(index + 2);
    if (!previous || !previous.value || !current || current.parent === null) continue;
    if (current.level !== current.parent.level + 1) continue;
    const sameValue = ['CONC', 'CONT'].includes(previous.tag)
      ? current.parent === previous.parent && current.level === previous.level
      : current.parent === previous && current.level === previous.level + 1;
    if (!sameValue) continue;
    let bodyEnd = lines[index].length;
    while (bodyEnd > 0 && (lines[index][bodyEnd - 1] === 0x0a || lines[index][bodyEnd - 1] === 0x0d)) bodyEnd -= 1;
    const body = lines[index].subarray(0, bodyEnd);
    const cut = cutUtf8Tail(body);
    const prefix = lines[index + 1].subarray(0, conc[0].length);
    const value = lines[index + 1].subarray(conc[0].length);
    if (cut && completesUtf8(body.subarray(body.length - cut), value)) {
      // Пара сохраняет исходную длину в байтах: нераскодированный хвост переходит
      // в следующее значение, и смещения дальше не меняются.
      lines[index] = Buffer.concat([body.subarray(0, body.length - cut), lines[index].subarray(bodyEnd)]);
      lines[index + 1] = Buffer.concat([prefix, body.subarray(body.length - cut), value]);
      joined.push(index + 2);
    }
  }
  return [Buffer.concat(lines), joined];
}

export function detectVersion(records) {
  const head = records.length && records[0].tag === 'HEAD' ? records[0] : null;
  const gedc = head ? head.first('GEDC') : null;
  const vers = gedc ? gedc.first('VERS') : null;
  if (vers === null || !vers.value) return null;
  if (vers.value === '5.5.1') return '5.5.1';
  if (/^7\.[0-9]+(?:\.[0-9]+)?$/.test(vers.value)) return '7';
  return vers.value;
}

export function parse(text, errors, warnings) {
  const records = [];
  const stack = [];
  splitLines(text).forEach(([rawLine], index) => {
    const number = index + 1;
    let line = rawLine;
    if (!pyStrip(line)) {
      warnings.push(`строка ${number}: пустая строка`);
      return;
    }
    if (PY_WHITESPACE.test(line)) {
      warnings.push(`строка ${number}: пробел или табуляция в начале строки`);
      line = line.replace(PY_WHITESPACE, '');
    }
    const match = LINE.exec(line);
    if (!match) {
      errors.push(`строка ${number}: не разбирается как строка GEDCOM: ${pyRepr([...line].slice(0, 60).join(''))}`);
      return;
    }
    // int() в Python отказывается разбирать строки длиннее 4300 цифр.
    if (match.groups.level.length > 4300) {
      errors.push(`строка ${number}: номер уровня не может быть разобран`);
      return;
    }
    const node = new Node(number, match.groups.level, match.groups.xref, match.groups.tag, match.groups.value);
    const { level } = node;
    while (stack.length && stack.at(-1).level >= level) stack.pop();
    if (level === 0) records.push(node);
    else if (!stack.length) {
      errors.push(`строка ${number}: уровень ${node.levelText} без записи уровня 0`);
      return;
    } else {
      if (level > stack.at(-1).level + 1) errors.push(`строка ${number}: уровень ${node.levelText} после уровня ${stack.at(-1).levelText}`);
      node.parent = stack.at(-1);
      stack.at(-1).children.push(node);
    }
    stack.push(node);
  });
  return records;
}

// Обход в глубину без рекурсии: глубокие деревья расширений не исчерпывают стек.
export function walk(nodes) {
  const result = [];
  const pending = [...nodes].reverse();
  while (pending.length) {
    const node = pending.pop();
    result.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) pending.push(node.children[index]);
  }
  return result;
}

function checkSyntax(nodes, lines, version, errors, warnings, joined) {
  if (!SUPPORTED.has(version)) return;
  const uncheckedDates = [];
  for (const node of nodes) {
    const where = `строка ${node.line}`;
    if (!LEVEL[version].test(node.raw_level)) errors.push(`${where}: недопустимый номер уровня ${node.raw_level}`);
    if (!TAG[version].test(node.tag)) errors.push(`${where}: недопустимый тег ${pyRepr(node.tag)}`);
    if (node.xref && !XREF[version].test(node.xref)) errors.push(`${where}: недопустимый XREF ${node.xref}`);
    if (version === '7' && node.xref === '@VOID@') errors.push(`${where}: @VOID@ допустим как указатель, но не как XREF записи`);
    if (node.xref && node.level) errors.push(`${where}: XREF ${node.xref} допускается только у записи уровня 0`);
    const value = node.value ?? '';
    const pointer = Boolean(value) && XREF[version].test(value);
    if (node.tag === 'DATE') {
      const { parent } = node;
      const eventDate = parent !== null && EVENT_TAGS.has(parent.tag) && parent.parent !== null && ['INDI', 'FAM'].includes(parent.parent.tag);
      const exactDate = parent !== null && ((parent.tag === 'HEAD' && parent.level === 0) || (parent.tag === 'CHAN' && parent.level === 1));
      if (exactDate) {
        if (!DATE_EXACT[version].test(value)) {
          errors.push(`${where}: ${parent.tag}.DATE требует точную дату GEDCOM ${version} в форме дня, месяца и года`);
        } else if (version === '5.5.1' && !DATE_VALUE[version].test(value)) {
          warnings.push(`${where}: ${parent.tag}.DATE ${pyRepr(value)}: год вне проверяемого `
            + 'диапазона дат событий (3–4 цифры); сверьте со спецификацией 5.5.1');
        }
      } else if (!eventDate) uncheckedDates.push(`${node.line} (${parent ? parent.tag : 'уровень 0'})`);
      else if (!DATE_VALUE[version].test(value)) {
        const hint = version === '5.5.1' ? '; текстовую дату заключите в скобки или используйте ABT, BEF, AFT, BET' : '';
        errors.push(`${where}: дата ${pyRepr(value)} не соответствует проверяемому формату GEDCOM ${version}${hint}`);
      }
    }
    if (version === '5.5.1' && !pointer && value.replace(/@@|@#[^@]*@/g, '').includes('@')) {
      warnings.push(`${where}: одиночный @ в тексте; в 5.5.1 его удваивают (@@)`);
    }
    if (version === '7' && value.startsWith('@') && !pointer && !value.startsWith('@@')) {
      errors.push(`${where}: значение начинается с @; в GEDCOM 7 начальный @ удваивают`);
    }
    if (version === '7' && node.tag === 'CONC') errors.push(`${where}: CONC нет в GEDCOM 7; длинный текст пишут одной строкой`);
    if (version === '7' && node.tag === 'NOTE' && (node.level === 0 || pointer)) {
      errors.push(`${where}: в GEDCOM 7 общая заметка и ссылка на неё используют SNOTE, не NOTE`);
    }
    if (version === '5.5.1' && node.tag === 'SNOTE') errors.push(`${where}: SNOTE относится к GEDCOM 7, не к 5.5.1`);
  }
  if (uncheckedDates.length) {
    const locations = uncheckedDates.slice(0, 20).join(', ');
    const more = uncheckedDates.length > 20 ? ` и ещё ${uncheckedDates.length - 20}` : '';
    warnings.push(`Сверьте по спецификации DATE вне поддерживаемых контекстов. Строки ${locations}${more}.`);
  }
  if (version === '5.5.1') {
    lines.forEach(([line, terminator], index) => {
      const size = codePoints(line) + terminator;
      if (size > 255) errors.push(`строка ${index + 1}: ${size} символов, в 5.5.1 не больше 255`);
    });
    const values = new Map(nodes.map((node) => [node.line, node.value ?? '']));
    for (const node of nodes) {
      if (node.tag === 'CONC' && !joined.has(node.line)
        && ((values.get(node.line) ?? '').startsWith(' ') || (values.get(node.line - 1) ?? '').endsWith(' '))) {
        warnings.push(`строка ${node.line}: CONC разрывает текст на пробеле; часть программ его теряет`);
      }
    }
  }
}

function checkHeader(records, version, text, errors) {
  if (!records.length) {
    errors.push('файл не содержит записей');
    return;
  }
  if (records[0].tag !== 'HEAD') errors.push(`строка ${records[0].line}: первая запись должна быть HEAD`);
  if (records.at(-1).tag !== 'TRLR') errors.push(`строка ${records.at(-1).line}: последняя запись должна быть TRLR`);
  for (const tag of ['HEAD', 'TRLR']) {
    if (records.filter((record) => record.tag === tag).length !== 1) errors.push(`в файле должна быть ровно одна запись ${tag}`);
  }
  for (const record of records) {
    if (['HEAD', 'TRLR'].includes(record.tag) && (record.xref || record.value !== null)) {
      errors.push(`строка ${record.line}: ${record.tag} не имеет XREF или значения`);
    }
    if (record.tag === 'TRLR' && record.children.length) errors.push(`строка ${record.line}: TRLR не имеет подструктур`);
  }
  for (const record of records.slice(0, -1)) if (record.tag === 'TRLR') errors.push(`строка ${record.line}: TRLR не в конце файла`);
  if (version === null) {
    errors.push('в HEAD нет GEDC.VERS: версия файла не указана');
    return;
  }
  if (!SUPPORTED.has(version)) {
    errors.push(`версия ${pyRepr(version)} не поддерживается проверкой; проверены только общие правила`);
    return;
  }
  const head = records[0].tag === 'HEAD' ? records[0] : null;
  if (version === '5.5.1' && head !== null) {
    const gedc = head.first('GEDC');
    for (const tag of ['SOUR', 'SUBM', 'CHAR']) if (head.first(tag) === null) errors.push(`в HEAD нет обязательного ${tag} для 5.5.1`);
    const form = gedc ? gedc.first('FORM') : null;
    if (form === null || form.value !== 'LINEAGE-LINKED') errors.push('в HEAD.GEDC нет FORM LINEAGE-LINKED, обязательного для 5.5.1');
    const char = head.first('CHAR');
    if (char !== null && char.value !== 'UTF-8' && !/^[\x00-\x7f]*$/.test(text)) {
      errors.push(`HEAD.CHAR ${char.value === null ? 'None' : pyRepr(char.value)}, а файл содержит символы вне ASCII; укажите UTF-8`);
    }
  }
}

function unassertedFamc(link) {
  const status = link.first('STAT');
  return Boolean(status && ['CHALLENGED', 'DISPROVEN'].includes((status.value ?? '').toUpperCase()));
}

const RECORD_URIS_7 = Object.fromEntries(['FAM', 'INDI', 'OBJE', 'REPO', 'SNOTE', 'SOUR', 'SUBM']
  .map((tag) => [`https://gedcom.io/terms/v7/record-${tag}`, tag]));

function checkLinks(records, version, errors) {
  const pointerSyntax = XREF[version ?? ''] ?? ANY_POINTER;
  // Расширенные записи GEDCOM 7 (HEAD.SCHMA.TAG _ALIAS URI) — псевдонимы стандартных записей.
  const recordAliases = new Map();
  const schema = version === '7' && records.length && records[0].tag === 'HEAD' ? records[0].first('SCHMA') : null;
  if (schema) {
    for (const definition of schema.values('TAG')) {
      const space = definition.indexOf(' ');
      const alias = space < 0 ? definition : definition.slice(0, space);
      const uri = space < 0 ? '' : definition.slice(space + 1);
      if (alias.startsWith('_') && Object.hasOwn(RECORD_URIS_7, uri)) {
        if (!recordAliases.has(alias)) recordAliases.set(alias, new Set());
        recordAliases.get(alias).add(RECORD_URIS_7[uri]);
      }
    }
  }
  const aliasOf = (tag, expected) => {
    const targets = recordAliases.get(tag);
    return Boolean(targets) && targets.size === 1 && targets.has(expected);
  };
  const defined = new Map();
  for (const record of records) {
    if (!record.xref) continue;
    if (defined.has(record.xref)) errors.push(`строка ${record.line}: XREF ${record.xref} уже объявлен в строке ${defined.get(record.xref).line}`);
    else defined.set(record.xref, record);
  }
  for (const node of walk(records)) {
    const value = node.value ?? '';
    if (!node.level || !pointerSyntax.test(value)) continue;
    if (version === '7' && value === '@VOID@') continue;
    const target = defined.get(value);
    if (!target) {
      errors.push(`строка ${node.line}: ссылка ${node.tag} ${value} не найдена`);
      continue;
    }
    // В GEDCOM 7 NOTE-указатель уже диагностирован как ошибка версии.
    const expected = version === '7' && node.tag === 'NOTE' ? null : POINTER_TARGETS[node.tag] ?? null;
    if (expected && target.tag !== expected && !aliasOf(target.tag, expected)) errors.push(`строка ${node.line}: ${node.tag} ${value} указывает на ${target.tag}, ожидается ${expected}`);
  }
  for (const record of records) {
    if (record.tag === 'FAM' && record.xref) {
      for (const role of ['HUSB', 'WIFE', 'CHIL']) {
        const back = role === 'CHIL' ? 'FAMC' : 'FAMS';
        for (const person of record.values(role)) {
          const target = defined.get(person);
          if (target && target.tag === 'INDI' && !target.values(back).includes(record.xref)) {
            errors.push(`${record.xref} ${role} ${person}: у ${person} нет ${back} ${record.xref}`);
          }
        }
      }
    }
    if (record.tag === 'INDI' && record.xref) {
      for (const [back, roles] of [['FAMS', ['HUSB', 'WIFE']], ['FAMC', ['CHIL']]]) {
        for (const link of record.children) {
          if (link.tag !== back || !link.value || (back === 'FAMC' && unassertedFamc(link))) continue;
          const family = link.value;
          const target = defined.get(family);
          if (target && target.tag === 'FAM' && !roles.some((role) => target.values(role).includes(record.xref))) {
            errors.push(`${record.xref} ${back} ${family}: в ${family} нет ${record.xref} как ${roles.join('/')}`);
          }
        }
      }
    }
  }
}

function readRegister(file, required, errors) {
  try {
    const [rows, fileErrors] = readCsv(file, required);
    errors.push(...fileErrors);
    return rows;
  } catch (error) {
    if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
    errors.push(`${path.basename(file)}: ошибка чтения CSV: 'utf-8' codec can't decode bytes: invalid data`);
    return [];
  }
}

const statusList = (rows) => sortedStrings(new Set(rows.map((row) => row.status))).join(', ');

// Перечисляет ID реестра и указанные артефакты, не оценивая их содержание.
function relationDetails(rows) {
  return rows.map((row) => `${row.relationship_id || 'без ID'} (${row.status || 'без статуса'}; `
    + `источники: ${row.supporting_artifact_ids || 'не указаны'}; `
    + `противоречащие: ${row.contradicting_artifact_ids || 'не указаны'})`).join('; ');
}

function checkRegisters(records, caseDir, errors, warnings, idMap = null) {
  const registerErrors = [];
  const personRows = readRegister(path.join(caseDir, 'person-register.csv'), ['person_id'], registerErrors);
  const relations = readRegister(path.join(caseDir, 'relationship-register.csv'),
    ['relationship_id', 'person_a_id', 'relationship_type', 'person_b_id', 'status'], registerErrors);
  for (const [name, rows, key] of [['person-register.csv', personRows, 'person_id'], ['relationship-register.csv', relations, 'relationship_id']]) {
    const duplicates = duplicateIds(rows, key);
    if (duplicates.length) registerErrors.push(`${name}: дублирующиеся ${key}: ${duplicates.join(', ')}`);
  }
  errors.push(...registerErrors);
  if (registerErrors.length) return;
  const field = (row, name) => row[name] ?? '';
  const people = new Map(personRows.filter((row) => row.person_id).map((row) => [row.person_id, row]));
  const indiByXref = new Map(records.filter((record) => record.tag === 'INDI' && record.xref).map((record) => [record.xref, record]));
  const mapped = new Map();
  const mapErrors = [];
  if (idMap !== null) {
    const mapName = path.basename(idMap);
    const rows = readRegister(idMap, ['xref', 'person_id'], mapErrors);
    const usedPeople = new Set();
    rows.forEach((row, offset) => {
      const index = offset + 2;
      const xref = field(row, 'xref');
      const personId = field(row, 'person_id');
      if (!xref || !personId) mapErrors.push(`${mapName}: запись ${index}: нужны xref и person_id`);
      else if (!indiByXref.has(xref)) mapErrors.push(`${mapName}: запись ${index}: INDI ${xref} не найдена`);
      else if (!people.has(personId)) mapErrors.push(`${mapName}: запись ${index}: person_id ${personId} не найден`);
      else if (mapped.has(xref) || usedPeople.has(personId)) mapErrors.push(`${mapName}: запись ${index}: повтор xref или person_id`);
      else {
        mapped.set(xref, personId);
        usedPeople.add(personId);
      }
    });
    const effective = new Map();
    for (const [xref, record] of indiByXref) {
      const refs = [...new Set(record.values('REFN').filter((value) => people.has(value)))];
      if (refs.length > 1) {
        mapErrors.push(`${xref}: несколько REFN соответствуют разным person_id`);
        continue;
      }
      const ref = refs[0] ?? null;
      if (mapped.has(xref) && ref && mapped.get(xref) !== ref) {
        mapErrors.push(`${xref}: REFN ${ref} противоречит таблице соответствий ${mapped.get(xref)}`);
        continue;
      }
      const personId = mapped.get(xref) || ref;
      if (personId && effective.has(personId)) mapErrors.push(`${xref}: person_id ${personId} уже связан с ${effective.get(personId)}`);
      else if (personId) effective.set(personId, xref);
    }
    if (mapErrors.length) {
      errors.push(...mapErrors);
      warnings.push('сверка с реестрами пропущена из-за ошибок таблицы соответствий');
      return;
    }
  }
  const personOf = new Map();
  const unmatched = [];
  for (const record of records) {
    if (record.tag !== 'INDI' || !record.xref) continue;
    let ids = sortedStrings(new Set(record.values('REFN').filter((value) => people.has(value))));
    if (ids.length > 1) {
      errors.push(`${record.xref}: несколько REFN соответствуют разным person_id: ${ids.join(', ')}`);
      continue;
    }
    if (mapped.has(record.xref)) ids = [mapped.get(record.xref)];
    if (!ids.length) {
      unmatched.push(record.xref);
      continue;
    }
    if ([...personOf.values()].includes(ids[0])) errors.push(`${record.xref}: person_id ${ids[0]} уже связан с другой INDI`);
    personOf.set(record.xref, ids[0]);
  }
  if (!personOf.size) {
    warnings.push('нет соответствий INDI с person_id по REFN или таблице; сверка с реестрами пропущена');
    return;
  }
  if (unmatched.length) {
    const more = unmatched.length > 20 ? ` и ещё ${unmatched.length - 20}` : '';
    warnings.push(`INDI без соответствия person_id, не сверены: ${unmatched.slice(0, 20).join(', ')}${more}`);
  }
  const pairKey = (a, b) => `${a}\u0000${b}`;
  const exported = new Set();
  for (const record of records) {
    if (record.tag !== 'FAM') continue;
    const parents = [...record.values('HUSB'), ...record.values('WIFE')].filter((xref) => personOf.has(xref)).map((xref) => personOf.get(xref));
    if (parents.length === 2) {
      const pair = new Set(parents);
      const pairRows = relations.filter((row) => {
        const ends = new Set([field(row, 'person_a_id'), field(row, 'person_b_id')]);
        return ends.size === pair.size && [...ends].every((id) => pair.has(id));
      });
      const found = pairRows.filter((row) => ['spouse-of', 'spouse'].includes(field(row, 'relationship_type')));
      if (!found.length) {
        let warning = `${record.xref}: для пары ${parents[0]} и ${parents[1]} нет строки spouse-of или spouse в relationship-register.csv.`;
        if (pairRows.length) {
          const others = pairRows.map((row) => `${field(row, 'relationship_id') || 'без ID'} (${field(row, 'relationship_type') || 'без типа'})`).join(', ');
          warning += ` Строки других типов для этих лиц — ${others}.`;
        }
        warnings.push(warning);
      } else if (!found.some((row) => ESTABLISHED.has(field(row, 'status')))) {
        errors.push(`${record.xref}: пара ${parents[0]} и ${parents[1]} в реестре со статусом ${statusList(found)}, ниже single-source. `
          + `Записи: ${relationDetails(found)}`);
      } else if (found.some((row) => row.status === 'contradicted')) {
        warnings.push(`${record.xref}: пара ${parents[0]} и ${parents[1]}: есть установленная `
          + `и опровергнутая строки. Сверьте записи: ${relationDetails(found)}`);
      }
    }
    for (const child of record.values('CHIL')) {
      if (!personOf.has(child)) continue;
      const childId = personOf.get(child);
      const childRecord = indiByXref.get(child);
      const links = childRecord.children.filter((link) => link.tag === 'FAMC' && link.value === record.xref);
      const adoption = childRecord.children.some((event) => event.tag === 'ADOP' && event.values('FAMC').includes(record.xref));
      const otherPedigree = links.some((link) => link.children.some((detail) => detail.tag === 'PEDI' && casefold(detail.value ?? '') !== 'birth'));
      if (adoption || otherPedigree || links.some(unassertedFamc)) {
        warnings.push(`${record.xref} CHIL ${child}: PEDI, спорный STAT или ADOP требуют проверки ролей. `
          + 'Сверка родительских связей этого ребёнка пропущена. См. gedcom.md.');
        for (const parent of parents) exported.add(pairKey(parent, childId));
        continue;
      }
      for (const parent of parents) {
        exported.add(pairKey(parent, childId));
        const found = relations.filter((row) => field(row, 'relationship_type') === 'parent-of'
          && field(row, 'person_a_id') === parent && field(row, 'person_b_id') === childId);
        if (!found.length) errors.push(`${record.xref}: ${parent} parent-of ${childId} нет в relationship-register.csv`);
        else if (!found.some((row) => ESTABLISHED.has(field(row, 'status')))) {
          errors.push(`${record.xref}: ${parent} parent-of ${childId} в реестре со статусом ${statusList(found)}, ниже single-source. `
            + `Записи: ${relationDetails(found)}`);
        } else if (found.some((row) => row.status === 'contradicted')) {
          const rows = found.map((row) => `${row.relationship_id || 'без ID'} (${row.status})`).join(', ');
          warnings.push(`${record.xref}: ${parent} parent-of ${childId}: `
            + `есть установленная и опровергнутая строки. Сверьте записи: ${rows}. `
            + `Источники по реестру: ${relationDetails(found)}`);
        }
      }
    }
  }
  const inTree = new Set(personOf.values());
  for (const row of relations) {
    const [a, b] = [field(row, 'person_a_id'), field(row, 'person_b_id')];
    if (field(row, 'relationship_type') === 'parent-of' && ESTABLISHED.has(field(row, 'status'))
      && inTree.has(a) && inTree.has(b) && !exported.has(pairKey(a, b))) {
      warnings.push(`${field(row, 'relationship_id')}: ${a} parent-of ${b} (${field(row, 'status')}) не перенесена в древо`);
    }
  }
  for (const [xref, personId] of personOf) {
    const status = pyStrip(field(people.get(personId), 'living_status'));
    if (!status.toLowerCase().startsWith('deceased')) {
      warnings.push(`${xref} (${personId}): living_status ${status || 'не указан'}; перед передачей файла см. privacy-and-safety.md`);
    }
  }
  for (const record of records) {
    if (!['INDI', 'FAM'].includes(record.tag)) continue;
    for (const event of record.children) {
      const statesFact = event.first('DATE') !== null || event.first('PLAC') !== null;
      if (EVENT_TAGS.has(event.tag) && statesFact && event.first('SOUR') === null) {
        warnings.push(`строка ${event.line}: ${record.xref} ${event.tag} с датой или местом без SOUR`);
      }
    }
  }
}

export function checkFile(file, caseDir = null, idMap = null) {
  const errors = [];
  const warnings = [];
  if (idMap !== null && caseDir === null) {
    return { file: String(file), version: null, counts: {}, warnings: [], errors: ['--id-map требует --case-dir'] };
  }
  let raw;
  try {
    raw = fs.readFileSync(file);
  } catch (error) {
    return { file: String(file), version: null, counts: {}, warnings: [], errors: [`не удалось прочитать файл: ${error.message}`] };
  }
  const bomLength = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? 3 : 0;
  raw = raw.subarray(bomLength);
  let joined = [];
  let { invalidAt, tail } = utf8Scan(raw);
  if (invalidAt >= 0 || tail) {
    [raw, joined] = joinConcSplitCharacters(raw);
    ({ invalidAt, tail } = utf8Scan(raw));
    if (invalidAt >= 0 || tail) {
      const start = invalidAt >= 0 ? invalidAt : raw.length - tail;
      return { file: String(file), version: null, counts: {}, warnings: [],
        errors: [`файл не в UTF-8 (байт ${bomLength + start}); проверка читает только UTF-8`] };
    }
  }
  const text = raw.toString('utf8');
  if (joined.length) {
    const locations = joined.slice(0, 20).join(', ');
    const more = joined.length > 20 ? ` и ещё ${joined.length - 20}` : '';
    warnings.push('CONC делит многобайтовый символ UTF-8 между строками. '
      + 'Символ восстановлен в памяти для проверки. В исходном файле осталась ошибка UTF-8. '
      + `Строки ${locations}${more}.`);
  }
  if (text && !text.endsWith('\n') && !text.endsWith('\r')) errors.push('после последней строки (0 TRLR) нет перевода строки');
  const lines = splitLines(text);
  const records = parse(text, errors, warnings);
  const version = detectVersion(records);
  const nodes = walk(records);
  checkHeader(records, version, text, errors);
  checkSyntax(nodes, lines, version, errors, warnings, new Set(joined));
  checkLinks(records, version, errors);
  if (caseDir !== null) checkRegisters(records, caseDir, errors, warnings, idMap);
  const counts = Object.fromEntries(['INDI', 'FAM', 'SOUR'].map((tag) => [tag, records.filter((record) => record.tag === tag).length]));
  return { file: String(file), version, counts, errors, warnings };
}

const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

export async function main(argv, { stdout = (text) => process.stdout.write(text), stderr = (text) => process.stderr.write(text) } = {}) {
  const parser = new ArgumentParser({
    description: 'Проверяет отдельные правила GEDCOM 5.5.1/7 в UTF-8 и, по желанию, связи по реестрам; не полная валидация.',
  });
  parser.addArgument({ name: 'path', help: 'Путь к файлу .ged' });
  parser.addArgument({ flag: '--case-dir', help: 'Директория дела: сверить людей (REFN = person_id) и связи с реестрами' });
  parser.addArgument({ flag: '--id-map', help: 'CSV с явными соответствиями xref,person_id; требует --case-dir' });
  parser.addArgument({ flag: '--json', action: 'store_true', help: 'Вывести JSON' });
  const args = parser.parse(argv);
  if (args.id_map && !args.case_dir) {
    stderr('Ошибка: --id-map требует --case-dir\n');
    return 2;
  }
  const file = resolvePath(args.path);
  if (!isFile(file)) {
    stderr(`Ошибка: файл не найден: ${file}\n`);
    return 2;
  }
  let caseDir = null;
  if (args.case_dir) {
    caseDir = resolvePath(args.case_dir);
    for (const name of ['person-register.csv', 'relationship-register.csv']) {
      if (!isFile(path.join(caseDir, name))) {
        stderr(`Ошибка: в деле нет ${name}: ${caseDir}\n`);
        return 2;
      }
    }
  }
  const result = checkFile(file, caseDir, args.id_map ? expandUser(args.id_map) : null);
  if (args.json) stdout(dumps(result, { indent: 2 }) + '\n');
  else {
    const { counts } = result;
    const lines = [`Проверен файл: ${result.file}`,
      `Версия: ${result.version || 'не указана'}; INDI ${counts.INDI ?? 0}, FAM ${counts.FAM ?? 0}, SOUR ${counts.SOUR ?? 0}`];
    for (const [label, items] of [['ОШИБКИ', result.errors], ['ПРЕДУПРЕЖДЕНИЯ', result.warnings]]) {
      if (items.length) lines.push('', `${label}:`, ...items.map((item) => `- ${item}`));
    }
    if (!result.errors.length && !result.warnings.length) lines.push('Ошибок и предупреждений не найдено.');
    stdout(lines.join('\n') + '\n');
  }
  return result.errors.length ? 1 : 0;
}

runMain(import.meta.url, main);
