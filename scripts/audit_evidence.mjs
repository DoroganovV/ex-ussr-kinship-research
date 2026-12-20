#!/usr/bin/env node
// Проверяет перекрёстные ссылки и заявленное подтверждение, не присваивая истинности.
import fs from 'node:fs';
import path from 'node:path';

import { ArgumentParser, runMain } from './cli.mjs';
import { scanHtml } from './html_scan.mjs';
import {
  casefold, compareStrings, decodeUtf8, dictReader, dumps, pyRepr, pySplit, pyStrip, sortedStrings, splitLines,
  unescapeHtml, universalNewlines,
} from './py_compat.mjs';
import { sha256File } from './hash_artifact.mjs';
import { isUrlLocator } from './register_search.mjs';
import {
  boundedReportText, checkedDirectory, expandUser, isInside, pyExceptionName, resolvePath,
} from './research_common.mjs';

const CSV_FIELD_LIMIT = 131072;
export const MAX_REPORT_BYTES = 16 * 1024 * 1024;

const REQUIRED_FILES = {
  'artifact-register.csv': ['artifact_id', 'independence_group', 'directness', 'originality', 'related_claim_ids', 'status'],
  'claims-register.csv': ['claim_id', 'artifact_ids', 'supporting_independence_groups', 'contradicting_artifact_ids', 'status', 'rationale'],
  'relationship-register.csv': ['relationship_id', 'person_a_id', 'person_b_id', 'claim_ids', 'supporting_artifact_ids',
    'contradicting_artifact_ids', 'independence_groups', 'status', 'rationale'],
  'person-register.csv': ['person_id'],
};

const CORROBORATED = new Set(['corroborated', 'strongly-corroborated']);
export const VALID_CONFIDENCE = new Set(['', 'low', 'moderate', 'high']);
export const VALID_CLAIM_STATUSES = new Set(['', 'hypothesis', 'single-source', 'corroborated', 'strongly-corroborated', 'contradicted', 'unresolved']);
const DIRECT_ORIGINALITY = new Set(['original', 'image-of-original', 'official-extract']);
const UNKNOWN_PROVENANCE = new Set(['', 'unknown', 'неизвестно', 'не установлено']);

const field = (row, name) => row?.[name] ?? '';
const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

export function splitIds(value) {
  if (!value) return [];
  return value.replaceAll(',', ';').split(';').map((part) => pyStrip(part)).filter(Boolean);
}

export function readCsv(file, required, label = null) {
  const name = label ?? path.basename(file);
  const errors = [];
  let reader;
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    return [[], [`${name}: ошибка чтения: ${error.message}`]];
  }
  let text;
  try {
    text = decodeUtf8(bytes, { sig: true });
  } catch {
    // Без угадывания кодировки: перекодировка cp1251 без ведома исследователя исказила бы записи.
    return [[], [`${name}: не удалось прочитать как UTF-8 ('utf-8' codec can't decode bytes); сохраните файл в кодировке UTF-8`]];
  }
  // Байт NUL означает повреждённый файл или UTF-16.
  if (text.includes('\0')) return [[], [`${name}: ошибка разбора CSV: строка содержит NUL-байт (файл повреждён или сохранён в UTF-16?)`]];
  reader = dictReader(text);
  if (reader.fieldnames === null) return [[], [`${name}: отсутствует строка заголовка`]];
  if (new Set(reader.fieldnames).size !== reader.fieldnames.length) return [[], [`${name}: повторяющиеся названия колонок`]];
  const missing = sortedStrings(required.filter((column) => !reader.fieldnames.includes(column)));
  if (missing.length) errors.push(`${name}: отсутствуют колонки: ${missing.join(', ')}`);
  const rows = [];
  for (const { row, extra, lineNum } of reader.rows) {
    // Модуль csv в Python отвергает поле длиннее field_size_limit() (131072 символа) и прекращает чтение.
    if ([...Object.values(row), ...(extra ?? [])].some((value) => value !== null && value.length > CSV_FIELD_LIMIT)) {
      return [[], [...errors, `${name}: ошибка разбора CSV: field larger than field limit (${CSV_FIELD_LIMIT})`]];
    }
    if (extra) errors.push(`${name}: строка ${lineNum} содержит больше полей, чем заголовок (незакавыченная запятая?)`);
    const values = Object.values(row);
    if (values.some((value) => value === null)) {
      // Значения сдвинулись относительно заголовка.
      const present = values.filter((value) => value !== null).length;
      errors.push(`${name}: строка ${lineNum} содержит меньше полей, чем заголовок `
        + `(${present} из ${reader.fieldnames.length}): значения могли сдвинуться в чужие колонки`);
    }
    const clean = Object.create(null);
    for (const [key, value] of Object.entries(row)) clean[key] = pyStrip(value ?? '');
    rows.push(clean);
  }
  return [rows, errors];
}

