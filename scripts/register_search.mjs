#!/usr/bin/env node
// Регистрирует находки (FamilySearch, GWAR или любой сайт через ручной JSON) в существующем деле,
// не утверждая личностей.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { ArgumentParser, runMain } from './cli.mjs';
import {
  decodeUtf8, dictReader, dumps, get, isDict, pyStr, pyStrip, quote, sortedStrings, truthy, urlsplit, writeCsv,
} from './py_compat.mjs';
import {
  SourceError, atomicBytes, expandUser, fingerprint, outputJson, outsideSkill, resolvePath, stateLock, timestamp,
} from './research_common.mjs';
import { sha256File } from './hash_artifact.mjs';

export function readRegister(file, idField) {
  const name = path.basename(file);
  const reader = dictReader(decodeUtf8(fs.readFileSync(file), { sig: true }));
  const fields = reader.fieldnames;
  if (!fields?.length || !fields.includes(idField)) throw new SourceError(`Некорректный реестр ${name}.`);
  if (reader.rows.some(({ row, extra }) => extra || Object.values(row).includes(null))) {
    throw new SourceError(`Повреждена строка CSV: ${name}.`);
  }
  const rows = reader.rows.map(({ row }) => row);
  const ids = rows.map((row) => row[idField]);
  if (ids.some((value) => !value) || new Set(ids).size !== ids.length) throw new SourceError(`Пустые или повторные ID в ${name}.`);
  return [fields, rows];
}

export function saveRegister(file, fields, rows) {
  atomicBytes(file, Buffer.from(writeCsv(fields, rows), 'utf8'));
}

// Ширина номера берётся из реестра: в деле могут быть A-001…A-242 (3 знака),
// в шаблоне навыка — A-0001 (4 знака). Новый ID продолжает местную нумерацию.
export function nextId(rows, field, prefix) {
  const digits = rows.flatMap((row) => {
    const value = row[field];
    return value.startsWith(prefix) && /^[0-9]+$/.test(value.slice(prefix.length)) ? [value.slice(prefix.length)] : [];
  });
  const width = digits.length ? Math.max(...digits.map((value) => value.length)) : 4;
  return prefix + String(Math.max(0, ...digits.map((value) => parseInt(value, 10))) + 1).padStart(width, '0');
}

const encode = (value) => dumps(value, { sortKeys: true });
const unique = (values) => [...new Set(values)];
const sha256 = (content) => createHash('sha256').update(content).digest('hex');

function fsItems(data) {
  const candidates = get(data, 'candidates');
  if (!Array.isArray(candidates)) throw new SourceError('Передайте результат локального анализа фрагментов FamilySearch.');
  return candidates.map((candidate) => {
    const record = get(candidate, 'record');
    const rid = get(candidate, 'rid');
    if (!truthy(rid) || !isDict(record) || !isDict(get(record, 'persons')) || !truthy(record.persons)) {
      throw new SourceError('Некорректный кандидат FamilySearch.');
    }
    const people = record.persons;
    const principal = Object.keys(people).find((pid) => truthy(get(people[pid], 'principal'))) ?? Object.keys(people)[0];
    const ark = get(people[principal], 'ark', '');
    let url = ''; // Публичного адреса нет: остаётся локальный снимок источника.
    if (truthy(get(record, 'browser_url'))) url = record.browser_url;
    else if (ark.startsWith('https://www.familysearch.org/')) url = ark;
    else if (ark && !urlsplit(ark).scheme) url = 'https://www.familysearch.org/ark:/61903/1:1:' + quote(ark);
    const locations = get(candidate, 'locations', []);
    const local = get(record, 'identifier_kind') === 'local-browser-observation';
    const names = unique(Object.values(people).flatMap((person) => {
      const listed = get(person, 'names');
      return truthy(listed) ? listed : [get(person, 'name', '')];
    }).filter(Boolean));
    return {
      id: pyStr(rid), snapshot: record, locations, captured_at: get(record, 'captured_at', ''),
      source_title: 'FamilySearch — индекс записи ' + pyStr(rid), source_url_or_path: url,
      repository_or_archive: 'FamilySearch; архив оригинала уточнить',
      archival_reference: encode({ RID: local ? '' : rid, local_observation_id: local ? rid : '', locations }),
      names_as_written: names.join('; '),
      summary: 'Кандидат из текстового фрагмента индекса; личность и родство требуют проверки.',
    };
  });
}

