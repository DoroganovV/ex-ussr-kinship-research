// Анализ записей FamilySearch, сохранённых как GedcomX JSON (например, прочитанных через MCP).
//
// Имена полей — по формату GedcomX JSON:
// https://github.com/FamilySearch/gedcomx/blob/master/specifications/json-format-specification.md
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { fsUrl, loadJson } from './familysearch_browser.mjs';
import { tr } from './i18n.mjs';
import { get, isDict, pySplit, pyStrip, urlsplit } from './py_compat.mjs';
import { SourceError, resolvePath, timestamp } from './research_common.mjs';

export const SITE = 'https://www.familysearch.org/ark:/61903/';
const PERSISTENT = 'http://gedcomx.org/Persistent';
const ARK_PATH = /^\/ark:\/61903\/(\d+:\d+):([0-9A-Za-z][0-9A-Za-z-]*)$/;

const text = (value) => (typeof value === 'string' ? value : '');

// http://gedcomx.org/Christening → Christening; data:,Occupation → Occupation.
export const shortType = (uri) => text(uri).split('/').at(-1).split(',').at(-1);

// kind:SUFFIX для ссылки ARK FamilySearch без запроса, иначе "".
export function arkOf(value) {
  let parsed = null;
  try {
    parsed = typeof value === 'string' ? urlsplit(value) : null;
  } catch {
    return '';
  }
  if (parsed === null || parsed.scheme !== 'https' || !['www.familysearch.org', 'familysearch.org'].includes(parsed.netloc)) return '';
  const match = ARK_PATH.exec(parsed.path);
  return match ? `${match[1]}:${match[2]}` : '';
}

function objects(value, where) {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isDict)) throw new SourceError(tr('{where} must be a list of objects', { where }));
  return value;
}

const original = (value) => (isDict(value) ? text(get(value, 'original')) : '');

// Факты как в индексе: тип, исходные дата и место, значение; пустые части опускаются.
function facts(value, where) {
  return objects(value, where).map((fact) => {
    const observed = {
      type: shortType(get(fact, 'type')) || 'Fact', date: original(get(fact, 'date')),
      place: original(get(fact, 'place')), value: text(get(fact, 'value')),
    };
    return Object.fromEntries(Object.entries(observed).filter(([, item]) => item));
  });
}

function names(person, where) {
  const found = [];
  for (const name of objects(get(person, 'names'), where + '.names')) {
    for (const form of objects(get(name, 'nameForms'), where + '.names[].nameForms')) {
      const full = pyStrip(text(get(form, 'fullText')));
      const parts = objects(get(form, 'parts'), where + '.names[].parts').map((part) => text(get(part, 'value'))).join(' ');
      if (full || pyStrip(parts)) found.push(full || pySplit(parts).join(' '));
    }
  }
  return [...new Set(found)];
}

// Суффикс собственного ARK записи лица (1:1:…) или "", если он не сохранён.
function personArk(person, where) {
  const identifiers = get(person, 'identifiers') || {};
  if (!isDict(identifiers)) throw new SourceError(tr('{where} must be an object', { where: where + '.identifiers' }));
  const values = get(identifiers, PERSISTENT) || [];
  if (!Array.isArray(values)) throw new SourceError(tr('{where} must be a list of links', { where: where + '.identifiers' }));
  const suffixes = values.map((value) => fsUrl(value, '1:1', where + '.identifiers').path.split('1:1:').at(-1));
  if (new Set(suffixes).size > 1) throw new SourceError(tr('{where}: several record links for one person', { where }));
  return suffixes.length ? suffixes[0] : '';
}

function readPerson(person, where, fallbackId) {
  const pid = Object.hasOwn(person, 'id') ? person.id : fallbackId;
  if (typeof pid !== 'string' || !pid) throw new SourceError(tr('{where}: a person needs its id within the record', { where }));
  const found = names(person, where);
  const gender = isDict(get(person, 'gender')) ? person.gender : {};
  const display = isDict(get(person, 'display')) ? person.display : {};
  return [pid, {
    name: found.length ? found[0] : '', names: found, ark: personArk(person, where),
    local_id: !Object.hasOwn(person, 'id'),
    principal: get(person, 'principal') === true, indexed_label: text(get(display, 'role')),
    gender: shortType(get(gender, 'type')), facts: facts(get(person, 'facts'), where + '.facts'),
  }];
}

function readRelationship(relationship, persons, where) {
  const ends = [];
  for (const end of ['person1', 'person2']) {
    const reference = get(relationship, end);
    const resource = text(isDict(reference) ? get(reference, 'resource') : null);
    let pid;
    if (resource.startsWith('#')) {
      pid = resource.slice(1);
      // Созданные локально ключи не превращают висящие ссылки источника в утверждения.
      if (Object.hasOwn(persons, pid) && persons[pid].local_id) pid = '';
    } else {
      const ark = arkOf(resource);
      const matches = Object.keys(persons).filter((key) => ark.startsWith('1:1:') && persons[key].ark === ark.slice(4));
      pid = matches.length === 1 ? matches[0] : '';
    }
    if (!Object.hasOwn(persons, pid)) throw new SourceError(tr('{where}: {end} does not name a person of this record', { where, end }));
    ends.push(pid);
  }
  return {
    type: shortType(get(relationship, 'type')), person1: ends[0], person2: ends[1],
    facts: facts(get(relationship, 'facts'), where + '.facts'),
  };
}