function count(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

export function duplicateIds(rows, name) {
  const ids = rows.map((row) => field(row, name)).filter(Boolean);
  return sortedStrings([...count(ids)].filter(([, total]) => total > 1).map(([id]) => id));
}

export function artifactGroups(artifactIds, artifactById) {
  const groups = new Set();
  for (const id of artifactIds) {
    const group = pyStrip(field(artifactById.get(id), 'independence_group'));
    if (group && !group.includes(';') && !group.includes(',')) groups.add(casefold(group));
  }
  return groups;
}

export function unbackedDeclaredGroups(declared, valid, artifactIds, malformedArtifactGroups) {
  const alreadyReported = new Set(artifactIds.flatMap((id) => [...(malformedArtifactGroups.get(id) ?? [])]));
  return sortedStrings(new Set(splitIds(declared)))
    .filter((group) => !valid.has(casefold(group)) && !alreadyReported.has(casefold(group)));
}

// Одна и та же запись должна быть прямой и иметь описанное происхождение. Непустое описание
// и локатор — проверка заполнения, не доказательство подлинности документа.
export function hasDirectRecord(artifactIds, artifactById) {
  return artifactIds.some((id) => {
    const row = artifactById.get(id);
    return casefold(field(row, 'directness')) === 'direct'
      && DIRECT_ORIGINALITY.has(casefold(field(row, 'originality')))
      && !UNKNOWN_PROVENANCE.has(casefold(pyStrip(field(row, 'provenance_level'))))
      && Boolean(pyStrip(field(row, 'source_url_or_path')) || pyStrip(field(row, 'source_url'))
        || pyStrip(field(row, 'local_path')) || pyStrip(field(row, 'archival_reference')));
  });
}

// Префикс ID без номера: 'A-0001' -> 'A-'.
const idPrefix = (value) => value.replace(/[0-9]+$/, '');

// Ключи сводки прежние — ради старых дел и потребителей.
const REPORT_MARKERS = {
  неразборчиво: ['[неразборчиво]', '[illegible]'],
  предположительно: ['[предположительно', '[tentative:'],
};
// Шифры вида «ГАРФ ф. R-7021» и адреса вида «…/cga/R-9713/4/65» совпадают с форматом ID,
// но ссылками на реестры не являются.
const URL_START = /(?:https?:\/\/|www\.)/giu;
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>`"']+/giu;
const FOND_BEFORE = /(?<![\p{L}\p{N}_])(?:ф|f|фонд|fond|fonds)\.?\s*(?:№\s*)?$/iu;
const PATH_BEFORE = /[\p{L}\p{N}_.-]\/$/u; // сегмент пути без схемы: «spbarchives.ru/cga/R-9713»
const ID_BEFORE = /(?<![\p{L}\p{N}_-])[A-Za-z][\p{L}\p{N}_-]*-\p{Nd}+\/$/u; // включая местные префиксы ID

// Сохраняет сбалансированные скобки адреса, но оставляет видимыми ID после разделителей Markdown.
function maskUrl(value) {
  const parts = [];
  let cursor = 0;
  for (;;) {
    URL_START.lastIndex = cursor;
    const url = URL_START.exec(value);
    if (!url) break;
    parts.push(value.slice(cursor, url.index));
    const stack = [];
    let end = value.length;
    for (let i = url.index; i < value.length; i += 1) {
      const char = value[i];
      if (char === '(' || char === '[') stack.push(char);
      else if (char === ')' || char === ']') {
        if (!stack.length || stack.at(-1) !== (char === ')' ? '(' : '[')) {
          end = i;
          break;
        }
        stack.pop();
      }
    }
    parts.push(' ');
    cursor = end;
  }
  parts.push(value.slice(cursor));
  return parts.join('');
}

// Совпадение формата ID в позиции start — ссылка на реестр, а не шифр фонда или часть пути.
function isRegistryId(text, start) {
  const before = text.slice(Math.max(0, start - 20), start);
  if (FOND_BEFORE.test(before.replaceAll('`', '').replaceAll('*', ''))) return false;
  return !PATH_BEFORE.test(before) || ID_BEFORE.test(before);
}
const HEADING = /^#{2,6}[\s\x1c-\x1f\x85]/;
const WORD = '\\p{L}\\p{N}_';
const FIELD_STATUS = new RegExp(`^\\*\\*[^*]+:\\*\\*[\\s\\x1c-\\x1f\\x85]*\`?([${WORD}-]+)\`?`, 'u');
const escapeRegExp = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

const STATUS_WORDS = 'strongly-corroborated|corroborated|single-source|hypothesis|contradicted|unresolved';
// Статус и уверенность сразу после ID в тексте: «C-0007 · corroborated, high»,
// «(C-0007, `hypothesis`, moderate)», «R-0003, single-source (low)».
// «hypothesis → corroborated» — описание перехода, не текущий статус.
const INLINE_STATUS = new RegExp(`(?<![${WORD}-])([CR]-\\p{Nd}+)\\s*[·,]\\s*\`?(${STATUS_WORDS})`
  + `(?![${WORD}-])(?!\`?\\s*(?:→|->))\`?`
  + `(?:\\s*[,(]\\s*\`?(low|moderate|high)(?![${WORD}-])\`?)?`, 'giu');
