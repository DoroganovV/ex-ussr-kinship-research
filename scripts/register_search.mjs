#!/usr/bin/env node
// Регистрирует находки (FamilySearch, GWAR или любой сайт через ручной JSON) в существующем деле,
// не утверждая личностей.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { ArgumentParser, runMain } from './cli.mjs';
import { DOCUMENT_ENTITY, hitKey, isDocumentIndex } from './gwar.mjs';
import { sha256File } from './hash_artifact.mjs';
import {
  decodeUtf8, dumps, get, isDict, pyStr, pyStrip, quote, sortedStrings, truthy, urlsplit,
} from './py_compat.mjs';
import {
  MAX_RESPONSE_BYTES, SourceError, atomicBytes, boundedFileBytes, checkedDirectory, expandUser, fingerprint, nextId,
  outputJson, outsideSkill, readRegister, registerLock, resolvePath, saveRegister, timestamp,
} from './research_common.mjs';

export { nextId, readRegister, saveRegister };

const encode = (value) => dumps(value, { sortKeys: true });
const unique = (values) => [...new Set(values)];
const sha256 = (content) => createHash('sha256').update(content).digest('hex');

// Необязательное текстовое поле: строка или пусто (null).
const isText = (value) => value === null || value === undefined || typeof value === 'string';
const isRecordId = (value) => (typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value))) && pyStrip(pyStr(value)) !== '';
const QUOTE_ARK = (text) => quote(text).replaceAll('%3A', ':');

// Публичная ссылка кандидата FamilySearch: увиденная страница, ARK записи главного лица или вся запись.
function fsLink(record, people) {
  const principals = Object.values(people).filter((person) => truthy(get(person, 'principal')));
  const ark = principals.length === 1 ? (get(principals[0], 'ark') || '') : '';
  if (truthy(get(record, 'browser_url'))) return record.browser_url;
  if (ark.startsWith('https://www.familysearch.org/')) return ark;
  if (ark && !urlsplit(ark).scheme) return 'https://www.familysearch.org/ark:/61903/1:1:' + quote(ark);
  if ((get(record, 'record_ark') || '').startsWith('1:2:')) return 'https://www.familysearch.org/ark:/61903/' + QUOTE_ARK(record.record_ark);
  return ''; // Публичного адреса нет: остаётся локальный снимок источника.
}

export function fsItems(data) {
  const candidates = get(data, 'candidates');
  if (!Array.isArray(candidates)) throw new SourceError('Передайте результат локального анализа фрагментов FamilySearch.');
  return candidates.map((candidate, index) => {
    const number = index + 1;
    if (!isDict(candidate)) throw new SourceError(`FamilySearch: кандидат ${number} должен быть объектом.`);
    const record = get(candidate, 'record');
    const rid = get(candidate, 'rid');
    if (!isRecordId(rid) || !isDict(record) || !isDict(get(record, 'persons')) || !truthy(record.persons)) {
      throw new SourceError(`Некорректный кандидат FamilySearch ${number}: нужны rid и непустой record.persons.`);
    }
    const people = record.persons;
    if (!Object.values(people).every(isDict)) {
      throw new SourceError(`FamilySearch: у кандидата ${number} каждое лицо в record.persons должно быть объектом.`);
    }
    for (const person of Object.values(people)) {
      const listed = get(person, 'names');
      if (!isText(get(person, 'name')) || !isText(get(person, 'ark'))
        || !(listed === null || (Array.isArray(listed) && listed.every((name) => typeof name === 'string')))) {
        throw new SourceError(`FamilySearch: у кандидата ${number} поля name, names и ark лица должны быть строками.`);
      }
    }
    if (!['browser_url', 'captured_at', 'identifier_kind', 'record_ark'].every((field) => isText(get(record, field)))) {
      throw new SourceError(`FamilySearch: у кандидата ${number} поля browser_url, captured_at, identifier_kind `
        + 'и record_ark должны быть строками.');
    }
    if (!Array.isArray(get(candidate, 'locations', []))) throw new SourceError(`FamilySearch: у кандидата ${number} поле locations должно быть списком.`);
    const locations = get(candidate, 'locations', []);
    const local = (get(record, 'identifier_kind') || '').startsWith('local-');
    const reference = { RID: local ? '' : rid, local_observation_id: local ? rid : '', locations };
    // Общий ARK всей записи; отдельно от собственных 1:1 ARK лиц.
    if (truthy(get(record, 'record_ark'))) reference.record_ark = record.record_ark;
    const url = fsLink(record, people);
    const names = unique(Object.values(people).flatMap((person) => {
      const listed = get(person, 'names');
      return truthy(listed) ? listed : [get(person, 'name', '')];
    }).filter(Boolean));
    return {
      id: pyStr(rid), snapshot: record, locations, captured_at: get(record, 'captured_at') || '',
      source_title: 'FamilySearch — индекс записи ' + pyStr(rid), source_url_or_path: url,
      repository_or_archive: 'FamilySearch; архив оригинала уточнить',
      archival_reference: encode(reference),
      names_as_written: names.join('; '),
      summary: 'Кандидат из текстового фрагмента индекса; личность и родство требуют проверки.',
    };
  });
}

