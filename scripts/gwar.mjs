#!/usr/bin/env node
// Поиск записей Первой мировой и групп местностей без выводов о родстве.
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { ArgumentParser, runMain } from './cli.mjs';
import { compareStrings, get, isDict, pyRound2, pyStr, pyStrip, ratio, truthy } from './py_compat.mjs';
import {
  SourceClient, SourceError, fingerprint, outputJson, outsideSkill, readJson, resolvePath, samePath, saveJson, stateLock, timestamp,
} from './research_common.mjs';
import { XmlError, iterElements, parseXml } from './xml_lite.mjs';

export const BASE = 'https://gwar.mil.ru';
export const KINDS = { reports: 'chelovek_donesenie', hospitals: 'chelovek_gospital', awards: 'chelovek_nagrazhdenie', pows: 'chelovek_plen' };
export const DOCUMENT_INDEX = 'gwar_document';
export const DOCUMENT_ENTITY = 'document';

export function sourceClient(referer = '/heroes/') {
  // Дополнительные сертификаты действуют только на этот клиент, а не на системное хранилище.
  const folder = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ca');
  const ca = [...tls.rootCertificates];
  for (const name of ['russian_trusted_root_ca.pem', 'russian_trusted_sub_ca.pem']) {
    const file = path.join(folder, name);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new SourceError('Отсутствует сертификат GWAR из scripts/ca; проверка TLS не отключается.');
    }
    ca.push(fs.readFileSync(file, 'utf8'));
  }
  return new SourceClient(BASE, { ca, referer: BASE + referer });
}

const queryBody = (fields, offset, size, entities, builder) => ({
  indices: [builder === 'Documents' ? DOCUMENT_INDEX : 'gwar'], entities, queryFields: fields, filterFields: {}, facetField: null, from: offset, size, builderType: builder,
});

async function fetchPage(client, fields, offset, size, entities, builder = 'Heroes') {
  let data = await client.request('/gt_data/?builder=' + builder, queryBody(fields, offset, size, entities, builder));
  if (isDict(data) && Object.hasOwn(data, 'response')) data = data.response;
  const box = get(data, 'hits');
  if (!isDict(box) || !Array.isArray(get(box, 'hits'))) throw new SourceError('GWAR: неожиданный формат выдачи.');
  let total = get(box, 'total');
  if (isDict(total)) {
    if (get(total, 'relation', 'eq') !== 'eq') throw new SourceError('GWAR не сообщил точное число результатов; полнота неизвестна.');
    total = get(total, 'value');
  }
  if (!Number.isInteger(total) || total < 0) throw new SourceError('GWAR: отсутствует точный счётчик записей.');
  for (const hit of box.hits) {
    if (!isDict(hit) || !truthy(get(hit, '_id')) || !isDict(get(hit, '_source'))) throw new SourceError('GWAR: карточка без ID или исходных полей.');
  }
  return [box.hits, total];
}

export const hitKey = (hit) => ['_index', '_type', '_id'].map((field) => pyStr(get(hit, field, ''))).join('|');

export const isDocumentIndex = (index) => typeof index === 'string' && (index === DOCUMENT_INDEX || index.startsWith(DOCUMENT_INDEX + '_'));