const CELL_STATUS = new RegExp(`^\`?(${STATUS_WORDS})\`?(?:\\s*\\(\\s*(low|moderate|high)\\s*\\))?$`, 'iu');
// Ссылки на символы в тексте HTML, как их выделяет html.parser при convert_charrefs=False.
const HTML_REFERENCE = /&(?:#(?:[0-9]+|[xX][0-9a-fA-F]+)|[a-zA-Z][-.a-zA-Z0-9]*);?/g;

// Читает видимый текст локального отчёта и простые ячейки таблиц; HTML не исполняется.
// Сохраняет физические строки источника без атрибутов, скриптов, стилей и комментариев;
// ссылки на символы не добавляют строк.
export function readReportHtml(raw) {
  const lineStarts = [0];
  for (let index = raw.indexOf('\n'); index >= 0; index = raw.indexOf('\n', index + 1)) lineStarts.push(index + 1);
  const lineOf = (offset) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle] <= offset) low = middle; else high = middle - 1;
    }
    return low;
  };
  const lines = lineStarts.map(() => []);
  const rows = [];
  const rowStack = [];
  let tableDepth = 0;
  let skip = '';
  const emitAt = (text, line) => {
    if (skip) return;
    text.split('\n').forEach((part, offset) => lines[line + offset].push(part));
    const row = rowStack.at(-1);
    if (row && row.cell !== null) row.cell.push(text);
  };
  const finishCell = () => {
    const row = rowStack.at(-1);
    if (row && row.cell !== null) {
      row.cells.push(pySplit(row.cell.join('')).join(' '));
      row.cell = null;
    }
  };
  const finishRow = () => {
    finishCell();
    const row = rowStack.pop();
    rows.push([row.line, row.cells]);
  };
  scanHtml(raw, {
    unescape: false,
    start(tag, attrs, rawTag, offset) {
      if (skip) return;
      if (tag === 'style' || tag === 'script') {
        skip = tag;
        return;
      }
      emitAt(' ', lineOf(offset));
      if (tag === 'table') tableDepth += 1;
      else if (tag === 'tr') {
        if (rowStack.length && rowStack.at(-1).depth === tableDepth) finishRow();
        rowStack.push({ line: lineOf(offset) + 1, depth: tableDepth, cells: [], cell: null });
      } else if ((tag === 'td' || tag === 'th') && rowStack.length) {
        finishCell();
        rowStack.at(-1).cell = [];
      }
    },
    end(tag, offset) {
      if (skip) {
        if (tag === skip) {
          skip = '';
          emitAt(' ', lineOf(offset));
        }
        return;
      }
      emitAt(' ', lineOf(offset));
      if (tag === 'td' || tag === 'th') finishCell();
      else if (tag === 'tr' && rowStack.length) finishRow();
      else if (tag === 'table') {
        while (rowStack.length && rowStack.at(-1).depth >= tableDepth) finishRow();
        tableDepth = Math.max(0, tableDepth - 1);
      }
    },
    data(text, offset) {
      if (skip) return;
      let last = 0;
      for (const match of text.matchAll(HTML_REFERENCE)) {
        if (match.index > last) emitAt(text.slice(last, match.index), lineOf(offset + last));
        const value = unescapeHtml(match[0].endsWith(';') ? match[0] : match[0] + ';');
        emitAt(value.replace(/[\n\r]/g, ' '), lineOf(offset + match.index));
        last = match.index + match[0].length;
      }
      if (last < text.length) emitAt(text.slice(last), lineOf(offset + last));
    },
  });
  while (rowStack.length) finishRow();
  return { text: lines.map((parts) => parts.join('')).join('\n'), rows };
}

function statusDifference(itemId, status, confidence, statuses, confidences) {
  const expected = casefold(statuses.get(itemId));
  if (casefold(status) !== expected) return `статус ${casefold(status)}, в реестре ${expected || 'пусто'}`;
  const expectedConfidence = casefold(confidences.get(itemId) ?? '');
  if (confidence && expectedConfidence && casefold(confidence) !== expectedConfidence) {
    return `уверенность ${casefold(confidence)}, в реестре ${expectedConfidence}`;
  }
  return '';
}

// Только кандидаты в расхождения: метка рядом может описывать историю или цитату.
export function auditInlineStatuses(text, statuses, confidences, name) {
  const warnings = [];
  splitLines(text).forEach((line, index) => {
    for (const match of line.matchAll(INLINE_STATUS)) {
      const [, itemId, status, confidence] = match;
      if (!statuses.has(itemId)) continue;
      const difference = statusDifference(itemId, status, confidence, statuses, confidences);
      if (difference) warnings.push(`${name}:${index + 1}: ${itemId} — возможное расхождение: ${difference}; проверьте контекст и актуальность`);
    }
  });
  return warnings;
}

// Распознаёт типичные ячейки, не претендуя на понимание любой вёрстки таблиц.
export function auditHtmlTables(rows, statuses, confidences, name = 'report.html') {
  const warnings = [];
  for (const [number, cells] of rows) {
    if (!cells.length || !statuses.has(cells[0])) continue;
    const itemId = cells[0];
    for (const cell of cells.slice(1)) {
      const match = CELL_STATUS.exec(cell);
      if (!match) continue;
      const difference = statusDifference(itemId, match[1], match[2], statuses, confidences);
      if (difference) {
        warnings.push(`${name}:${number}: ${itemId} — возможное расхождение в таблице: ${difference}; проверьте контекст и актуальность`);
      }
      break;
    }
  }
  return warnings;
}

// Сверяет ID и статусы итогового отчёта с реестрами. knownIds: префикс -> Set ID этого
// префикса; стандартные префиксы проверяются и при пустых реестрах. name — имя файла для
// сообщений; checkMarkdown отключён для видимого HTML-текста, его таблицы проверяются отдельно.
export function auditReport(text, knownIds, statuses, name = 'final-report.md', { checkMarkdown = true } = {}) {
  const errors = [];
  const idText = text.replace(URL_RE, maskUrl);
  for (const prefix of sortedStrings(knownIds.keys())) {
    const ids = knownIds.get(prefix);
    const pattern = new RegExp(`(?<![${WORD}-])${escapeRegExp(prefix)}\\p{Nd}+(?![${WORD}])`, 'gu');
    const cited = new Set([...idText.matchAll(pattern)].filter((match) => isRegistryId(idText, match.index)).map((match) => match[0]));
    for (const id of sortedStrings([...cited].filter((value) => !ids.has(value)))) {
      errors.push(`${name}: ссылка на ${id}, которого нет в реестрах`);
    }
  }
  const valid = new Set([...VALID_CLAIM_STATUSES].filter(Boolean));
  let sectionId = '';
  let sectionChecked = false;
  (checkMarkdown ? splitLines(text) : []).forEach((line, index) => {
    const number = index + 1;
    const stripped = pyStrip(line);
    if (HEADING.test(stripped)) {
      const words = stripped.match(new RegExp(`[${WORD}-]+`, 'gu')) ?? [];
      sectionId = words.find((word) => statuses.has(word)) ?? '';
      sectionChecked = false;
      return;
    }
    if (stripped.startsWith('|')) {
      // Строка таблицы с ID в первой ячейке и статусом в одной из ячеек.
      const cells = pyStrip(stripped, '|').split('|').map((cell) => pyStrip(pyStrip(cell), '`'));
      const [rowId, ...rest] = cells;
      const rowStatuses = rest.filter((cell) => valid.has(cell));
      if (statuses.has(rowId) && rowStatuses.length && !rowStatuses.includes(statuses.get(rowId))) {
        errors.push(`${name}:${number}: ${rowId} — в отчёте ${rowStatuses[0]}, в реестре ${statuses.get(rowId) || 'пусто'}`);
      }
      return;
    }
    // Первое поле вида **Статус:** value в секции связи/утверждения.
    const match = FIELD_STATUS.exec(stripped);
    if (sectionId && !sectionChecked && match && valid.has(match[1])) {
      sectionChecked = true;
      if (match[1] !== statuses.get(sectionId)) {
        errors.push(`${name}:${number}: ${sectionId} — в отчёте ${match[1]}, в реестре ${statuses.get(sectionId) || 'пусто'}`);
      }
    }
  });
  const markers = Object.fromEntries(Object.entries(REPORT_MARKERS)
    .map(([label, forms]) => [label, forms.reduce((total, form) => total + text.split(form).length - 1, 0)]));
  return [errors, markers];
}

