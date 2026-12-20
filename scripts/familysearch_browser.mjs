// Анализ точечных фрагментов свидетельств FamilySearch.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { tr } from './i18n.mjs';
import { decodeUtf8, get, isDict, pyStrip, truthy, urlsplit } from './py_compat.mjs';
import {
  SourceError, expandUser, jsonErrorPlace, jsonErrorReason, resolvePath, strerror, timestamp, utf8ErrorPosition,
} from './research_common.mjs';

// Путь ARK FamilySearch: тип идентификатора (1:1 лицо записи, 1:2 запись, 2:1 присланная
// генеалогия, 3:1 изображение, 4:1 лицо древа) и суффикс вроде TEST-ROW.
const ARK_PATH = /^\/ark:\/61903\/(\d+:\d+):([0-9A-Za-z][0-9A-Za-z-]*)$/;

export function fsUrl(value, kind = null, field = 'url') {
  let parsed = null;
  if (typeof value === 'string' && value) {
    try {
      parsed = urlsplit(value);
    } catch {
      parsed = null;
    }
  }
  if (parsed === null || parsed.scheme !== 'https' || !['www.familysearch.org', 'familysearch.org'].includes(parsed.netloc)) {
    throw new SourceError(tr('{field}: an HTTPS FamilySearch link without credentials is required', { field }));
  }
  if (!kind) return parsed;
  // Запрос и фрагмент неверной ссылки могут содержать частные параметры доступа.
  const displayUrl = `${parsed.scheme}://${parsed.netloc}${parsed.path}`;
  const match = ARK_PATH.exec(parsed.path);
  const found = match ? match[1] : '';
  if (found === kind) return parsed;
  if (found === '2:1') {
    throw new SourceError(tr('{field}: {url} is a submitted genealogy (FamilySearch Genealogies), not an indexed '
      + 'record; keep it as a lead (references/familysearch-indexes.md)', { field, url: displayUrl }));
  }
  if (found === '4:1') throw new SourceError(tr('{field}: {url} is a Family Tree person, not an indexed record', { field, url: displayUrl }));
  if (found === '1:2' && kind === '1:1') {
    throw new SourceError(tr('{field}: {url} is a whole record; save the link of the person in it (1:1:…)', { field, url: displayUrl }));
  }
  if (kind === '1:1') throw new SourceError(tr('{field}: a FamilySearch record link (1:1:…) is expected: {url}', { field, url: displayUrl }));
  throw new SourceError(tr('{field}: a FamilySearch image link (3:1:…) is expected: {url}', { field, url: displayUrl }));
}

// Прочитать JSON в UTF-8; ошибка называет файл и причину.
export function loadJson(file) {
  let content;
  try {
    content = fs.readFileSync(expandUser(file));
  } catch (error) {
    throw new SourceError(tr('{file}: cannot read the file: {reason}', { file, reason: strerror(error) }));
  }
  let text;
  try {
    text = decodeUtf8(content, { sig: true });
  } catch {
    throw new SourceError(tr('{file}: not UTF-8 text (byte {position}); save the file as UTF-8', { file, position: utf8ErrorPosition(content) }));
  }
  let snapshot;
  try {
    snapshot = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      const { line, column } = jsonErrorPlace(error, text);
      throw new SourceError(tr('{file}: invalid JSON at line {line}, column {column}: {reason}', { file, line, column, reason: jsonErrorReason(error) }));
    }
    throw new SourceError(tr('{file}: invalid JSON data: {reason}', { file, reason: error.message }));
  }
  // Экранирование JSON может дать одиночный суррогат даже в корректном UTF-8.
  const pending = [snapshot];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') {
      if (!value.isWellFormed()) throw new SourceError(tr('{file}: JSON text contains an unpaired Unicode surrogate', { file }));
    } else if (Array.isArray(value)) pending.push(...value);
    else if (isDict(value)) pending.push(...Object.keys(value), ...Object.values(value));
  }
  return [content, snapshot];
}

