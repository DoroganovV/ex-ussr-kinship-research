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
import { resolvePath } from './research_common.mjs';

const REQUIRED_FILES = {
  'artifact-register.csv': ['artifact_id', 'independence_group', 'directness', 'originality', 'related_claim_ids', 'status'],
  'claims-register.csv': ['claim_id', 'artifact_ids', 'supporting_independence_groups', 'contradicting_artifact_ids', 'status', 'rationale'],
  'relationship-register.csv': ['relationship_id', 'person_a_id', 'person_b_id', 'claim_ids', 'supporting_artifact_ids',
    'contradicting_artifact_ids', 'independence_groups', 'status', 'rationale'],
  'person-register.csv': ['person_id'],
};

const CORROBORATED = new Set(['corroborated', 'strongly-corroborated']);
const VALID_CONFIDENCE = new Set(['', 'low', 'moderate', 'high']);
const VALID_CLAIM_STATUSES = new Set(['', 'hypothesis', 'single-source', 'corroborated', 'strongly-corroborated', 'contradicted', 'unresolved']);
const DIRECT_ORIGINALITY = new Set(['original', 'image-of-original', 'official-extract']);
const UNKNOWN_PROVENANCE = new Set(['', 'unknown', 'неизвестно', 'не установлено']);

const field = (row, name) => row?.[name] ?? '';
const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

export function splitIds(value) {
  if (!value) return [];
  return value.replaceAll(',', ';').split(';').map((part) => pyStrip(part)).filter(Boolean);
}

export function readCsv(file, required) {
  const name = path.basename(file);
  const errors = [];
  let reader;
  try {
    reader = dictReader(decodeUtf8(fs.readFileSync(file), { sig: true }));
  } catch (error) {
    if (!error.code || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
    return [[], [`${name}: ошибка чтения: ${error.message}`]];
  }
  if (reader.fieldnames === null) return [[], [`${name}: отсутствует строка заголовка`]];
  const missing = sortedStrings(required.filter((column) => !reader.fieldnames.includes(column)));
  if (missing.length) errors.push(`${name}: отсутствуют колонки: ${missing.join(', ')}`);
  const rows = [];
  for (const { row, extra, lineNum } of reader.rows) {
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

function unbackedDeclaredGroups(declared, valid, artifactIds, malformedArtifactGroups) {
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

const REPORT_MARKERS = ['[неразборчиво]', '[предположительно'];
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
export function auditHtmlTables(rows, statuses, confidences) {
  const warnings = [];
  for (const [number, cells] of rows) {
    if (!cells.length || !statuses.has(cells[0])) continue;
    const itemId = cells[0];
    for (const cell of cells.slice(1)) {
      const match = CELL_STATUS.exec(cell);
      if (!match) continue;
      const difference = statusDifference(itemId, match[1], match[2], statuses, confidences);
      if (difference) {
        warnings.push(`report.html:${number}: ${itemId} — возможное расхождение в таблице: ${difference}; проверьте контекст и актуальность`);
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
  for (const prefix of sortedStrings(knownIds.keys())) {
    const ids = knownIds.get(prefix);
    const pattern = new RegExp(`(?<![${WORD}-])${escapeRegExp(prefix)}\\p{Nd}+(?![${WORD}])`, 'gu');
    const cited = new Set(text.match(pattern) ?? []);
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
  const markers = Object.fromEntries(REPORT_MARKERS.map((marker) => [pyStrip(marker, '[]'), text.split(marker).length - 1]));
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

function printText(result, caseDir, markers) {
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

  // Итоговый отчёт: ссылки и статусы должны совпадать с реестрами.
  let markers = {};
  const report = path.join(caseDir, 'final-report.md');
  const htmlReport = path.join(caseDir, 'report.html');
  if (isFile(report) || isFile(htmlReport)) {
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
    if (isFile(report)) {
      const text = universalNewlines(decodeUtf8(fs.readFileSync(report), { sig: true }));
      const [reportErrors, reportMarkers] = auditReport(text, knownIds, statuses);
      errors.push(...reportErrors);
      markers = reportMarkers;
      warnings.push(...auditInlineStatuses(text, statuses, confidences, 'final-report.md'));
    }
    if (isFile(htmlReport)) {
      // HTML читается только как локальный текст: скрипты, адреса и стили не исполняются.
      let parsed = null;
      try {
        parsed = readReportHtml(universalNewlines(decodeUtf8(fs.readFileSync(htmlReport), { sig: true })));
      } catch (error) {
        const kind = error instanceof TypeError && error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? 'UnicodeDecodeError'
          : error.code ? 'OSError' : error.name;
        warnings.push(`report.html: не удалось прочитать текст (${kind}); сверьте отчёт средствами агента`);
      }
      if (parsed) {
        const [htmlErrors, htmlMarkers] = auditReport(parsed.text, knownIds, statuses, 'report.html', { checkMarkdown: false });
        errors.push(...htmlErrors);
        warnings.push(...auditInlineStatuses(parsed.text, statuses, confidences, 'report.html'));
        warnings.push(...auditHtmlTables(parsed.rows, statuses, confidences));
        if (!isFile(report)) markers = htmlMarkers;
      }
    }
  }

  // Журнал поисков необязателен; находка без артефакта — предупреждение.
  let searchRows = [];
  let artifactsWithoutSearchRows = null;
  const searchLog = path.join(caseDir, 'search-log.csv');
  if (isFile(searchLog)) {
    const [rows, searchErrors] = readCsv(searchLog, ['search_id', 'result_status', 'artifact_ids']);
    searchRows = rows;
    warnings.push(...searchErrors);
    const searchedArtifactIds = new Set();
    for (const row of searchRows) {
      const label = field(row, 'search_id') || '<без ID>';
      const artifactIds = splitIds(field(row, 'artifact_ids'));
      for (const id of artifactIds) searchedArtifactIds.add(id);
      for (const artifactId of artifactIds) {
        if (!artifactById.has(artifactId)) warnings.push(`${label}: неизвестный artifact_id ${artifactId} в журнале поиска`);
      }
      if (casefold(pyStrip(field(row, 'result_status'))) === 'found' && !pyStrip(field(row, 'artifact_ids'))) {
        warnings.push(`${label}: result_status=found, но artifact_ids пуст — находка не зарегистрирована как артефакт`);
      }
    }
    if (!searchErrors.length) artifactsWithoutSearchRows = sortedStrings([...artifactById.keys()].filter((id) => !searchedArtifactIds.has(id)));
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

  if (args.json) process.stdout.write(dumps(result, { indent: 2 }) + '\n');
  else printText(result, caseDir, markers);

  if (errors.length) return 1;
  return warnings.length && args.strict ? 1 : 0;
}

runMain(import.meta.url, main);