function auditClaim(claimId, row, context) {
  const { artifactById, personIds, malformedArtifactGroups, errors, warnings } = context;
  const status = field(row, 'status');
  if (!VALID_CLAIM_STATUSES.has(status)) warnings.push(`${claimId}: неизвестный статус ${pyRepr(status)}`);
  const confidence = field(row, 'confidence');
  if (!VALID_CONFIDENCE.has(confidence)) warnings.push(`${claimId}: confidence ${pyRepr(confidence)} вне шкалы low/moderate/high`);
  for (const personId of splitIds(field(row, 'subject_person_ids'))) {
    if (!personIds.has(personId)) errors.push(`${claimId}: неизвестный subject_person_id ${personId}`);
  }
  const referenced = splitIds(field(row, 'artifact_ids'));
  const contradictory = splitIds(field(row, 'contradicting_artifact_ids'));
  for (const artifactId of [...referenced, ...contradictory]) {
    if (!artifactById.has(artifactId)) errors.push(`${claimId}: неизвестный artifact_id ${artifactId}`);
  }
  const groups = artifactGroups(referenced, artifactById);
  for (const group of unbackedDeclaredGroups(field(row, 'supporting_independence_groups'), groups, referenced, malformedArtifactGroups)) {
    errors.push(`${claimId}: independence_group ${group} заявлен, но ни один из artifact_ids к нему не относится`);
  }
  if (CORROBORATED.has(status)) {
    if (groups.size < 2) warnings.push(`${claimId}: статус ${status}, но найдено независимых групп: ${groups.size}`);
    if (!field(row, 'rationale')) warnings.push(`${claimId}: для ${status} отсутствует rationale`);
    if (contradictory.length) {
      warnings.push(`${claimId}: статус ${status}, но указаны противоречащие артефакты; проверьте и объясните, разрешён ли существенный конфликт`);
    }
  }
  // Разные группы могут подтверждать разные части утверждения, а не две полные цепочки.
  if (status === 'single-source' && groups.size > 1 && !field(row, 'rationale')) {
    warnings.push(`${claimId}: несколько групп источников, но не обоснован статус single-source`);
  }
  if (status === 'strongly-corroborated' && !hasDirectRecord(referenced, artifactById)) {
    warnings.push(`${claimId}: strongly-corroborated без единой прямой записи с указанным происхождением и локатором оригинала, образа или официальной выписки`);
  }
}

function auditRelationship(row, context) {
  const { artifactById, claimById, personIds, malformedArtifactGroups, errors, warnings } = context;
  const relationId = row.relationship_id ?? '<без ID>';
  const status = field(row, 'status');
  if (!VALID_CLAIM_STATUSES.has(status)) warnings.push(`${relationId}: неизвестный статус ${pyRepr(status)}`);
  const confidence = field(row, 'confidence');
  if (!VALID_CONFIDENCE.has(confidence)) warnings.push(`${relationId}: confidence ${pyRepr(confidence)} вне шкалы low/moderate/high`);
  for (const personField of ['person_a_id', 'person_b_id']) {
    const personId = field(row, personField);
    if (personId && !personIds.has(personId)) errors.push(`${relationId}: неизвестный ${personField} ${personId}`);
  }
  const claimIds = splitIds(field(row, 'claim_ids'));
  for (const claimId of claimIds) {
    if (!claimById.has(claimId)) errors.push(`${relationId}: неизвестный claim_id ${claimId}`);
  }
  const supporting = splitIds(field(row, 'supporting_artifact_ids'));
  const contradicting = splitIds(field(row, 'contradicting_artifact_ids'));
  for (const artifactId of [...supporting, ...contradicting]) {
    if (!artifactById.has(artifactId)) errors.push(`${relationId}: неизвестный artifact_id ${artifactId}`);
  }
  // Группа засчитывается, только если за ней стоит артефакт: прямой или через claim_ids.
  const backingIds = [...supporting];
  const contradictory = new Set(contradicting);
  for (const claimId of claimIds) {
    if (claimById.has(claimId)) {
      backingIds.push(...splitIds(field(claimById.get(claimId), 'artifact_ids')));
      for (const id of splitIds(field(claimById.get(claimId), 'contradicting_artifact_ids'))) contradictory.add(id);
    }
  }
  const groups = artifactGroups(backingIds, artifactById);
  for (const group of unbackedDeclaredGroups(field(row, 'independence_groups'), groups, backingIds, malformedArtifactGroups)) {
    errors.push(`${relationId}: independence_group ${group} заявлен, но ни один из артефактов связи к нему не относится`);
  }
  if (CORROBORATED.has(status)) {
    if (groups.size < 2) warnings.push(`${relationId}: статус ${status}, но указано независимых групп: ${groups.size}`);
    if (!field(row, 'rationale')) warnings.push(`${relationId}: отсутствует rationale`);
    if (contradictory.size) {
      warnings.push(`${relationId}: статус ${status}, но указаны противоречащие артефакты; проверьте и объясните, разрешён ли существенный конфликт`);
    }
  }
  if (status === 'strongly-corroborated' && !hasDirectRecord(backingIds, artifactById)) {
    warnings.push(`${relationId}: strongly-corroborated без единой прямой записи с указанным происхождением и локатором оригинала, образа или официальной выписки`);
  }
}