// Явная метка или флаг субъекта записи, без вывода о родстве.
export function isPrincipal(person) {
  const label = get(person, 'label');
  return get(person, 'principal') === true || (typeof label === 'string' && ['primary', 'principal'].includes(pyStrip(label).toLowerCase()));
}

function snapshotRows(snapshot, pages) {
  const rows = get(snapshot, 'rows');
  const scope = get(snapshot, 'scope');
  if (!Array.isArray(rows) || !isDict(scope)) throw new SourceError(tr('a browser fragment needs url, scope and rows'));
  fsUrl(get(snapshot, 'url'));
  let state = get(snapshot, 'index_state', rows.length ? 'indexed' : 'unresolved');
  if (!['indexed', 'not-indexed', 'unresolved', 'blocked'].includes(state)) throw new SourceError(tr('unknown index_state: {state}', { state }));
  if (truthy(get(snapshot, 'loading'))) state = 'unresolved';
  const evidence = get(snapshot, 'state_evidence', '');
  if (typeof evidence !== 'string') throw new SourceError(tr('state_evidence must hold the text observed in the source'));
  if (state === 'not-indexed' && !pyStrip(evidence)) throw new SourceError(tr("not-indexed needs the source's explicit message in state_evidence"));
  if ((state === 'indexed') !== (rows.length > 0)) {
    throw new SourceError(tr('index_state does not match the rows; do not save rows that were still loading '
      + 'as checked (use unresolved and empty rows)'));
  }
  const context = { url: snapshot.url, scope, captured_at: get(snapshot, 'captured_at', ''), index_state: state, state_evidence: evidence };
  pages.push(context);
  return rows.map((row) => [row, context]);
}

function validRowName(row) {
  return isDict(row) && typeof get(row, 'name') === 'string' && pyStrip(row.name) !== '' && typeof get(row, 'text') === 'string';
}

