#!/usr/bin/env node
// Проверяет перекрёстные ссылки и заявленное подтверждение, не присваивая истинности.
import fs from 'node:fs';
import path from 'node:path';

import { ArgumentParser, runMain } from './cli.mjs';
import {
  casefold, compareStrings, decodeUtf8, dictReader, dumps, pyRepr, pyStrip, sortedStrings, splitLines, universalNewlines,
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
const VALID_CLAIM_STATUSES = new Set(['', 'hypothesis', 'single-source', 'corroborated', 'strongly-corroborated', 'contradicted', 'unresolved']);
const DIRECT_ORIGINALITY = new Set(['original', 'image-of-original', 'official-extract']);
const UNKNOWN_PROVENANCE = new Set(['', 'unknown', 'неизвестно', 'не установлено']);

const field = (row, name) => row?.[name] ?? '';
const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

export function splitIds(value) {
  if (!value) return [];
  return value.replaceAll(',', ';').split(';').map((part) => pyStrip(part)).filter(Boolean);
}

function readCsv(file, required) {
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

function duplicateIds(rows, name) {
  const ids = rows.map((row) => field(row, name)).filter(Boolean);
  return sortedStrings([...count(ids)].filter(([, total]) => total > 1).map(([id]) => id));
}

export function artifactGroups(artifactIds, artifactById) {
  const groups = new Set();
  for (const id of artifactIds) {
    const group = pyStrip(field(artifactById.get(id), 'independence_group'));
    if (group) groups.add(casefold(group));
  }
  return groups;
}

// Одна и та же запись должна быть прямой и иметь описанное происхождение. Непустое описание
// и локатор — проверка заполнения, не доказательство подлинности документа.
export function hasDirectRecord(artifactIds, artifactById) {
  return artifactIds.some((id) => {
    const row = artifactById.get(id);
    return casefold(field(row, 'directness')) === 'direct'
      && DIRECT_ORIGINALITY.has(casefold(field(row, 'originality')))
      && !UNKNOWN_PROVENANCE.has(casefold(pyStrip(field(row, 'provenance_level'))))
      && Boolean(pyStrip(field(row, 'source_url_or_path')) || pyStrip(field(row, 'archival_reference')));
  });
}

// Префикс ID без номера: 'A-0001' -> 'A-'.
const idPrefix = (value) => value.replace(/[0-9]+$/, '');

const REPORT_MARKERS = ['[неразборчиво]', '[предположительно'];
const HEADING = /^#{2,6}[\s\x1c-\x1f\x85]/;
const WORD = '\\p{L}\\p{N}_';
const FIELD_STATUS = new RegExp(`^\\*\\*[^*]+:\\*\\*[\\s\\x1c-\\x1f\\x85]*\`?([${WORD}-]+)\`?`, 'u');
const escapeRegExp = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

// Сверяет ID и статусы итогового отчёта с реестрами. knownIds: префикс -> Set ID этого
// префикса; стандартные префиксы проверяются и при пустых реестрах.
export function auditReport(text, knownIds, statuses) {
  const errors = [];
  for (const prefix of sortedStrings(knownIds.keys())) {
    const ids = knownIds.get(prefix);
    const pattern = new RegExp(`(?<![${WORD}-])${escapeRegExp(prefix)}\\p{Nd}+(?![${WORD}])`, 'gu');
    const cited = new Set(text.match(pattern) ?? []);
    for (const id of sortedStrings([...cited].filter((value) => !ids.has(value)))) {
      errors.push(`final-report.md: ссылка на ${id}, которого нет в реестрах`);
    }
  }
  const valid = new Set([...VALID_CLAIM_STATUSES].filter(Boolean));
  let sectionId = '';
  let sectionChecked = false;
  splitLines(text).forEach((line, index) => {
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
        errors.push(`final-report.md:${number}: ${rowId} — в отчёте ${rowStatuses[0]}, в реестре ${statuses.get(rowId) || 'пусто'}`);
      }
      return;
    }
    // Первое поле вида **Статус:** value в секции связи/утверждения.
    const match = FIELD_STATUS.exec(stripped);
    if (sectionId && !sectionChecked && match && valid.has(match[1])) {
      sectionChecked = true;
      if (match[1] !== statuses.get(sectionId)) {
        errors.push(`final-report.md:${number}: ${sectionId} — в отчёте ${match[1]}, в реестре ${statuses.get(sectionId) || 'пусто'}`);
      }
    }
  });
  const markers = Object.fromEntries(REPORT_MARKERS.map((marker) => [pyStrip(marker, '[]'), text.split(marker).length - 1]));
  return [errors, markers];
}