const partition = (text, separator) => {
  const index = text.indexOf(separator);
  return index < 0 ? [text, '', ''] : [text.slice(0, index), separator, text.slice(index + separator.length)];
};

// Байты, описанные sha256, включая снимки прежних версий register_search.
export function checksumTarget(row) {
  let local = field(row, 'local_path');
  if (!local) {
    const locator = field(row, 'source_url_or_path');
    const [first, separator, second] = partition(locator, ' ; ');
    // Некоторые реестры хранят оба локатора как «URL ; путь» в одной колонке.
    local = separator && isUrlLocator(first) ? second : locator;
  }
  if (isUrlLocator(local)) local = '';
  const [source, hasSnapshot, metadata] = partition(field(row, 'access_notes'), '; snapshot=');
  if (source.startsWith('source_key=') && hasSnapshot) {
    const [snapshot, marker, target] = partition(metadata, '; sha256_of=');
    if (!marker) {
      if (metadata.includes('; local_copy_hash=unavailable')) return local;
      // Прежний register_search всегда хешировал созданный снимок.
      return partition(snapshot, '; ')[0];
    }
    if (local && (target === local || target.startsWith(local + '; '))) return local;
    if (partition(target, '; ')[0] === 'snapshot') return partition(snapshot, '; ')[0];
    // Явно названный объект хеша не подменяется другой копией.
    return target;
  }
  return local;
}

// Локальные записи колонки локатора, перечисляющей несколько файлов через «;».
// Подходит только простая колонка локатора: явный local_path или происхождение снимка
// называют объект хеша, и расширять его на другие файлы нельзя.
export function listedLocalFiles(row) {
  const notes = field(row, 'access_notes');
  if (pyStrip(field(row, 'local_path')) || notes.includes('; snapshot=') || notes.includes('sha256_of=')) return [];
  const locator = field(row, 'source_url_or_path');
  if (!locator.includes(';')) return [];
  const local = [];
  // URI может содержать точку с запятой. Пробел после разделителя делает следующий
  // локатор однозначным; хвост URI без пробела остаётся его частью.
  for (const group of locator.split(/;\s+/u)) {
    for (const raw of group.split(';')) {
      const value = pyStrip(raw);
      if (isUrlLocator(value)) break;
      if (value) local.push(value);
    }
  }
  return [...new Set(local)];
}

function localSha256(caseDir, target) {
  try {
    if (target.includes('\0')) return null;
    const expanded = expandUser(target);
    const file = path.isAbsolute(expanded) ? expanded : path.join(caseDir, expanded);
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? sha256File(file) : null;
  } catch {
    return null;
  }
}

export function verifyLocalFiles(caseDir, artifacts, errors, warnings) {
  const counts = { matched: 0, mismatched: 0, unavailable: 0, unattributed: 0, skipped: 0 };
  for (const row of artifacts) {
    const expected = field(row, 'sha256');
    let target = checksumTarget(row);
    let listed = listedLocalFiles(row);
    if (!expected || (!listed.length && (!target || isUrlLocator(target)))) {
      counts.skipped += 1;
      continue;
    }
    let label = `${field(row, 'artifact_id') || '<без ID>'} (${target})`;
    if (!/^[a-fA-F0-9]{64}$/.test(expected)) {
      warnings.push(`${label}: некорректный SHA-256 в реестре`);
      counts.skipped += 1;
      continue;
    }
    let actual = target && !isUrlLocator(target) ? localSha256(caseDir, target) : null;
    // Существующее буквальное имя файла, в том числе с точкой с запятой, важнее.
    if (actual !== null) listed = [];
    if (listed.length === 1) {
      // «путь; ссылка» в одной колонке: единственная локальная запись — объект хеша.
      [target] = listed;
      listed = [];
      label = `${field(row, 'artifact_id') || '<без ID>'} (${target})`;
      actual = localSha256(caseDir, target);
    }
    if (listed.length) {
      // Одна колонка может перечислять файл, его фрагменты и ссылку: подходит файл с совпавшей суммой.
      const digests = new Map(listed.map((name) => [name, localSha256(caseDir, name)]));
      const found = listed.filter((name) => digests.get(name) !== null);
      if (found.some((name) => digests.get(name) === expected.toLowerCase())) counts.matched += 1;
      else if (found.length) {
        warnings.push(`${field(row, 'artifact_id') || '<без ID>'}: ни один из перечисленных локальных файлов `
          + `(${found.length} из ${listed.length} найдено) не совпал с SHA-256 реестра; `
          + 'укажите, к какому файлу относится сумма');
        counts.unattributed += 1;
      } else {
        warnings.push(`${label}: файл недоступен для проверки SHA-256`);
        counts.unavailable += 1;
      }
      continue;
    }
    if (actual === null) {
      warnings.push(`${label}: файл недоступен для проверки SHA-256`);
      counts.unavailable += 1;
      continue;
    }
    if (actual !== expected.toLowerCase()) {
      errors.push(`${label}: SHA-256 файла отличается от записанного в реестре`);
      counts.mismatched += 1;
    } else counts.matched += 1;
  }
  return counts;
}