// Маршруты карточек донесений и госпиталей — из PR #50 (2026-10-27), военнопленных — из PR #64 (2026-10-28).
const GWAR_CARD_PAGES = ['chelovek_donesenie', 'chelovek_gospital', 'chelovek_plen'];

export function gwarItems(data) {
  if (!Array.isArray(get(data, 'hits'))) throw new SourceError('Для GWAR передайте результат search или volost.');
  return data.hits.map((hit) => {
    if (!isDict(hit) || !truthy(get(hit, '_id')) || !isDict(get(hit, '_source'))) throw new SourceError('Некорректная карточка GWAR.');
    const source = hit._source;
    const text = (field) => (truthy(get(source, field)) ? pyStr(source[field]) : '');
    const identity = ['_index', '_type', '_id'].map((field) => pyStr(get(hit, field, ''))).join('|');
    const name = pyStrip(['last_name', 'first_name', 'middle_name'].map(text).join(' '));
    let url = 'https://gwar.mil.ru/heroes/';
    if (GWAR_CARD_PAGES.includes(get(hit, '_type')) && /^[0-9]+$/.test(pyStr(hit._id))) url += `${hit._type}${hit._id}/`;
    return {
      id: identity, snapshot: hit, captured_at: get(data, 'captured_at', ''),
      source_title: 'GWAR — ' + (name || pyStr(hit._id)),
      source_url_or_path: url, repository_or_archive: 'GWAR; архив оригинала уточнить',
      archival_reference: encode({
        card: identity, documents_pages: get(source, 'documents_pages', {}), military_unit_name: get(source, 'military_unit_name', ''),
      }),
      record_date: text('event_date_from'),
      // В донесениях birth_place обычно пуст, заполнены волость, уезд и губерния.
      place_as_written: ['birth_place', 'birth_place_volost', 'birth_place_uezd', 'birth_place_gubernia'].map(text).filter(Boolean).join(', '),
      names_as_written: name,
      summary: 'Карточка Первой мировой; место и одноимённые лица требуют проверки по документу.',
    };
  });
}

const MANUAL_TEXT_FIELDS = ['source_url_or_path', 'source_url', 'local_path', 'repository_or_archive',
  'archival_reference', 'record_date', 'place_as_written', 'names_as_written',
  'language_script', 'summary', 'independence_group', 'source_type', 'legibility',
  'person_ids'];
const MANUAL_ITEM_KEYS = new Set(['id', 'source_title', 'snapshot', ...MANUAL_TEXT_FIELDS]);

// Хеш указанной копии: относительный путь считается от корня дела.
// Не подменять отсутствующую копию одноимённым файлом в другом каталоге
// или хешем снапшота. Пустой результат оставляет проверку копии открытой.
export function localCopyHash(kase, locator) {
  try {
    if (locator.includes('\0')) return '';
    let file = expandUser(locator);
    if (!path.isAbsolute(file)) file = path.join(kase, file);
    return isFile(file) ? sha256File(file) : '';
  } catch {
    return '';
  }
}

// Распознаёт синтаксис URL, не принимая букву диска или имя файла с двоеточием за схему.
export function isUrlLocator(locator) {
  if (/^[A-Za-z]:/.test(locator)) return false;
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(locator);
}