export function browserImport(files, patterns) {
  const candidates = new Map();
  const registry = [];
  const hits = new Map();
  const pages = [];
  const seen = new Map();
  const rows = [];
  const inputs = [];
  const problems = [];
  for (const file of files) {
    let content;
    let snapshot;
    try {
      [content, snapshot] = loadJson(file);
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      problems.push(error.message);
      continue;
    }
    let found;
    try {
      if (!isDict(snapshot)) throw new SourceError(tr('a browser fragment must be a JSON object'));
      found = snapshotRows(snapshot, pages);
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      problems.push(`${file}: ${error.message}`);
      continue;
    }
    inputs.push({ path: resolvePath(file), sha256: createHash('sha256').update(content).digest('hex') });
    found.forEach(([row, context], index) => rows.push([row, context, `${file}, rows[${index}]`]));
  }
  for (const [row, context, where] of rows) {
    let observedId;
    let ark;
    let rid;
    let original;
    let location;
    let people;
    try {
      if (!validRowName(row)) throw new SourceError(tr('a browser row needs the original name, text and link'));
      observedId = get(row, 'observed_id');
      if (observedId !== null && (typeof observedId !== 'string' || !pyStrip(observedId))) {
        throw new SourceError(tr('a local observed_id must be a non-empty string'));
      }
      const parsed = fsUrl(get(row, 'url'), truthy(observedId) ? '3:1' : '1:1');
      if (truthy(get(row, 'image_url'))) fsUrl(row.image_url, '3:1', 'image_url');
      ark = truthy(observedId) ? '' : parsed.path.split('1:1:').at(-1);
      rid = truthy(observedId) ? 'browser-observation:' + observedId : ark;
      original = Object.fromEntries(['name', 'text', 'url', 'image_url', 'people', 'observed_id']
        .filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]));
      location = { page_url: context.url, image_url: get(row, 'image_url', ''), scope: context.scope };
      const comparison = Object.fromEntries(Object.entries(original).filter(([key]) => !ark || key !== 'image_url'));
      const imageUrl = location.image_url;
      if (seen.has(rid)) {
        const [previous, knownImage] = seen.get(rid);
        if (!isDeepStrictEqual(comparison, previous) || (truthy(knownImage) && truthy(imageUrl) && imageUrl !== knownImage)) {
          throw new SourceError(tr('rows of the same record {rid} differ; save the versions separately', { rid }));
        }
        if (truthy(imageUrl) && !truthy(knownImage)) {
          seen.set(rid, [comparison, imageUrl]);
          if (candidates.has(rid)) {
            const { record } = candidates.get(rid);
            record.raw.browser_row = original;
            record.captured_at = context.captured_at;
          }
        }
        if (candidates.has(rid) && !candidates.get(rid).locations.some((known) => isDeepStrictEqual(known, location))) {
          candidates.get(rid).locations.push(location);
        }
        continue;
      }
      seen.set(rid, [comparison, imageUrl]);
      people = truthy(get(row, 'people')) ? row.people : [];
      if (!Array.isArray(people) || people.some((p) => !isDict(p) || typeof get(p, 'name') !== 'string' || !p.name)) {
        throw new SourceError(tr('people must be a list of observed names'));
      }
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      problems.push(`${where}: ${error.message}`);
      continue;
    }
    let observed = Object.fromEntries(people.map((p, index) => [`observed-${index + 1}`, p]));
    const namesakes = Object.keys(observed).filter((pid) => observed[pid].name === row.name);
    const subjects = namesakes.filter((pid) => isPrincipal(observed[pid]) || (namesakes.length === 1 && !truthy(get(observed[pid], 'label'))));
    const principal = subjects.length === 1 ? subjects[0] : 'principal';
    if (principal === 'principal') observed = { principal: { name: row.name }, ...observed };
    const persons = {};
    for (const [pid, p] of Object.entries(observed)) {
      persons[pid] = { name: p.name, names: [p.name], ark: pid === principal ? ark : '', principal: pid === principal, indexed_label: get(p, 'label', '') };
    }
    const matches = [];
    for (const [layer, label, regex] of patterns) {
      const personMatches = Object.keys(persons).filter((pid) => regex.search(persons[pid].name));
      if (regex.search(row.text) || personMatches.length) {
        for (const pid of personMatches.length ? personMatches : [null]) {
          const match = {
            rid, pid, name: pid ? persons[pid].name : row.name, principal: pid ? persons[pid].principal : null, ark,
            layer, label, match_scope: 'observed-fragment',
          };
          if (!hits.has(label)) hits.set(label, []);
          hits.get(label).push(match);
          matches.push(match);
        }
      }
    }
    registry.push({ rid, name: row.name, ark, indexed_text: row.text, url: row.url });
    if (patterns.length && !matches.length) continue;
    const record = {
      persons, browser_text: row.text, browser_url: row.url,
      identifier_kind: truthy(observedId) ? 'local-browser-observation' : 'record-ark',
      captured_at: context.captured_at, raw: { browser_row: original },
    };
    candidates.set(rid, { rid, record, locations: [location], matches });
  }
  if (problems.length) {
    // Все проблемы сразу: исправлять их по одной за запуск долго при многих фрагментах.
    throw new SourceError(tr('problems in the fragments: {count}', { count: problems.length }) + problems.map((problem) => '\n- ' + problem).join(''));
  }
  const urlsIn = (state) => pages.filter((page) => page.index_state === state).map((page) => page.url);
  const report = {
    complete: false, scope: 'targeted-browser-fragments', observed_rows: seen.size, matched_rows: candidates.size, pages,
    index_completeness: 'not-established', unresolved_pages: urlsIn('unresolved'), not_indexed_pages: urlsIn('not-indexed'),
    blocked_pages: urlsIn('blocked'),
  };
  return {
    source: 'familysearch', transport: 'browser', analyzed_at: timestamp(), registry, hits: Object.fromEntries(hits),
    candidates: [...candidates.values()], inputs,
    query: patterns.map(([layer, label, regex]) => ({ layer, label, pattern: regex.pattern })), coverage: report,
  };
}