const DEFAULT_REPORTS = ['final-report.md', 'report.html'];
const DEFAULT_SEARCH_LOGS = ['search-log.csv'];
const REPORT_KINDS = { '.md': 'markdown', '.markdown': 'markdown', '.html': 'html', '.htm': 'html' };

class OutsideCase extends Error {}

// Путь внутри дела относительно него; пути, выходящие из дела, отвергаются.
export function caseRelative(caseDir, value) {
  let file = expandUser(value);
  if (path.isAbsolute(file)) {
    let relative = null;
    let realpath = file;
    try {
      realpath = fs.realpathSync.native(file);
    } catch {
      realpath = resolvePath(file);
    }
    for (const candidate of [path.resolve(file), realpath]) {
      if (isInside(candidate, caseDir)) {
        relative = path.relative(caseDir, candidate);
        break;
      }
    }
    if (relative === null) throw new OutsideCase(`${value}: путь вне папки дела`);
    file = relative;
  }
  const normal = path.normalize(file);
  const parts = normal.split(path.sep).filter((part) => part !== '');
  if (!parts.length || parts[0] === '.' || parts[0] === '..' || path.isAbsolute(normal)) throw new OutsideCase(`${value}: путь вне папки дела`);
  return parts.join(path.sep);
}

const posix = (relative) => relative.split(path.sep).join('/');

function printText(result, caseDir, markers, verifyLocal) {
  const { counts, summary, errors, warnings } = result;
  const lines = [`Проверено дело: ${caseDir}`,
    `Записей: лица=${counts.persons}, артефакты=${counts.artifacts}, утверждения=${counts.claims}, связи=${counts.relationships}, поиски=${counts.searches}`,
    '', 'СВОДКА:'];
  const openStatuses = ['hypothesis', 'single-source', 'unresolved', 'contradicted', 'пусто'];
  for (const [label, key] of [['утверждения', 'claims_by_status'], ['связи', 'relationships_by_status']]) {
    const values = summary[key];
    const line = Object.keys(values).sort(compareStrings).map((status) => `${status}=${values[status]}`).join(', ');
    const pending = openStatuses.reduce((total, status) => total + (values[status] ?? 0), 0);
    lines.push(`- ${label}: ${line || 'нет'}; без кроссподтверждения: ${pending}`);
  }
  if (verifyLocal) {
    const local = summary.local_files;
    lines.push(`- локальные файлы: совпало=${local.matched}, расхождений=${local.mismatched}, `
      + `недоступно=${local.unavailable}, без привязки=${local.unattributed}, пропущено=${local.skipped}`);
  }
  if (Object.keys(markers).length) {
    lines.push('- в отчёте: ' + Object.entries(markers).map(([name, total]) => `[${name}]=${total}`).join(', '));
  }
  if (summary.artifacts_without_search_rows?.length) {
    lines.push('- артефакты без строки журнала (включая материалы пользователя): ' + summary.artifacts_without_search_rows.join(', '));
  }
  if (errors.length) lines.push('', 'ОШИБКИ:', ...errors.map((item) => `- ${item}`));
  if (warnings.length) lines.push('', 'ПРЕДУПРЕЖДЕНИЯ:', ...warnings.map((item) => `- ${item}`));
  if (!errors.length && !warnings.length) lines.push('Ошибок и предупреждений в проверенных данных не найдено.');
  process.stdout.write(lines.join('\n') + '\n');
}