// Разложить локатор по колонкам конкретного реестра.
// Дело может хранить внешнюю ссылку и локальную копию раздельно
// (source_url/local_path) или одной колонкой (source_url_or_path).
// Скрипт подстраивается под шапку реестра, а не диктует её.
export function locatorValues(item, snapshot, fields) {
  const combined = pyStrip(item.source_url_or_path || '');
  const combinedIsUrl = isUrlLocator(combined);
  const explicitUrl = pyStrip(item.source_url || '');
  const url = explicitUrl || (combinedIsUrl ? combined : '');
  const local = pyStrip(item.local_path || '') || (!combinedIsUrl ? combined : '');
  const fallback = String(snapshot); // Публичной ссылки нет — остаётся путь к снапшоту.
  const values = {};
  if (fields.includes('source_url')) values.source_url = url;
  if (fields.includes('local_path')) values.local_path = local || (url ? '' : fallback);
  if (fields.includes('source_url_or_path')) values.source_url_or_path = explicitUrl || combined || local || fallback;
  return values;
}

// Проверяет описанный вручную поиск и приводит его к той же форме, что fsItems и gwarItems.
function manualItems(data) {
  const domain = get(data, 'source_or_domain');
  const query = get(data, 'query');
  if (typeof domain !== 'string' || !pyStrip(domain)) throw new SourceError('Для manual укажите непустой source_or_domain.');
  if (!(isDict(query) && truthy(query)) && !(typeof query === 'string' && pyStrip(query))) {
    throw new SourceError('Для manual укажите query: непустой объект или строку.');
  }
  if (Object.hasOwn(data, 'captured_at') && typeof data.captured_at !== 'string') throw new SourceError('captured_at должен быть строкой.');
  if (!Array.isArray(get(data, 'items'))) throw new SourceError('Для manual items должен быть списком (пустым, если находок нет).');
  return data.items.map((item, index) => {
    const number = index + 1;
    if (!isDict(item)) throw new SourceError(`manual: элемент ${number} должен быть объектом.`);
    const unknown = sortedStrings(Object.keys(item).filter((key) => !MANUAL_ITEM_KEYS.has(key)));
    if (unknown.length) throw new SourceError(`manual: элемент ${number} содержит неизвестные поля: ${unknown.join(', ')}.`);
    for (const field of ['id', 'source_title']) {
      if (typeof get(item, field) !== 'string' || !pyStrip(item[field])) throw new SourceError(`manual: у элемента ${number} нужно непустое поле ${field}.`);
    }
    for (const field of MANUAL_TEXT_FIELDS) {
      if (Object.hasOwn(item, field) && typeof item[field] !== 'string') throw new SourceError(`manual: поле ${field} элемента ${number} должно быть строкой.`);
    }
    if (Object.hasOwn(item, 'snapshot') && !isDict(item.snapshot)) throw new SourceError(`manual: поле snapshot элемента ${number} должно быть объектом.`);
    const texts = Object.fromEntries(MANUAL_TEXT_FIELDS.filter((field) => !['repository_or_archive', 'summary'].includes(field))
      .map((field) => [field, get(item, field, '')]));
    return {
      id: item.id, snapshot: { source_or_domain: pyStrip(domain), ...item }, captured_at: get(data, 'captured_at', ''),
      source_title: item.source_title, ...texts,
      repository_or_archive: get(item, 'repository_or_archive') || 'уточнить по источнику',
      summary: get(item, 'summary') || 'Наводка из ручного поиска; личность и родство требуют проверки.',
    };
  });
}

function withoutCapture(value) {
  if (Array.isArray(value)) return value.map(withoutCapture);
  if (isDict(value)) return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'captured_at').map(([key, item]) => [key, withoutCapture(item)]));
  return value;
}

function snapshotKey(source, identity, rawSnapshot) {
  let snapshot = withoutCapture(rawSnapshot);
  if (source === 'gwar' && isDict(snapshot)) {
    // Ранжирование поиска разное у запросов той же карточки по имени и по местности.
    snapshot = Object.fromEntries(Object.entries(snapshot).filter(([key]) => !['_score', 'sort', '_explanation'].includes(key)));
  }
  return fingerprint({ source, id: identity, snapshot });
}

const ITEM_READERS = { familysearch: fsItems, gwar: gwarItems, manual: manualItems };
const LOG_DOMAINS = { familysearch: 'familysearch.org', gwar: 'gwar.mil.ru' };
const hasAll = (fields, required) => required.every((name) => fields.includes(name));
const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