function auditClaim(claimId, row, context) {
  const { artifactById, personIds, errors, warnings } = context;
  const status = field(row, 'status');
  if (!VALID_CLAIM_STATUSES.has(status)) warnings.push(`${claimId}: неизвестный статус ${pyRepr(status)}`);
  for (const personId of splitIds(field(row, 'subject_person_ids'))) {
    if (!personIds.has(personId)) errors.push(`${claimId}: неизвестный subject_person_id ${personId}`);
  }
  const referenced = splitIds(field(row, 'artifact_ids'));
  const contradictory = splitIds(field(row, 'contradicting_artifact_ids'));
  for (const artifactId of [...referenced, ...contradictory]) {
    if (!artifactById.has(artifactId)) errors.push(`${claimId}: неизвестный artifact_id ${artifactId}`);
  }
  const groups = artifactGroups(referenced, artifactById);
  for (const group of sortedStrings(new Set(splitIds(field(row, 'supporting_independence_groups'))))) {
    if (!groups.has(casefold(group))) errors.push(`${claimId}: independence_group ${group} заявлен, но ни один из artifact_ids к нему не относится`);
  }
  if (CORROBORATED.has(status)) {
    if (groups.size < 2) warnings.push(`${claimId}: статус ${status}, но найдено независимых групп: ${groups.size}`);
    if (!field(row, 'rationale')) warnings.push(`${claimId}: для ${status} отсутствует rationale`);
    if (contradictory.length) {
      warnings.push(`${claimId}: статус ${status}, но указаны противоречащие артефакты; проверьте и объясните, разрешён ли существенный конфликт`);
    }
  }
  if (status === 'single-source' && groups.size > 1) {
    warnings.push(`${claimId}: несколько независимых групп, но статус всё ещё single-source; проверьте конфликт/полноту`);
  }
  if (status === 'strongly-corroborated' && !hasDirectRecord(referenced, artifactById)) {
    warnings.push(`${claimId}: strongly-corroborated без единой прямой записи с указанным происхождением и локатором оригинала, образа или официальной выписки`);
  }
}

function auditRelationship(row, context) {
  const { artifactById, claimById, personIds, errors, warnings } = context;
  const relationId = row.relationship_id ?? '<без ID>';
  const status = field(row, 'status');
  if (!VALID_CLAIM_STATUSES.has(status)) warnings.push(`${relationId}: неизвестный статус ${pyRepr(status)}`);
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
  for (const group of sortedStrings(new Set(splitIds(field(row, 'independence_groups'))))) {
    if (!groups.has(casefold(group))) errors.push(`${relationId}: independence_group ${group} заявлен, но ни один из артефактов связи к нему не относится`);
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
  if (errors.length) lines.push('', 'ОШИБКИ:', ...errors.map((item) => `- ${item}`));
  if (warnings.length) lines.push('', 'ПРЕДУПРЕЖДЕНИЯ:', ...warnings.map((item) => `- ${item}`));
  if (!errors.length && !warnings.length) lines.push('Ошибок и предупреждений не найдено.');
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

  for (const [artifactId, row] of artifactById) {
    if (!pyStrip(field(row, 'independence_group'))) warnings.push(`${artifactId}: не указан independence_group`);
    for (const personId of splitIds(field(row, 'person_ids'))) {
      if (!personIds.has(personId)) errors.push(`${artifactId}: неизвестный person_id ${personId}`);
    }
    for (const claimId of splitIds(field(row, 'related_claim_ids'))) {
      if (!claimById.has(claimId)) errors.push(`${artifactId}: неизвестный related claim_id ${claimId}`);
    }
  }

  const context = { artifactById, claimById, personIds, errors, warnings };
  for (const [claimId, row] of claimById) auditClaim(claimId, row, context);
  for (const row of relationships) auditRelationship(row, context);

  // Итоговый отчёт: ссылки и статусы должны совпадать с реестрами.
  let markers = {};
  const report = path.join(caseDir, 'final-report.md');
  if (isFile(report)) {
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
    const statuses = new Map([...claimById].map(([id, row]) => [id, field(row, 'status')]));
    for (const row of relationships) if (row.relationship_id) statuses.set(row.relationship_id, field(row, 'status'));
    const text = universalNewlines(decodeUtf8(fs.readFileSync(report), { sig: true }));
    const [reportErrors, reportMarkers] = auditReport(text, knownIds, statuses);
    errors.push(...reportErrors);
    markers = reportMarkers;
  }

  // Журнал поисков необязателен; находка без артефакта — предупреждение.
  let searchRows = [];
  const searchLog = path.join(caseDir, 'search-log.csv');
  if (isFile(searchLog)) {
    const [rows, searchErrors] = readCsv(searchLog, ['search_id', 'result_status', 'artifact_ids']);
    searchRows = rows;
    warnings.push(...searchErrors);
    for (const row of searchRows) {
      const label = field(row, 'search_id') || '<без ID>';
      for (const artifactId of splitIds(field(row, 'artifact_ids'))) {
        if (!artifactById.has(artifactId)) warnings.push(`${label}: неизвестный artifact_id ${artifactId} в журнале поиска`);
      }
      if (casefold(pyStrip(field(row, 'result_status'))) === 'found' && !pyStrip(field(row, 'artifact_ids'))) {
        warnings.push(`${label}: result_status=found, но artifact_ids пуст — находка не зарегистрирована как артефакт`);
      }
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

  if (args.json) process.stdout.write(dumps(result, { indent: 2 }) + '\n');
  else printText(result, caseDir, markers);

  if (errors.length) return 1;
  return warnings.length && args.strict ? 1 : 0;
}

runMain(import.meta.url, main);