export async function collect(client, rawFields, entities, limit, checkpoint = null, { builder = 'Heroes', legacyFields = null } = {}) {
  let fields = rawFields;
  const queryIdentity = (query) => {
    const value = { source: 'gwar', query, entities };
    if (builder !== 'Heroes') value.builder = builder;
    return value;
  };
  let identity = queryIdentity(fields);
  let state = {
    ...identity, fingerprint: fingerprint(identity), total: null, hits: [], next_offset: 0,
    started_at: timestamp(), captured_at: timestamp(), coverage: { complete: false },
  };
  if (checkpoint && fs.existsSync(checkpoint)) {
    state = readJson(checkpoint);
    if (get(state, 'fingerprint') !== fingerprint(identity) && truthy(legacyFields) && !isDeepStrictEqual(legacyFields, fields)
      && get(state, 'fingerprint') === fingerprint(queryIdentity(legacyFields))) {
      // Точка, начатая до обрезки пробелов в значениях, продолжает свой запрос,
      // чтобы один файл не смешивал страницы двух разных запросов.
      fields = legacyFields;
      identity = queryIdentity(legacyFields);
    }
    if (get(state, 'fingerprint') !== fingerprint(identity)) throw new SourceError('Сохранённая выдача GWAR относится к другому запросу.');
    if (!Array.isArray(get(state, 'hits')) || !Number.isInteger(get(state, 'next_offset'))) throw new SourceError('Некорректное состояние выдачи GWAR.');
    if (limit < state.hits.length) throw new SourceError('Лимит меньше уже сохранённой выдачи; выберите другой файл или прежний лимит.');
  }
  const hits = new Map(state.hits.map((hit) => [hitKey(hit), hit]));
  if (hits.size !== state.hits.length) throw new SourceError('В контрольной точке GWAR есть повторные ID.');
  let blocked = null;
  let incompleteReason = '';
  const pending = () => state.total === null || state.next_offset < state.total;
  try {
    const sessionPath = builder === 'Documents' ? '/documents/' : '/heroes/';
    if (pending()) await client.request(sessionPath, null, false);
    while (hits.size < limit && pending()) {
      const requestedSize = Math.min(1000, limit - hits.size);
      const [page, total] = await fetchPage(client, fields, state.next_offset, requestedSize, entities, builder);
      if (page.length > requestedSize) throw new SourceError('GWAR вернул больше запрошенного объёма; проверьте формат API.');
      if (state.total !== null && state.total !== total) throw new SourceError('Число результатов GWAR изменилось; проверьте выдачу новым запросом.');
      state.total = total;
      state.captured_at = timestamp();
      const previousCount = hits.size;
      for (const hit of page) {
        const key = hitKey(hit);
        if (hits.has(key) && !isDeepStrictEqual(hits.get(key), hit)) throw new SourceError('Содержимое карточки GWAR изменилось во время получения выдачи.');
        hits.set(key, hit);
      }
      state.next_offset += page.length;
      state.hits = [...hits.values()];
      if (!page.length || hits.size === previousCount) {
        if (hits.size < total) incompleteReason = 'empty-or-repeated-page-before-total';
        break;
      }
      if (checkpoint) saveJson(checkpoint, state);
    }
  } catch (error) {
    if (!(error instanceof SourceError)) throw error;
    blocked = { status: error.status, message: error.message };
  } finally {
    const complete = state.total !== null && hits.size === state.total && !blocked && !incompleteReason;
    const fallback = !complete && !blocked ? (hits.size >= limit ? 'limit-reached' : 'source-window-incomplete') : '';
    Object.assign(state, {
      hits: [...hits.values()], updated_at: timestamp(), blocked,
      coverage: {
        complete, retrieved_records: hits.size, reported_total: state.total, limit, reason: incompleteReason || fallback,
        scope: 'returned-source-records-not-population-census',
      },
    });
    if (checkpoint) saveJson(checkpoint, state);
  }
  return state;
}