export async function register(rawCase, inputPath, goal, { saveRegister: save = saveRegister } = {}) {
  const kase = outsideSkill(rawCase);
  const inputBytes = fs.readFileSync(expandUser(inputPath));
  const data = JSON.parse(decodeUtf8(inputBytes, { sig: true }));
  const source = get(data, 'source');
  if (!isDict(data) || !['familysearch', 'gwar', 'manual'].includes(source)) {
    throw new SourceError('Нужен JSON локального анализа FamilySearch, поиска GWAR или ручного поиска (source: manual).');
  }
  // Весь ввод проверяется до изменения реестров.
  const items = ITEM_READERS[source](data);
  let coverage = get(data, 'coverage');
  // Неизвестное покрытие остаётся частичным: исследователь не обязан придумывать полноту.
  if (source === 'manual' && coverage === null) coverage = { complete: false };
  if (!isDict(coverage) || typeof get(coverage, 'complete') !== 'boolean') throw new SourceError('В результате отсутствует отчёт о покрытии.');
  if (source === 'familysearch' && ['unresolved_pages', 'blocked_pages'].some((key) => truthy(get(coverage, key)))) {
    coverage = { ...coverage, complete: false };
  }
  for (const name of ['person-register.csv', 'claims-register.csv', 'relationship-register.csv', 'case-intake.yaml']) {
    if (!isFile(path.join(kase, name))) throw new SourceError('Сначала создайте дело через init_case.mjs.');
  }
  return stateLock(path.join(kase, '.register-search.lock'), async () => {
    const artifactPath = path.join(kase, 'artifact-register.csv');
    const logPath = path.join(kase, 'search-log.csv');
    const [artifactFields, artifacts] = readRegister(artifactPath, 'artifact_id');
    const [logFields, logs] = readRegister(logPath, 'search_id');
    if (!hasAll(artifactFields, ['artifact_id', 'access_notes', 'originality', 'directness', 'status', 'sha256', 'independence_group'])
      || !hasAll(logFields, ['search_id', 'filters', 'artifact_ids', 'result_status'])) {
      throw new SourceError('Формат реестров не соответствует шаблонам навыка.');
    }
    const existingKeys = new Map();
    let artifactIds = [];
    let added = 0;
    for (const item of items) {
      const key = snapshotKey(source, item.id, item.snapshot);
      const marker = 'source_key=' + key;
      const previous = existingKeys.get(key) ?? artifacts.find((row) => (row.access_notes ?? '').includes(marker));
      if (previous) {
        artifactIds.push(previous.artifact_id);
        continue;
      }
      // Сохраняется исходная запись целиком, а не только выдержка с совпадением фамилии.
      const payload = { source, source_record_id: item.id, record: item.snapshot, locations: item.locations ?? [], registered_at: timestamp() };
      const snapshot = path.join(kase, 'sources', source, key + '.json');
      // Символическая ссылка не должна увести частные материалы дела внутрь навыка.
      outsideSkill(snapshot);
      let content = Buffer.from(dumps(payload, { indent: 2 }) + '\n', 'utf8');
      if (fs.existsSync(snapshot)) {
        content = fs.readFileSync(snapshot);
        const existing = JSON.parse(decodeUtf8(content, { sig: true }));
        if (get(existing, 'source_record_id') !== item.id
          || !isDeepStrictEqual(withoutCapture(get(existing, 'record')), withoutCapture(item.snapshot))) {
          throw new SourceError('Сохранённый артефакт не соответствует исходной записи.');
        }
      } else atomicBytes(snapshot, content);
      const artifactId = nextId(artifacts, 'artifact_id', 'A-');
      const row = Object.create(null);
      for (const field of artifactFields) row[field] = Object.hasOwn(item, field) ? item[field] : '';
      const locators = locatorValues(item, snapshot, artifactFields);
      let local = locators.local_path ?? '';
      const combined = locators.source_url_or_path ?? '';
      if (!local && combined && !pyStrip(item.source_url || '') && !isUrlLocator(combined)) local = combined;
      // Хеш относится к сохраняемому локатору копии; у URL без колонки
      // локальной копии сохраняется прежний хеш снапшота.
      const digest = local ? localCopyHash(kase, local) : sha256(content);
      const hashNote = digest ? (local ? `; sha256_of=${local}` : '; sha256_of=snapshot') : '; local_copy_hash=unavailable';
      Object.assign(row, {
        artifact_id: artifactId, captured_at: item.captured_at || timestamp(),
        ...locators,
        source_type: item.source_type || (source === 'manual' ? 'unknown' : 'index'),
        originality: source === 'manual' ? 'unknown' : 'index',
        directness: 'lead-only', status: 'lead-only',
        provenance_level: source === 'manual' ? 'Ручная заметка; происхождение первоисточника не проверено' : 'источник индекса установлен; оригинал не проверен',
        access_notes: `${marker}; snapshot=${path.relative(kase, snapshot)}${hashNote}`,
        sha256: digest,
        reliability_notes: 'Совпадение — кандидат. Происхождение и группу исходного документа проверить по источнику.'
          + (local && !digest ? ' Локальная копия недоступна для хеширования; её sha256 не установлен, снимок заметки сохранён отдельно.' : '')
          + (item.captured_at ? '' : ' Дата исходного получения неизвестна; captured_at — дата регистрации.'),
      });
      artifacts.push(row);
      existingKeys.set(key, row);
      artifactIds.push(artifactId);
      added += 1;
    }
    artifactIds = unique(artifactIds);
    const blocked = get(data, 'blocked');
    const complete = coverage.complete && !truthy(blocked);
    let status = artifactIds.length ? 'found' : 'not-found';
    if (!complete) status = truthy(blocked) ? 'blocked' : 'partial';
    const logKey = fingerprint({ source, query: get(data, 'query'), coverage, artifacts: artifactIds, goal, input: fingerprint(data) });
    const logMarker = 'search_key=' + logKey;
    const newLog = !logs.some((row) => (row.filters ?? '').includes(logMarker));
    if (newLog) {
      const row = Object.create(null);
      for (const field of logFields) row[field] = '';
      Object.assign(row, {
        search_id: nextId(logs, 'search_id', 'S-'), timestamp: timestamp(), research_goal: goal,
        query: encode(Object.hasOwn(data, 'query') ? data.query : { apid: get(data, 'apid') }),
        source_or_domain: LOG_DOMAINS[source] ?? data.source_or_domain,
        filters: encode({
          key: logMarker, coverage, entities: get(data, 'entities'), input: resolvePath(inputPath), sha256: sha256(inputBytes),
        }),
        result_status: status, artifact_ids: artifactIds.join(';'), blocker: truthy(blocked) ? encode(blocked) : '',
        next_step: 'Проверить оригиналы, различить кандидатов и установить независимость; покрытие ограничено указанным набором.',
      });
      logs.push(row);
    }
    // Повторный запуск после обрыва между этими записями снова использует source_key и search_key.
    save(artifactPath, artifactFields, artifacts);
    save(logPath, logFields, logs);
    return {
      added_artifacts: added, artifact_ids: artifactIds, added_search_log: newLog, result_status: status,
      claims_created: 0, persons_created: 0, relationships_created: 0,
    };
  });
}

export async function main(argv) {
  const parser = new ArgumentParser({ description: 'Записать поисковые находки в существующие реестры как непроверенные артефакты.' });
  parser.addArgument({ flag: '--case-dir', required: true });
  parser.addArgument({ flag: '--input', required: true, help: 'Результат FamilySearch browser-import, GWAR search/volost или JSON ручного поиска (source: manual)' });
  parser.addArgument({ flag: '--research-goal', required: true });
  const args = parser.parse(argv);
  try {
    outputJson(await register(args.case_dir, args.input, args.research_goal));
    return 0;
  } catch (error) {
    process.stderr.write('Ошибка: ' + (error instanceof SourceError ? error.message : 'Некорректный файл или ошибка локального ввода/вывода.') + '\n');
    return 1;
  }
}

runMain(import.meta.url, main);