// Объекты необязательного списка-расширения FamilySearch; остальное пропускается.
const dicts = (value) => (Array.isArray(value) ? value.filter(isDict) : []);

// ARK записи в links.self и ARK изображений в поле ExtData (IMAGE_ARK), где FamilySearch их тоже хранит.
function fallbackArks(document) {
  const links = isDict(get(document, 'links')) ? document.links : {};
  const own = isDict(get(links, 'self')) ? links.self : {};
  const records = [arkOf(get(own, 'href'))].filter((ark) => ark.startsWith('1:2:'));
  const images = [];
  for (const field of dicts(get(document, 'fields'))) {
    if (shortType(get(field, 'type')) !== 'ExtData') continue;
    for (const value of dicts(get(field, 'values'))) {
      let data = null;
      try {
        data = text(get(value, 'text')).startsWith('{') ? JSON.parse(value.text) : null;
      } catch {
        continue;
      }
      const ark = isDict(data) ? arkOf(get(data, 'IMAGE_ARK')) : '';
      if (ark.startsWith('3:1:')) images.push(ark);
    }
  }
  return [records, images];
}

// ARK записи (1:2:…), ARK изображений (3:1:…), название коллекции и ссылка-цитата.
function readSources(document) {
  let records = [];
  let images = [];
  const collections = [];
  const citations = [];
  for (const description of objects(get(document, 'sourceDescriptions'), 'sourceDescriptions')) {
    const ark = arkOf(get(description, 'about'));
    const [title, cited] = ['titles', 'citations'].map((key) => {
      const first = dicts(get(description, key))[0];
      return first ? text(get(first, 'value')) : '';
    });
    if (ark.startsWith('3:1:')) images.push(ark);
    else if (shortType(get(description, 'resourceType')) === 'Collection' || text(get(description, 'id')).startsWith('sd_c')) collections.push(title);
    else if (ark.startsWith('1:2:')) { // Запись: её цитата часто содержит единственную дату события.
      records.push(ark);
      citations.unshift(cited);
    } else citations.push(cited); // Лицо записи, которое FamilySearch тоже описывает и цитирует.
  }
  const [otherRecords, otherImages] = fallbackArks(document);
  records = [...new Set([...records, ...otherRecords])];
  images = [...new Set([...images, ...otherImages])];
  if (records.length > 1) throw new SourceError(tr('several record links (1:2:…) in one file; save each record separately'));
  return {
    record_ark: records.length ? records[0] : '', image_arks: images,
    collection: collections.find(Boolean) ?? '', citation: citations.find(Boolean) ?? '',
  };
}

export function readRecord(document) {
  if (!isDict(document)) throw new SourceError(tr('a GedcomX record must be a JSON object'));
  if (Object.hasOwn(document, 'entries')) {
    throw new SourceError(tr('this is a list of search results; save the record read by its link (1:1:… or 1:2:…)'));
  }
  const observed = objects(get(document, 'persons'), 'persons');
  const used = new Set(observed.filter((person) => typeof get(person, 'id') === 'string').map((person) => person.id));
  const pairs = observed.map((person, index) => {
    let fallback = `observed-${index + 1}`;
    while (used.has(fallback)) fallback += '-local';
    used.add(fallback);
    return readPerson(person, `persons[${index}]`, fallback);
  });
  const persons = Object.fromEntries(pairs);
  if (Object.keys(persons).length !== pairs.length) throw new SourceError(tr('persons: the same id is used for two people'));
  if (!pairs.length) throw new SourceError(tr('a GedcomX record needs persons'));
  const relationships = objects(get(document, 'relationships'), 'relationships')
    .map((relationship, index) => readRelationship(relationship, persons, `relationships[${index}]`));
  return { persons, relationships, ...readSources(document) };
}

// Идентификатор кандидата: ARK записи главного лица, иначе ARK записи, иначе сохранённый файл.
function identity(record, content) {
  const principals = Object.values(record.persons).filter((person) => person.principal).map((person) => person.ark);
  if (principals.length === 1 && principals[0]) return [principals[0], 'record-ark', SITE + '1:1:' + principals[0]];
  if (record.record_ark) return [record.record_ark, 'whole-record-ark', SITE + record.record_ark];
  return ['gedcomx-file:' + createHash('sha256').update(content).digest('hex').slice(0, 16), 'local-gedcomx-file', ''];
}