export function parseScan(value) {
  const xml = truthy(value) ? pyStr(value) : '';
  const image = /[A-Za-z0-9_\-/]+\.(?:jpe?g|png|tiff?)/i.exec(xml);
  const file = image ? image[0] : null;
  const zones = [];
  try {
    for (const element of iterElements(parseXml(xml))) {
      if (element.tag.split(':').at(-1) === 's') zones.push({ ...element.attrs });
    }
  } catch (error) {
    if (!(error instanceof XmlError)) throw error;
    // Часть данных источника — фрагменты XML, а не цельный документ.
    for (const match of xml.matchAll(/<s\s+([^>]+?)\/?>/g)) {
      zones.push(Object.fromEntries([...match[1].matchAll(/([\p{L}\p{N}_:]+)\s*=\s*"([^"]*)"/gu)].map((pair) => [pair[1], pair[2]])));
    }
  }
  return { image_path: file, image_url: file ? BASE + '/cdn/imagesfww/' + file.replace(/^\/+/, '') : null, zones, raw: xml };
}

async function pages(client, pageIds) {
  await client.request('/heroes/', null, false);
  const result = [];
  for (const pageId of new Set(pageIds)) {
    const [hits, total] = await fetchPage(client, { linkedPages: [pageId] }, 0, 100, ['stranitsa'], 'HeroesStranitsa');
    result.push({
      pages_id: pageId, total, complete: hits.length === total,
      records: hits.map((hit) => ({ id: hit._id, source: hit._source, ...parseScan(get(hit._source, 'obraz_s_oblastyami', '')) })),
    });
  }
  return {
    source: 'gwar-pages', captured_at: timestamp(), pages: result,
    coverage: { complete: result.every((item) => item.complete), scope: 'selected-pages' },
  };
}

// В JS \b не видит кириллицу, поэтому граница слова записана явно.
const WORD_START = '(?<![\\p{L}\\p{N}_])';
const PLACE_UNITS = [
  ['gubernia', new RegExp(`${WORD_START}(?:губ(?:ерния)?|обл(?:асть)?)\\.?$`, 'u')],
  ['uezd', new RegExp(`${WORD_START}(?:уезд|у)\\.?$`, 'u')],
  ['volost', new RegExp(`${WORD_START}вол(?:ость)?\\.?$`, 'u')],
];
const SETTLEMENT_TYPE = /^(?:селение|село|деревня|дер|хутор|местечко|колония|слобода|н\.\s?п|с|д|х|м|к|сл)\.?\s+/u;

const textOf = (source, field) => (truthy(get(source, field)) ? pyStr(source[field]) : '');

// Разделяет место карточки на единицы и населённый пункт, сохраняя написание.
export function placeParts(source) {
  const parts = Object.fromEntries(PLACE_UNITS.map(([unit]) => [unit, pyStrip(textOf(source, 'birth_place_' + unit))]));
  const rest = [];
  for (const raw of textOf(source, 'birth_place').split(',')) {
    const token = pyStrip(raw);
    if (!token) continue;
    const unit = PLACE_UNITS.find(([, pattern]) => pattern.test(token.toLowerCase()))?.[0];
    if (unit && !parts[unit]) parts[unit] = token;
    else if (!unit) rest.push(token);
  }
  parts.settlement = rest.join(', ');
  return parts;
}

export function placeKey(name) {
  const key = pyStrip(name.toLowerCase().replaceAll('ё', 'е')).replace(SETTLEMENT_TYPE, '');
  return key.replace(/[^a-zа-яіїєґăâîșțş]/g, '');
}

export function nameKey(name) {
  return [...name.normalize('NFC').toLowerCase().replaceAll('ё', 'е')].filter((char) => /\p{L}/u.test(char)).join('');
}

export function similarity(rawLeft, rawRight, key = placeKey, vowels = 'аеиоуыэюяіїєйăâîьъ') {
  const left = key(rawLeft);
  const right = key(rawRight);
  if (!left || !right) return 0;
  const skeleton = [left, right].map((value) => [...value].filter((char) => !vowels.includes(char)).join(''));
  const scores = [ratio(left, right)];
  if (skeleton.every(Boolean)) scores.push(ratio(skeleton[0], skeleton[1]));
  return pyRound2(Math.max(...scores));
}

// Объединяет карточки сохранённых выдач search/volost по полному ключу; расходящиеся снимки отклоняются.
export function savedCards(states) {
  const cards = new Map();
  const inputs = [];
  for (const [name, state] of states) {
    if (!isDict(state) || get(state, 'source', 'gwar') !== 'gwar' || get(state, 'builder', 'Heroes') !== 'Heroes'
      || !Array.isArray(get(state, 'hits'))) {
      throw new SourceError(`${name}: это не выдача gwar.mjs search/volost.`);
    }
    const coverage = get(state, 'coverage');
    if (!isDict(coverage)) throw new SourceError(`${name}: отсутствуют сведения о полноте выдачи GWAR.`);
    inputs.push({ file: name, query: get(state, 'query'), complete: get(coverage, 'complete') === true });
    for (const hit of state.hits) {
      if (!isDict(hit) || !truthy(get(hit, '_id')) || !isDict(get(hit, '_source'))) {
        throw new SourceError(`${name}: карточка GWAR без ID или исходных полей.`);
      }
      if (get(hit, '_type') === DOCUMENT_ENTITY || isDocumentIndex(get(hit, '_index'))) {
        throw new SourceError(`${name}: это не выдача gwar.mjs search/volost.`);
      }
      const key = hitKey(hit);
      if (cards.has(key) && !isDeepStrictEqual(cards.get(key)._source, hit._source)) {
        throw new SourceError(`${name}: версии одной карточки GWAR различаются; сравните исходные файлы.`);
      }
      if (!cards.has(key)) cards.set(key, hit);
    }
  }
  if (!inputs.length) throw new SourceError('Укажите хотя бы одну сохранённую выдачу GWAR.');
  return { cards, inputs };
}

// Группирует написания сохранённых карточек по губернии, уезду и волости; без сети.
export function places(states, rawTarget = null) {
  const target = rawTarget ?? null;
  const { cards, inputs } = savedCards(states);
  const groups = new Map();
  for (const hit of cards.values()) {
    const parts = placeParts(hit._source);
    const key = JSON.stringify([parts.gubernia, parts.uezd, parts.volost]);
    if (!groups.has(key)) groups.set(key, { gubernia: parts.gubernia, uezd: parts.uezd, volost: parts.volost, settlements: new Map() });
    const { settlements } = groups.get(key);
    if (!settlements.has(parts.settlement)) {
      settlements.set(parts.settlement, { as_written: parts.settlement, cards: 0, card_ids: [], card_keys: [] });
    }
    const entry = settlements.get(parts.settlement);
    entry.cards += 1;
    entry.card_ids.push(hit._id);
    entry.card_keys.push(hitKey(hit));
  }
  const score = (item) => item.similarity ?? 0;
  const result = [];
  for (const { gubernia, uezd, volost, settlements } of groups.values()) {
    const items = [...settlements.values()];
    if (target) for (const item of items) item.similarity = similarity(target, item.as_written);
    items.sort((a, b) => score(b) - score(a) || b.cards - a.cards || compareStrings(a.as_written, b.as_written));
    result.push({ gubernia, uezd, volost, settlements: items });
  }
  const best = (group) => Math.max(0, ...group.settlements.map(score));
  result.sort((a, b) => best(b) - best(a) || compareStrings(a.gubernia, b.gubernia)
    || compareStrings(a.uezd, b.uezd) || compareStrings(a.volost, b.volost));
  return {
    source: 'gwar-places', captured_at: timestamp(), target, inputs, cards: cards.size, groups: result,
    coverage: { complete: inputs.every((item) => item.complete), scope: 'spellings-in-saved-cards-not-settlement-list' },
  };
}

const SURNAME_CONTEXT = ['first_name', 'middle_name', 'birth_place', 'birth_place_volost', 'birth_place_uezd', 'birth_place_gubernia'];

// Группирует написания фамилий сохранённых карточек и ранжирует их по сходству с целью; без сети.
export function surnames(states, rawTarget = null) {
  const target = rawTarget ?? null;
  const { cards, inputs } = savedCards(states);
  const spellings = new Map();
  for (const [key, hit] of cards) {
    const source = hit._source;
    const written = textOf(source, 'last_name');
    const card = { card_id: hit._id, card_key: key };
    for (const field of SURNAME_CONTEXT) if (truthy(get(source, field))) card[field] = source[field];
    const spelling = pyStrip(written) ? written : '';
    if (!spellings.has(spelling)) spellings.set(spelling, []);
    spellings.get(spelling).push(card);
  }
  const items = [...spellings].map(([written, rows]) => ({ as_written: written, cards: rows.length, card_context: rows }));
  const targetKey = target ? nameKey(target) : '';
  if (targetKey) {
    for (const item of items) item.similarity = similarity(target, item.as_written, nameKey, 'аеиоуыэюяіїєйăâîьъaeiouy');
  }
  const differs = (item) => Boolean(targetKey) && nameKey(item.as_written) !== targetKey;
  items.sort((a, b) => Number(!a.as_written) - Number(!b.as_written)
    || (b.similarity ?? 0) - (a.similarity ?? 0)
    || Number(differs(a)) - Number(differs(b))
    || b.cards - a.cards || compareStrings(a.as_written, b.as_written));
  return {
    source: 'gwar-surnames', captured_at: timestamp(), target, inputs, cards: cards.size, surnames: items,
    coverage: { complete: inputs.every((item) => item.complete), scope: 'surname-spellings-in-saved-cards-not-kinship' },
  };
}

// Path.samefile: тот же файл и через жёсткую ссылку.
function sameFile(left, right) {
  if (samePath(left, right)) return true;
  try {
    const [a, b] = [fs.statSync(left), fs.statSync(right)];
    return a.dev === b.dev && a.ino === b.ino && a.ino !== 0;
  } catch {
    return false;
  }
}

function positive(value) {
  if (!/^\s*[+-]?\d+(?:_\d+)*\s*$/.test(value)) throw new Error(`invalid positive value: ${value}`);
  const number = parseInt(value.replaceAll('_', ''), 10);
  if (number < 1) throw new Error('Нужно положительное число.');
  return number;
}

function parser() {
  const root = new ArgumentParser({ description: 'Документы Первой мировой: поиск человека и сбор по местности.' });
  root.addSubparsers({ dest: 'command' });
  const search = root.addParser('search', { help: 'Поиск по имени, месту или части' });
  for (const flag of ['surname', 'given', 'patronymic', 'event-place', 'regiment', 'birth-place', 'gubernia']) {
    search.addArgument({
      flag: '--' + flag,
      help: flag === 'birth-place' ? 'Населённый пункт в поле birth_place сайта (место жительства / призыва; не доказанное место рождения)' : undefined,
    });
  }
  const volost = root.addParser('volost', { help: 'Собрать найденные записи по волости и губернии' });
  volost.addArgument({ flag: '--volost', required: true, help: 'Волость в поле birth_place_volost сайта' });
  volost.addArgument({ flag: '--gubernia', required: true });
  for (const command of [search, volost]) {
    command.addArgument({ flag: '--kind', nargs: '+', choices: ['all', ...Object.keys(KINDS)], default: ['all'] });
    command.addArgument({ flag: '--max-records', type: positive, default: 1000 });
    command.addArgument({ flag: '--out', required: true, help: 'JSON вне папки навыка; также контрольная точка' });
  }
  const spellings = root.addParser('places', { help: 'Сравнить написания местностей в сохранённых выдачах (без сети)' });
  spellings.addArgument({ flag: '--input', nargs: '+', required: true, help: 'JSON-выдачи search/volost' });
  spellings.addArgument({ flag: '--target', help: 'Неопознанное название, с которым сравнить написания' });
  spellings.addArgument({ flag: '--out', help: 'JSON вне папки навыка; без него вывод в консоль' });
  const names = root.addParser('surnames', { help: 'Сравнить написания фамилий в сохранённых выдачах (без сети)' });
  names.addArgument({ flag: '--input', nargs: '+', required: true, help: 'JSON-выдачи search/volost' });
  names.addArgument({ flag: '--target', help: 'Фамилия, с которой сравнить написания' });
  names.addArgument({ flag: '--out', help: 'JSON вне папки навыка; без него вывод в консоль' });
  const docs = root.addParser('documents', { help: 'Поиск документов Первой мировой (builderType=Documents)' });
  docs.addArgument({ flag: '--query', aliases: ['--text'], help: 'Поисковый запрос по названию документа (document_name)' });
  docs.addArgument({ flag: '--fond', help: 'Номер фонда (fund)' });
  docs.addArgument({ flag: '--opis', help: 'Номер описи (opis)' });
  docs.addArgument({ flag: '--delo', help: 'Номер дела (box)' });
  docs.addArgument({ flag: '--max-records', type: positive, default: 1000 });
  docs.addArgument({ flag: '--out', required: true, help: 'JSON вне папки навыка; также контрольная точка' });
  const page = root.addParser('page', { help: 'Найти скан и координаты строк по pages_id' });
  page.addArgument({ flag: '--pages', nargs: '+', type: positive, required: true });
  page.addArgument({ flag: '--out', required: true });
  return root;
}

// 0 — полная выдача; 3 — сохранена неполная выдача; 1 — ошибка без пригодного результата.
export function exitCode(result, stderr = (text) => process.stderr.write(text)) {
  if (result.coverage.complete) return 0;
  const blocked = get(result, 'blocked');
  if (truthy(blocked)) {
    stderr('Ошибка: ' + blocked.message + '\n');
    if (!truthy(get(result, 'hits'))) return 1;
  }
  stderr('Выдача неполная, сохранённое можно использовать и продолжить: '
    + (get(result.coverage, 'reason') || (truthy(blocked) ? 'сбой источника после сохранённых страниц' : 'см. coverage')) + '\n');
  return 3;
}

// Заполненные аргументы → поля запроса; пустое значение не должно запрашивать весь каталог.
function queryFields(args, mapping) {
  const values = Object.entries(mapping).map(([key, field]) => [field, pyStrip(pyStr(args[key] || ''))]);
  return Object.fromEntries(values.filter(([, value]) => value));
}

// Поля в прежнем виде (без обрезки), чтобы продолжить их контрольные точки.
const untrimmedFields = (args, mapping) => Object.fromEntries(Object.entries(mapping).filter(([key]) => args[key]).map(([key, field]) => [field, args[key]]));

const DOCUMENT_ARGUMENTS = { query: 'document_name', fond: 'fund', opis: 'opis', delo: 'box' };

function documentFields(args) {
  const fields = queryFields(args, DOCUMENT_ARGUMENTS);
  if (!Object.keys(fields).length) throw new SourceError('Укажите --query, --fond, --opis или --delo.');
  return fields;
}

export async function main(argv, { sourceClient: makeClient = sourceClient, stdout, stderr = (text) => process.stderr.write(text) } = {}) {
  const args = parser().parse(argv);
  try {
    if (args.command === 'places' || args.command === 'surnames') {
      const out = args.out ? outsideSkill(args.out) : null;
      if (out && args.input.some((name) => sameFile(resolvePath(name), out))) {
        throw new SourceError('Выходной файл не должен заменять исходную выдачу GWAR.');
      }
      const compare = args.command === 'places' ? places : surnames;
      const result = compare(args.input.map((name) => [name, readJson(name)]), args.target);
      outputJson(result, out, stdout);
      return exitCode(result, stderr);
    }
    const file = outsideSkill(args.out);
    let result;
    if (args.command === 'page') {
      result = await pages(makeClient(), args.pages);
      outputJson(result, file);
    } else if (args.command === 'documents') {
      const fields = documentFields(args);
      result = await stateLock(file + '.lock', () => collect(makeClient('/documents/'), fields, [DOCUMENT_ENTITY], args.max_records, file,
        { builder: 'Documents', legacyFields: untrimmedFields(args, DOCUMENT_ARGUMENTS) }));
    } else {
      let fields;
      let mapping;
      if (args.command === 'volost') {
        mapping = { volost: 'birth_place_volost', gubernia: 'birth_place_gubernia' };
        fields = queryFields(args, mapping);
        if (Object.keys(fields).length < Object.keys(mapping).length) throw new SourceError('Укажите волость и губернию.');
      } else {
        mapping = {
          surname: 'last_name', given: 'first_name', patronymic: 'middle_name', event_place: 'event_place',
          regiment: 'military_unit_name', birth_place: 'birth_place', gubernia: 'birth_place_gubernia',
        };
        fields = queryFields(args, mapping);
        if (!Object.keys(fields).length) throw new SourceError('Укажите имя, местность или воинскую часть.');
      }
      const kinds = args.kind.includes('all') ? Object.keys(KINDS) : [...new Set(args.kind)];
      result = await stateLock(file + '.lock', () => collect(makeClient(), fields, kinds.map((kind) => KINDS[kind]), args.max_records, file,
        { legacyFields: untrimmedFields(args, mapping) }));
    }
    return exitCode(result, stderr);
  } catch (error) {
    stderr('Ошибка: ' + (error instanceof SourceError ? error.message : 'Некорректный файл или ошибка локального ввода/вывода.') + '\n');
    return 1;
  }
}

runMain(import.meta.url, main);
