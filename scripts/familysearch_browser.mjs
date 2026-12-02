// Анализ точечных фрагментов свидетельств FamilySearch.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { decodeUtf8, get, isDict, pyStrip, truthy, urlsplit } from './py_compat.mjs';
import { SourceError, expandUser, resolvePath, timestamp } from './research_common.mjs';

function fsUrl(value, kind = null) {
  if (value !== null && value !== undefined && typeof value !== 'string') {
    throw new SourceError('Нужна HTTPS-ссылка FamilySearch без учётных данных в URL.');
  }
  const parsed = urlsplit(value || '');
  if (parsed.scheme !== 'https' || !['www.familysearch.org', 'familysearch.org'].includes(parsed.netloc)) {
    throw new SourceError('Нужна HTTPS-ссылка FamilySearch без учётных данных в URL.');
  }
  if (kind && !(parsed.path.startsWith(`/ark:/61903/${kind}:`) && /^[^/]+$/.test(parsed.path.slice(`/ark:/61903/${kind}:`.length)))) {
    throw new SourceError('Проверьте устойчивую ссылку записи или изображения FamilySearch.');
  }
  return parsed;
}

function snapshotRows(snapshot, pages) {
  const rows = get(snapshot, 'rows');
  const scope = get(snapshot, 'scope');
  if (!Array.isArray(rows) || !isDict(scope)) throw new SourceError('Браузерный фрагмент должен содержать url, scope и rows.');
  fsUrl(get(snapshot, 'url'));
  let state = get(snapshot, 'index_state', rows.length ? 'indexed' : 'unresolved');
  if (!['indexed', 'not-indexed', 'unresolved', 'blocked'].includes(state)) throw new SourceError('Неизвестное состояние индекса.');
  if (truthy(get(snapshot, 'loading'))) state = 'unresolved';
  const evidence = get(snapshot, 'state_evidence', '');
  if (typeof evidence !== 'string') throw new SourceError('state_evidence должен содержать наблюдённый текст источника.');
  if (state === 'not-indexed' && !pyStrip(evidence)) throw new SourceError('Отсутствие индекса требует явного сообщения источника в state_evidence.');
  if ((state === 'indexed') !== (rows.length > 0)) {
    throw new SourceError('Состояние индекса не соответствует строкам; не сохраняйте незагруженные строки как проверенные.');
  }
  const context = { url: snapshot.url, scope, captured_at: get(snapshot, 'captured_at', ''), index_state: state, state_evidence: evidence };
  pages.push(context);
  return rows.map((row) => [row, context]);
}

function validRowName(row) {
  return isDict(row) && typeof get(row, 'name') === 'string' && pyStrip(row.name) !== '' && typeof get(row, 'text') === 'string';
}

export function browserImport(files, patterns) {
  const candidates = [];
  const registry = [];
  const hits = new Map();
  const pages = [];
  const seen = new Map();
  const rows = [];
  const inputs = [];
  for (const file of files) {
    const target = expandUser(file);
    const content = fs.readFileSync(target);
    const snapshot = JSON.parse(decodeUtf8(content, { sig: true }));
    inputs.push({ path: resolvePath(target), sha256: createHash('sha256').update(content).digest('hex') });
    if (!isDict(snapshot)) throw new SourceError('Некорректный браузерный фрагмент.');
    rows.push(...snapshotRows(snapshot, pages));
  }
  for (const [row, context] of rows) {
    if (!validRowName(row)) throw new SourceError('В браузерной строке нужны исходные name, text и ссылка.');
    const observedId = get(row, 'observed_id');
    if (observedId !== null && (typeof observedId !== 'string' || !pyStrip(observedId))) {
      throw new SourceError('Локальный observed_id должен быть непустой строкой.');
    }
    const parsed = fsUrl(get(row, 'url'), truthy(observedId) ? '3:1' : '1:1');
    if (truthy(get(row, 'image_url'))) fsUrl(row.image_url, '3:1');
    const ark = truthy(observedId) ? '' : parsed.path.split('1:1:').at(-1);
    const rid = truthy(observedId) ? 'browser-observation:' + observedId : ark;
    const original = Object.fromEntries(['name', 'text', 'url', 'image_url', 'people', 'observed_id']
      .filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]));
    if (seen.has(rid)) {
      if (!isDeepStrictEqual(seen.get(rid), original)) throw new SourceError('Браузерные строки одной записи различаются; сохраните версии раздельно.');
      continue;
    }
    seen.set(rid, original);
    const hasPeople = truthy(get(row, 'people'));
    const people = hasPeople ? row.people : [{ name: row.name }];
    if (!Array.isArray(people) || people.some((p) => !isDict(p) || typeof get(p, 'name') !== 'string' || !p.name)) {
      throw new SourceError('Некорректный список наблюдённых имён.');
    }
    const persons = {};
    people.forEach((p, index) => {
      const number = index + 1;
      persons[hasPeople ? `observed-${number}` : 'principal'] = {
        name: p.name, names: [p.name], ark: number === 1 ? ark : '', principal: number === 1, indexed_label: get(p, 'label', ''),
      };
    });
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
    const location = { page_url: context.url, image_url: get(row, 'image_url', ''), scope: context.scope };
    candidates.push({ rid, record, locations: [location], matches });
  }
  const urlsIn = (state) => pages.filter((page) => page.index_state === state).map((page) => page.url);
  const report = {
    complete: false, scope: 'targeted-browser-fragments', observed_rows: seen.size, matched_rows: candidates.length, pages,
    index_completeness: 'not-established', unresolved_pages: urlsIn('unresolved'), not_indexed_pages: urlsIn('not-indexed'),
    blocked_pages: urlsIn('blocked'),
  };
  return {
    source: 'familysearch', transport: 'browser', analyzed_at: timestamp(), registry, hits: Object.fromEntries(hits), candidates, inputs,
    query: patterns.map(([layer, label, regex]) => ({ layer, label, pattern: regex.pattern })), coverage: report,
  };
}