export async function main(argv) {
  const parser = new ArgumentParser({ description: 'Проверяет целостность реестров и минимальные условия кроссподтверждения.' });
  parser.addArgument({ flag: '--case-dir', required: true, help: 'Директория дела' });
  parser.addArgument({ flag: '--json', action: 'store_true', help: 'Вывести JSON' });
  parser.addArgument({ flag: '--verify-local-files', action: 'store_true', help: 'Сверить сохранённые локальные файлы с SHA-256 реестра' });
  parser.addArgument({
    flag: '--report', action: 'append',
    help: 'Отчёт (.md или .html): путь от папки дела или абсолютный, в том числе вне дела; можно повторять. '
      + 'По умолчанию final-report.md и report.html, если они есть; указанный явно, но отсутствующий файл — ошибка',
  });
  parser.addArgument({
    flag: '--search-log', action: 'append',
    help: 'Часть журнала поиска относительно папки дела; можно повторять. По умолчанию search-log.csv, если он есть; '
      + 'ID поисков должны быть уникальны во всех выбранных частях',
  });
  parser.addArgument({ flag: '--strict', action: 'store_true', help: 'Возвращать ненулевой код также при предупреждениях' });
  const args = parser.parse(argv);
  const caseDir = resolvePath(args.case_dir);
  const errors = [];
  const warnings = [];

  if (!fs.statSync(caseDir, { throwIfNoEntry: false })?.isDirectory()) {
    process.stderr.write(`Ошибка: директория дела не найдена: ${caseDir}\n`);
    return 2;
  }

  const data = {};
  for (const [filename, required] of Object.entries(REQUIRED_FILES)) {
    const file = path.join(caseDir, filename);
    if (!isFile(file)) {
      errors.push(`Отсутствует обязательный файл: ${filename}`);
      data[filename] = [];
      continue;
    }
    const [rows, fileErrors] = readCsv(file, required);
    errors.push(...fileErrors);
    data[filename] = rows;
  }
  const artifacts = data['artifact-register.csv'];
  const claims = data['claims-register.csv'];
  const relationships = data['relationship-register.csv'];
  const persons = data['person-register.csv'];

  for (const [rows, name, label] of [
    [artifacts, 'artifact_id', 'артефакта'],
    [claims, 'claim_id', 'утверждения'],
    [relationships, 'relationship_id', 'связи'],
    [persons, 'person_id', 'лица'],
  ]) {
    const duplicates = duplicateIds(rows, name);
    if (duplicates.length) errors.push(`Дублирующиеся ID ${label}: ${duplicates.join(', ')}`);
    rows.forEach((row, index) => {
      if (!field(row, name)) warnings.push(`${name}: пустой ID в строке ${index + 2}`);
    });
  }

  const artifactById = new Map(artifacts.filter((row) => row.artifact_id).map((row) => [row.artifact_id, row]));
  const claimById = new Map(claims.filter((row) => row.claim_id).map((row) => [row.claim_id, row]));
  const personIds = new Set(persons.filter((row) => row.person_id).map((row) => row.person_id));

  for (const row of persons) {
    for (const artifactId of splitIds(field(row, 'source_artifact_ids'))) {
      if (!artifactById.has(artifactId)) {
        warnings.push(`${field(row, 'person_id') || '<без ID>'}: в source_artifact_ids указан ${artifactId}, `
          + 'которого нет в реестре артефактов этого дела');
      }
    }
  }

  const malformedArtifactGroups = new Map();
  for (const [artifactId, row] of artifactById) {
    const group = field(row, 'independence_group');
    if (!group) warnings.push(`${artifactId}: не указан independence_group`);
    else if (group.includes(';') || group.includes(',')) {
      malformedArtifactGroups.set(artifactId, new Set(splitIds(group).map(casefold)));
      errors.push(`${artifactId}: independence_group должен содержать одну группу; разделите сводку разных исходных записей на артефакты`);
    }
    for (const personId of splitIds(field(row, 'person_ids'))) {
      if (!personIds.has(personId)) errors.push(`${artifactId}: неизвестный person_id ${personId}`);
    }
    for (const claimId of splitIds(field(row, 'related_claim_ids'))) {
      if (!claimById.has(claimId)) errors.push(`${artifactId}: неизвестный related claim_id ${claimId}`);
    }
  }

  const context = { artifactById, claimById, personIds, malformedArtifactGroups, errors, warnings };
  for (const [claimId, row] of claimById) auditClaim(claimId, row, context);
  for (const row of relationships) auditRelationship(row, context);

  // Итоговые отчёты: ссылки и статусы должны совпадать с реестрами.
  let markers = {};
  const reports = []; // [имя для сообщений, вид, текст]
  const selectedReports = new Set();
  for (const value of args.report ?? DEFAULT_REPORTS) {
    // Отчёт в деле называется путём от папки дела; явно указанный отчёт может лежать и вне дела.
    let target;
    let name;
    let roots;
    try {
      const relative = caseRelative(caseDir, value);
      target = path.join(caseDir, relative);
      name = posix(relative);
      roots = [caseDir];
    } catch (error) {
      if (!(error instanceof OutsideCase)) throw error;
      target = path.resolve(caseDir, expandUser(value));
      name = target;
      roots = [];
    }
    const identity = process.platform === 'win32' ? target.toLowerCase() : target;
    if (selectedReports.has(identity)) continue;
    selectedReports.add(identity);
    const kind = REPORT_KINDS[casefold(path.extname(target))];
    if (!kind) {
      errors.push(`${name}: неизвестный вид отчёта, ожидается .md или .html`);
      continue;
    }
    let text;
    try {
      const directory = checkedDirectory(path.dirname(target), { caseRoots: roots });
      text = boundedReportText(path.join(directory, path.basename(target)), MAX_REPORT_BYTES);
    } catch (error) {
      if (error?.code === 'ENOENT') text = null;
      else {
        const message = error?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? "'utf-8' codec can't decode bytes" : error.message;
        errors.push(`${name}: не удалось безопасно прочитать отчёт (${pyExceptionName(error)}): ${message}`);
        continue;
      }
    }
    if (text === null) {
      if (args.report) errors.push(`${name}: отчёт не найден`);
      continue;
    }
    reports.push([name, kind, universalNewlines(text)]);
  }
  if (reports.length) {
    const knownIds = new Map(['A-', 'C-', 'R-', 'P-'].map((prefix) => [prefix, new Set()]));
    for (const [rows, name] of [[artifacts, 'artifact_id'], [claims, 'claim_id'], [relationships, 'relationship_id'], [persons, 'person_id']]) {
      for (const row of rows) {
        const id = field(row, name);
        if (id && idPrefix(id) !== id) {
          if (!knownIds.has(idPrefix(id))) knownIds.set(idPrefix(id), new Set());
          knownIds.get(idPrefix(id)).add(id);
        }
      }
    }
    const statuses = new Map([...claimById].map(([id, row]) => [id, casefold(field(row, 'status'))]));
    for (const row of relationships) if (row.relationship_id) statuses.set(row.relationship_id, casefold(field(row, 'status')));
    const confidences = new Map([...claimById].map(([id, row]) => [id, casefold(field(row, 'confidence'))]));
    for (const row of relationships) if (row.relationship_id) confidences.set(row.relationship_id, casefold(field(row, 'confidence')));
    // Маркеры берутся из Markdown-отчётов, а при их отсутствии — из HTML.
    const markdownMarkers = {};
    const htmlMarkersTotal = {};
    const add = (total, values) => { for (const [key, value] of Object.entries(values)) total[key] = (total[key] ?? 0) + value; };
    for (const [name, kind, text] of reports) {
      if (kind === 'markdown') {
        const [reportErrors, reportMarkers] = auditReport(text, knownIds, statuses, name);
        errors.push(...reportErrors);
        warnings.push(...auditInlineStatuses(text, statuses, confidences, name));
        add(markdownMarkers, reportMarkers);
        continue;
      }
      // HTML читается только как локальный текст: скрипты, адреса и стили не исполняются.
      let parsed;
      try {
        parsed = readReportHtml(text);
      } catch (error) {
        warnings.push(`${name}: не удалось прочитать текст (${pyExceptionName(error)}); сверьте отчёт средствами агента`);
        continue;
      }
      const [htmlErrors, htmlMarkers] = auditReport(parsed.text, knownIds, statuses, name, { checkMarkdown: false });
      errors.push(...htmlErrors);
      warnings.push(...auditInlineStatuses(parsed.text, statuses, confidences, name));
      warnings.push(...auditHtmlTables(parsed.rows, statuses, confidences, name));
      add(htmlMarkersTotal, htmlMarkers);
    }
    if (reports.some(([, kind]) => kind === 'markdown')) markers = markdownMarkers;
    else if (reports.some(([, kind]) => kind === 'html')) markers = htmlMarkersTotal;
  }

  // Журнал поисков необязателен; находка без артефакта — предупреждение.
  const searchRows = [];
  let artifactsWithoutSearchRows = null;
  const searchErrors = [];
  const searchWarnings = [];
  const searchIdParts = new Map();
  const selectedLogs = new Set();
  for (const value of args.search_log ?? DEFAULT_SEARCH_LOGS) {
    let relative;
    try {
      relative = caseRelative(caseDir, value);
    } catch (error) {
      if (!(error instanceof OutsideCase)) throw error;
      searchErrors.push(`--search-log ${error.message}`);
      continue;
    }
    const name = posix(relative);
    const file = path.join(caseDir, relative);
    let identity;
    try {
      identity = fs.realpathSync.native(file);
      if (!isInside(identity, caseDir)) {
        searchErrors.push(`${name}: журнал поиска ведёт за пределы папки дела`);
        continue;
      }
      if (!fs.statSync(identity).isFile()) {
        searchErrors.push(`${name}: журнал поиска не является обычным файлом`);
        continue;
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (args.search_log || fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) searchErrors.push(`${name}: журнал поиска не найден`);
      } else searchErrors.push(`${name}: ошибка чтения: ${error.message}`);
      continue;
    }
    const key = process.platform === 'win32' ? identity.toLowerCase() : identity;
    if (selectedLogs.has(key)) continue;
    selectedLogs.add(key);
    const [partRows, partErrors] = readCsv(file, ['search_id', 'result_status', 'artifact_ids'], name);
    // Предупреждения строк сохраняются, но неудачное чтение не доказывает пустой журнал.
    if (partRows.length) searchWarnings.push(...partErrors);
    else searchErrors.push(...partErrors);
    for (const row of partRows) {
      if (field(row, 'search_id')) {
        if (!searchIdParts.has(row.search_id)) searchIdParts.set(row.search_id, []);
        searchIdParts.get(row.search_id).push(name);
      }
    }
    searchRows.push(...partRows);
  }
  errors.push(...searchErrors);
  warnings.push(...searchWarnings);
  for (const searchId of sortedStrings(searchIdParts.keys())) {
    const parts = searchIdParts.get(searchId);
    if (parts.length > 1) errors.push(`Дублирующийся ID поиска ${searchId}: ` + sortedStrings(new Set(parts)).join(', '));
  }
  if (selectedLogs.size) {
    const searchedArtifactIds = new Set();
    for (const row of searchRows) {
      const label = field(row, 'search_id') || '<без ID>';
      for (const personId of splitIds(field(row, 'target_person_ids'))) {
        if (!personIds.has(personId)) {
          warnings.push(`${label}: в target_person_ids указан ${personId}, которого нет в реестре лиц этого дела`);
        }
      }
      const artifactIds = splitIds(field(row, 'artifact_ids'));
      for (const id of artifactIds) searchedArtifactIds.add(id);
      for (const artifactId of artifactIds) {
        if (!artifactById.has(artifactId)) warnings.push(`${label}: неизвестный artifact_id ${artifactId} в журнале поиска`);
      }
      if (casefold(pyStrip(field(row, 'result_status'))) === 'found' && !pyStrip(field(row, 'artifact_ids'))) {
        warnings.push(`${label}: result_status=found, но artifact_ids пуст — находка не зарегистрирована как артефакт`);
      }
    }
    if (!searchErrors.length && !searchWarnings.length) {
      artifactsWithoutSearchRows = sortedStrings([...artifactById.keys()].filter((id) => !searchedArtifactIds.has(id)));
    }
  }

  // Сводка готовности: что ещё не снято. Не ошибки — для решения, выдавать ли отчёт.
  const byStatus = (rows) => Object.fromEntries(count(rows.map((row) => field(row, 'status') || 'пусто')));
  const result = {
    case_dir: caseDir,
    counts: {
      persons: persons.length,
      artifacts: artifacts.length,
      claims: claims.length,
      relationships: relationships.length,
      searches: searchRows.length,
    },
    summary: { claims_by_status: byStatus(claims), relationships_by_status: byStatus(relationships), report_markers: markers },
    errors,
    warnings,
  };
  if (artifactsWithoutSearchRows !== null) result.summary.artifacts_without_search_rows = artifactsWithoutSearchRows;
  if (args.verify_local_files) result.summary.local_files = verifyLocalFiles(caseDir, artifacts, errors, warnings);

  if (args.json) process.stdout.write(dumps(result, { indent: 2 }) + '\n');
  else printText(result, caseDir, markers, args.verify_local_files);

  if (errors.length) return 1;
  return warnings.length && args.strict ? 1 : 0;
}

runMain(import.meta.url, main);