// Маршруты карточек донесений и госпиталей — из PR #50 (2026-10-27), военнопленных — из PR #64 (2026-10-28).
const GWAR_CARD_PAGES = ['chelovek_donesenie', 'chelovek_gospital', 'chelovek_plen'];

const isGwarDocument = (data, hit) => get(data, 'builder') === 'Documents' || get(hit, '_type') === DOCUMENT_ENTITY || isDocumentIndex(get(hit, '_index'));

function gwarDocumentItem(hit, identity, capturedAt) {
  const source = hit._source;
  const text = (field) => pyStrip(truthy(get(source, field)) ? pyStr(source[field]) : '');
  const title = text('document_name');
  let url = 'https://gwar.mil.ru/documents/';
  if (/^[0-9]+$/.test(pyStr(hit._id))) url = `https://gwar.mil.ru/documents/view/?id=${hit._id}`;
  const archive = text('archive');
  const ref = { card: identity };
  for (const key of ['fund_num', 'inventory_num', 'deal_num', 'document_type', 'document_number', 'document_author']) {
    if (truthy(get(source, key))) ref[key] = source[key];
  }
  const dateFrom = text('document_date_from');
  const dateTo = text('document_date_to');
  let recordDate = text('document_date');
  if (!recordDate) recordDate = dateFrom && dateTo && dateFrom !== dateTo ? `${dateFrom}..${dateTo}` : (dateFrom || dateTo);
  return {
    id: identity, snapshot: hit, captured_at: capturedAt,
    source_title: 'GWAR — ' + (title || pyStr(hit._id)),
    source_url_or_path: url,
    repository_or_archive: archive ? `GWAR; ${archive}` : 'GWAR; архив оригинала уточнить',
    archival_reference: encode(ref),
    record_date: recordDate, place_as_written: '', names_as_written: '',
    summary: 'Запись каталога документов Первой мировой; состав и связь с лицом требуют проверки по документу.',
  };
}