// Имена сравниваются по лицам; маяки видят ещё даты, места, значения и цитату.
function searchable(record) {
  const parts = [record.citation, record.collection];
  for (const item of [...Object.values(record.persons), ...record.relationships]) {
    for (const fact of item.facts) parts.push(...Object.entries(fact).filter(([key]) => key !== 'type').map(([, value]) => value));
  }
  return parts.filter(Boolean).join('\n');
}

function findMatches(rid, record, patterns, hits) {
  const matches = [];
  for (const [layer, label, regex] of patterns) {
    const found = Object.keys(record.persons).filter((pid) => record.persons[pid].names.some((name) => regex.search(name)));
    if (found.length || regex.search(searchable(record))) {
      for (const pid of found.length ? found : [null]) {
        const person = pid === null ? {} : record.persons[pid];
        const match = {
          rid, pid, name: person.name ?? '', principal: person.principal ?? null,
          ark: person.ark ?? '', layer, label, match_scope: 'gedcomx-record',
        };
        if (!hits.has(label)) hits.set(label, []);
        hits.get(label).push(match);
        matches.push(match);
      }
    }
  }
  return matches;
}

// datetime.fromisoformat (Python 3.11): дата, время и смещение в расширенной или базовой форме.
const ISO_DATETIME = /^\d{4}-?\d{2}-?\d{2}(?:[T ]\d{2}(?::?\d{2}(?::?\d{2}(?:[.,]\d{1,6})?)?)?(?:Z|[+-]\d{2}(?::?\d{2}(?::?\d{2}(?:\.\d{1,6})?)?)?)?)?$/;

function validIso(value) {
  if (!ISO_DATETIME.test(value)) return false;
  const digits = value.replace(/-/g, '');
  const month = Number(digits.slice(4, 6));
  const day = Number(digits.slice(6, 8));
  if (month < 1 || month > 12 || day < 1) return false;
  const year = Number(digits.slice(0, 4));
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > days) return false;
  const time = /[T ](\d{2}):?(\d{2})?:?(\d{2})?/.exec(value);
  if (time && (Number(time[1]) > 23 || Number(time[2] ?? 0) > 59 || Number(time[3] ?? 0) > 59)) return false;
  return true;
}

function captured(value) {
  if (value === null || value === undefined) return '';
  if (!validIso(value.replace('Z', '+00:00').replace('+00:00', 'Z'))) {
    throw new SourceError(tr('--captured-at: an ISO 8601 date and time is expected, e.g. 2026-12-05T10:00:00Z'));
  }
  return value;
}

export function gedcomxImport(files, patterns, capturedAt = null) {
  const capturedValue = captured(capturedAt);
  const candidates = [];
  const registry = [];
  const hits = new Map();
  const inputs = [];
  const problems = [];
  const seen = new Map();
  for (const file of files) {
    let content;
    let document;
    try {
      [content, document] = loadJson(file);
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      problems.push(error.message); // Уже называет файл.
      continue;
    }
    let record;
    try {
      record = readRecord(document);
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      problems.push(`${file}: ${error.message}`);
      continue;
    }
    const digest = createHash('sha256').update(content).digest('hex');
    inputs.push({ path: resolvePath(file), sha256: digest });
    // Сохраняются поля источника, не нужные для поиска, включая уточнения и авторство.
    record.raw = { gedcomx: document };
    const [rid, kind, url] = identity(record, content);
    if (seen.has(rid)) {
      if (!isDeepStrictEqual(seen.get(rid), record)) {
        problems.push(`${file}: ` + tr('another saved version of record {rid} differs; keep the versions in separate runs', { rid }));
      }
      continue;
    }
    seen.set(rid, record);
    const principal = Object.values(record.persons).find((person) => person.principal) ?? {};
    registry.push({ rid, name: principal.name ?? '', ark: principal.ark ?? '', record_ark: record.record_ark, url });
    const matches = findMatches(rid, record, patterns, hits);
    if (patterns.length && !matches.length) continue;
    const scope = record.collection ? { collection: record.collection } : {};
    const locations = record.image_arks.map((image) => ({ page_url: url, image_url: SITE + image, scope }));
    const snapshot = { ...record, identifier_kind: kind, captured_at: capturedValue, input_sha256: digest };
    candidates.push({
      rid, record: snapshot, matches,
      locations: locations.length ? locations : [{ page_url: url, image_url: '', scope }],
    });
  }
  if (problems.length) {
    throw new SourceError(tr('problems in the GedcomX files: {count}', { count: problems.length }) + problems.map((problem) => '\n- ' + problem).join(''));
  }
  const coverage = {
    complete: false, scope: 'saved-gedcomx-records', observed_rows: seen.size,
    matched_rows: candidates.length, pages: [], index_completeness: 'not-established',
    unresolved_pages: [], not_indexed_pages: [], blocked_pages: [],
  };
  return {
    source: 'familysearch', transport: 'gedcomx', analyzed_at: timestamp(), registry,
    hits: Object.fromEntries(hits), candidates, inputs, coverage,
    query: patterns.map(([layer, label, regex]) => ({ layer, label, pattern: regex.pattern })),
  };
}