export function gwarItems(data) {
  if (!Array.isArray(get(data, 'hits'))) throw new SourceError('Для GWAR передайте результат search, volost или documents.');
  if (!isText(get(data, 'captured_at'))) throw new SourceError('captured_at должен быть строкой.');
  return data.hits.map((hit, index) => {
    const number = index + 1;
    if (!isDict(hit) || !isRecordId(get(hit, '_id')) || !isDict(get(hit, '_source'))) {
      throw new SourceError(`Некорректная карточка GWAR ${number}: нужны объект с _id и _source.`);
    }
    const source = hit._source;
    const text = (field) => (truthy(get(source, field)) ? pyStr(source[field]) : '');
    const identity = hitKey(hit);
    if (isGwarDocument(data, hit)) return gwarDocumentItem(hit, identity, get(data, 'captured_at') || '');
    const name = pyStrip(['last_name', 'first_name', 'middle_name'].map(text).join(' '));
    let url = 'https://gwar.mil.ru/heroes/';
    if (GWAR_CARD_PAGES.includes(get(hit, '_type')) && /^[0-9]+$/.test(pyStr(hit._id))) url += `${hit._type}${hit._id}/`;
    return {
      id: identity, snapshot: hit, captured_at: get(data, 'captured_at') || '',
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
  const fallback = String(snapshot); // Публичной ссылки нет — остаётся путь к снапшоту (от корня дела, если он внутри).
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

// Сравнение содержимого для ключей и восстановления прерванной регистрации.
function snapshotContent(source, rawSnapshot) {
  let snapshot = withoutCapture(rawSnapshot);
  const raw = isDict(snapshot) ? get(snapshot, 'raw') : null;
  if (source === 'familysearch' && isDict(raw) && Object.hasOwn(raw, 'gedcomx')) {
    // Одно форматирование меняет байты ввода, а не наблюдённую запись JSON.
    snapshot = Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== 'input_sha256'));
  }
  return snapshot;
}

function snapshotKey(source, identity, rawSnapshot) {
  let snapshot = snapshotContent(source, rawSnapshot);
  if (source === 'gwar' && isDict(snapshot)) {
    // Ранжирование поиска разное у запросов той же карточки по имени и по местности.
    snapshot = Object.fromEntries(Object.entries(snapshot).filter(([key]) => !['_score', 'sort', '_explanation'].includes(key)));
  }
  return fingerprint({ source, id: identity, snapshot });
}

const parseJson = (text) => {
  try {
    return [true, JSON.parse(text)];
  } catch {
    return [false, null];
  }
};

// Узнаёт ссылки, созданные регистратором, которые можно дополнить, не трогая ручных.
function generatedFsReference(previous, item) {
  const [okOld, reference] = parseJson(previous.archival_reference ?? '');
  const [okNew, incoming] = parseJson(item.archival_reference);
  if (!okOld || !okNew) return null;
  const keys = new Set(['RID', 'local_observation_id', 'locations', 'record_ark']);
  if (!isDict(reference) || Object.keys(reference).some((key) => !keys.has(key))) return null;
  if (['RID', 'local_observation_id', 'record_ark'].some((key) => !isDeepStrictEqual(get(reference, key, ''), get(incoming, key, '')))) return null;
  const oldLocations = get(reference, 'locations');
  const newLocations = item.locations;
  if (!Array.isArray(oldLocations) || !Array.isArray(newLocations)) return null;
  if ([...oldLocations, ...newLocations].some((loc) => !isDict(loc) || (get(loc, 'image_url') !== null && typeof loc.image_url !== 'string'))) return null;
  if (oldLocations.some((loc) => Object.keys(loc).some((key) => !['page_url', 'image_url', 'scope'].includes(key)))) return null;
  return reference;
}

function previousFsCapture(artifacts, item) {
  const record = item.snapshot;
  if (get(record, 'identifier_kind') !== 'record-ark') return null;
  const raw = get(record, 'raw');
  if (!isDict(raw) || !isDict(get(raw, 'browser_row'))) return null;
  const rowWithoutImage = Object.fromEntries(Object.entries(raw.browser_row).filter(([key]) => key !== 'image_url'));
  const rid = encode(item.id);
  let match = null;
  for (const previous of artifacts) {
    if (!(previous.archival_reference ?? '').includes(rid)) continue;
    const reference = generatedFsReference(previous, item);
    if (reference === null) continue;
    const images = new Set(reference.locations.filter((loc) => truthy(get(loc, 'image_url'))).map((loc) => loc.image_url));
    const all = new Set([...images, ...item.locations.filter((loc) => truthy(get(loc, 'image_url'))).map((loc) => loc.image_url)]);
    if (all.size > 1) continue;
    // Прежние реестры хешировали строку как получена, с пустым или отсутствующим локатором.
    const priorRows = [rowWithoutImage, ...[null, '', ...images].map((image) => ({ ...rowWithoutImage, image_url: image }))];
    for (const priorRow of priorRows) {
      const priorRecord = { ...record, raw: { ...raw, browser_row: priorRow } };
      const marker = 'source_key=' + snapshotKey('familysearch', item.id, priorRecord);
      if ((previous.access_notes ?? '').includes(marker)) {
        if (match !== null) return null; // Неуточнённый снимок не выбирает между разными артефактами.
        match = previous;
        break;
      }
    }
  }
  return match;
}

// Прежние артефакты того же документа GWAR после переиндексации каталога.
// Идентификатор хранит датированный индекс (gwar_document_YYYY_MM_DD), поэтому ключи
// остаются действительными. Новый индекс сам по себе не делает документ новым: прежний
// артефакт подходит, если совпадают тип и id, а его снимок, не изменённый после
// регистрации, содержит в точности те же поля документа. Изменённое содержимое — новое
// наблюдение и не объединяется.
function previousGwarDocument(kase, artifacts, item) {
  const hit = item.snapshot;
  if (!isDocumentIndex(get(hit, '_index'))) return [];
  const suffix = '|' + ['_type', '_id'].map((field) => pyStr(get(hit, field, ''))).join('|');
  const needle = encode(suffix).slice(1, -1);
  const matches = [];
  for (const previous of artifacts) {
    const referenceText = previous.archival_reference ?? '';
    if (!referenceText.includes(needle)) continue; // Дешёвый фильтр до разбора каждой строки.
    const [ok, reference] = parseJson(referenceText);
    if (!ok) continue; // Ссылка записана вручную.
    const card = isDict(reference) ? get(reference, 'card') : null;
    if (typeof card !== 'string' || card === item.id || !card.endsWith(suffix)
      || !isDocumentIndex(card.slice(0, -suffix.length)) || card.slice(0, -suffix.length).includes('|')) continue;
    const notes = previous.access_notes ?? '';
    const located = /(?:^|; )snapshot=([^;]+)/.exec(notes);
    const relative = located ? located[1] : null;
    if (relative === null || !/^sources\/gwar\/[a-f0-9]{64}\.json$/.test(relative.replaceAll('\\', '/'))
      || !notes.split('; ').includes('sha256_of=snapshot')) continue;
    let snapshot;
    try {
      const parts = relative.replaceAll('\\', '/').split('/');
      const directory = checkedDirectory(path.join(kase, ...parts.slice(0, -1)), { caseRoots: [kase] });
      const raw = boundedFileBytes(path.join(directory, parts.at(-1)), MAX_RESPONSE_BYTES, { label: 'snapshot' });
      if (raw === null || sha256(raw) !== previous.sha256) continue;
      snapshot = JSON.parse(decodeUtf8(raw, { sig: true }));
    } catch {
      continue;
    }
    if (!isDict(snapshot) || get(snapshot, 'source') !== 'gwar' || get(snapshot, 'source_record_id') !== card) continue;
    const saved = get(snapshot, 'record');
    if (isDict(saved) && hitKey(saved) === card && isDeepStrictEqual(get(saved, '_source'), hit._source)) matches.push(previous);
  }
  return matches;
}

function mergeFsLocations(previous, item) {
  const reference = generatedFsReference(previous, item);
  if (reference === null) return;
  const oldLocations = reference.locations;
  const merged = [...oldLocations];
  for (const location of item.locations) if (!merged.some((known) => isDeepStrictEqual(known, location))) merged.push(location);
  if (merged.length !== oldLocations.length) {
    reference.locations = merged;
    previous.archival_reference = encode(reference);
  }
}

// Называет прежние артефакты той же записи FamilySearch, не оценивая независимость.
// Точки подмены для тестов, как patch.object в Python.
export const hooks = { previousGwarDocument };

export function sameRecordNote(source, artifacts, item) {
  const record = item.snapshot;
  if (source !== 'familysearch' || !Object.hasOwn(record, 'record_ark')) return '';
  const recordArk = get(record, 'record_ark') || '';
  const arks = new Set(Object.values(record.persons).map((person) => get(person, 'ark')).filter(truthy));
  const same = [];
  for (const row of artifacts) {
    const locator = row.source_url || row.source_url_or_path || '';
    const first = locator.includes(' ; ') ? locator.slice(0, locator.indexOf(' ; ')) : locator;
    let parsed;
    try {
      parsed = urlsplit(first);
    } catch {
      continue;
    }
    if (parsed.scheme !== 'https' || !['www.familysearch.org', 'familysearch.org'].includes(parsed.netloc)) continue;
    const [ok, reference] = parseJson(row.archival_reference ?? '');
    if (!ok || !isDict(reference)) continue; // Ссылка записана вручную.
    const priorRecord = get(reference, 'record_ark') || '';
    if (recordArk && priorRecord && recordArk !== priorRecord) continue; // Противоречащая запись не спасается совпадением лица.
    const rid = get(reference, 'RID');
    if ((recordArk && get(reference, 'record_ark') === recordArk) || (typeof rid === 'string' && arks.has(rid))) same.push(row.artifact_id);
  }
  if (!same.length) return '';
  return ` Shared FamilySearch record/person locator with ${same.join(', ')};`
    + ' assess source dependence from the document.';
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
  return registerLock(kase, async () => {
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
      let previous = existingKeys.get(key) ?? artifacts.find((row) => (row.access_notes ?? '').includes(marker)) ?? null;
      if (previous === null && source === 'familysearch') previous = previousFsCapture(artifacts, item);
      let reindexedCandidates = [];
      if (previous === null && source === 'gwar') {
        reindexedCandidates = hooks.previousGwarDocument(kase, artifacts, item);
        if (reindexedCandidates.length === 1) {
          [previous] = reindexedCandidates;
          // Записать текущий индекс, чтобы следующие запуски совпадали по ключу.
          previous.access_notes += `; ${marker}; reindexed_as=${item.id}`;
          existingKeys.set(key, previous);
        }
      }
      if (previous) {
        if (source === 'familysearch') mergeFsLocations(previous, item);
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
          || !isDeepStrictEqual(snapshotContent(source, get(existing, 'record')), snapshotContent(source, item.snapshot))) {
          throw new SourceError('Сохранённый артефакт не соответствует исходной записи.');
        }
      } else atomicBytes(snapshot, content);
      const artifactId = nextId(artifacts, 'artifact_id', 'A-');
      const row = Object.create(null);
      for (const field of artifactFields) row[field] = Object.hasOwn(item, field) ? item[field] : '';
      // Путь от корня дела с прямыми слешами: дело переносимо между ОС.
      const relativeSnapshot = path.relative(kase, snapshot);
      const snapshotLocator = !relativeSnapshot.startsWith('..') && !path.isAbsolute(relativeSnapshot)
        ? relativeSnapshot.split(path.sep).join('/') : snapshot;
      const locators = locatorValues(item, snapshotLocator, artifactFields);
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
        access_notes: `${marker}; snapshot=${snapshotLocator}${hashNote}`,
        sha256: digest,
        reliability_notes: 'Совпадение — кандидат. Происхождение и группу исходного документа проверить по источнику.'
          + (local && !digest ? ' Локальная копия недоступна для хеширования; её sha256 не установлен, снимок заметки сохранён отдельно.' : '')
          + (item.captured_at ? '' : ' Дата исходного получения неизвестна; captured_at — дата регистрации.')
          + sameRecordNote(source, artifacts, item)
          + (reindexedCandidates.length > 1 ? ` Same GWAR document under an earlier index as ${reindexedCandidates.map((row) => row.artifact_id).join(', ')};`
            + ' not merged automatically, choose the artifact to keep.' : ''),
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
  parser.addArgument({ flag: '--input', required: true, help: 'Результат FamilySearch browser-import, GWAR search/volost/documents или JSON ручного поиска (source: manual)' });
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
