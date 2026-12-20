// Синтетические тесты поиска источников; без живых аккаунтов, сети и частных данных дел.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { browserImport, compilePatterns } from '../scripts/familysearch.mjs';
import * as gwar from '../scripts/gwar.mjs';
import { dictReader } from '../scripts/py_compat.mjs';
import {
  gwarItems, isUrlLocator, localCopyHash, locatorValues, nextId, readRegister, register, saveRegister,
} from '../scripts/register_search.mjs';
import {
  HttpError, SourceClient, SourceError, outsideSkill, redirectRequest, saveJson, stateLock, timestamp,
} from '../scripts/research_common.mjs';
import { FakeClient, SCRIPTS, captureIo, hit, initCase, runScript, sampleFragment, tempDir } from './helpers.mjs';

const ENTITIES = Object.values(gwar.KINDS);

describe('GwarTests', () => {
  test('test_pow_cli_selects_card_index_and_default_all', async (t) => {
    for (const [flags, expected] of [
      [['--kind', 'pows'], ['chelovek_plen']],
      [[], ['chelovek_donesenie', 'chelovek_gospital', 'chelovek_nagrazhdenie', 'chelovek_plen']],
    ]) {
      const client = new FakeClient((p, body, asJson) => (asJson ? { hits: { total: 0, hits: [] } } : 'public page'));
      const out = path.join(tempDir(t), 'gwar.json');
      assert.equal(await gwar.main(['search', '--surname', 'Условный', '--out', out, ...flags], { sourceClient: () => client }), 0);
      assert.deepEqual(client.calls.at(-1)[1].entities, expected);
    }
  });

  test('test_completed_cache_keeps_capture_time_without_new_requests', async (t) => {
    const handler = (p, body, asJson) => (asJson ? { hits: { total: 1, hits: [hit(1)] } } : 'public page');
    const checkpoint = path.join(tempDir(t), 'gwar.json');
    const first = await gwar.collect(new FakeClient(handler), { last_name: 'Иванов' }, ENTITIES, 1, checkpoint);
    first.captured_at = '2000-01-01T00:00:00+00:00';
    saveJson(checkpoint, first);
    const unexpected = () => assert.fail('A completed cache must not make a new source request');
    const cached = await gwar.collect(new FakeClient(unexpected), { last_name: 'Иванов' }, ENTITIES, 1, checkpoint);
    assert.equal(cached.captured_at, first.captured_at);
    assert.deepEqual(cached.hits, first.hits);
  });

  test('test_limit_and_resume_preserve_all_entity_kinds_and_offsets', async (t) => {
    const handler = (p, body, asJson) => {
      if (!asJson) return 'public page';
      const hits = [];
      for (let i = body.from; i < Math.min(3, body.from + body.size); i += 1) hits.push(hit(i));
      return { hits: { total: { value: 3, relation: 'eq' }, hits } };
    };
    const client = new FakeClient(handler);
    const checkpoint = path.join(tempDir(t), 'gwar.json');
    const first = await gwar.collect(client, { birth_place: 'Условное село' }, ENTITIES, 2, checkpoint);
    assert.equal(first.coverage.complete, false);
    assert.equal(first.coverage.reason, 'limit-reached');
    const second = await gwar.collect(client, { birth_place: 'Условное село' }, ENTITIES, 3, checkpoint);
    assert.equal(second.coverage.complete, true);
    assert.equal(second.hits.length, 3);
    assert.equal(client.calls.at(-1)[1].from, 2);
    assert.deepEqual(client.calls.at(-1)[1].entities, ENTITIES);
    await assert.rejects(gwar.collect(client, { birth_place: 'Другая волость' }, ENTITIES, 3, checkpoint), SourceError);
  });

  test('test_repeated_pages_and_access_failures_are_not_complete', async () => {
    const client = new FakeClient((p, body, asJson) => (asJson ? { hits: { total: 3, hits: [hit(0)] } } : 'page'));
    assert.equal((await gwar.collect(client, { last_name: 'Иванов' }, ENTITIES, 3)).coverage.complete, false);
    const denied = () => { throw new SourceError('limit', 429); };
    const blocked = await gwar.collect(new FakeClient(denied), {}, [], 3);
    assert.equal(blocked.blocked.status, 429);
  });

  test('test_scan_locator_and_scoped_certificates', () => {
    const parsed = gwar.parseScan('<page image="folder/test.jpg"><s id="row" c="1,2,3,4"/></page>');
    assert.equal(parsed.zones[0].c, '1,2,3,4');
    assert.equal(parsed.image_url, 'https://gwar.mil.ru/cdn/imagesfww/folder/test.jpg');
    assert.equal(gwar.sourceClient().base, gwar.BASE);
  });

  test('test_places_group_spellings_by_volost_and_rank_by_target', () => {
    const card = (number, place, fields = {}) => ({
      _index: 'gwar', _type: 'chelovek_donesenie', _id: String(number), _source: { birth_place: place, ...fields },
    });
    const state = {
      query: { last_name: 'Иванов' }, coverage: { complete: true }, hits: [
        card(1, 'Условная губ., Северный уезд, селение Новоберезицы'),
        card(2, 'Условная губ., Северный уезд, Заречная вол., д. Новобережка'),
        card(3, 'Условная губ., Северный уезд, Заречная вол., с. Новобережка'),
        card(4, 'с. Каменка', {
          birth_place_gubernia: 'Условная губ.', birth_place_uezd: 'Северный уезд', birth_place_volost: 'Заречная вол.',
        })],
    };
    const result = gwar.places([['first.json', state], ['copy.json', state]], 'Новоберезицы');
    assert.equal(result.cards, 4);
    assert.equal(result.coverage.complete, true);
    const volost = result.groups.find((group) => group.volost === 'Заречная вол.');
    assert.equal(volost.uezd, 'Северный уезд');
    const first = volost.settlements[0];
    const last = volost.settlements.at(-1);
    assert.equal(first.as_written, 'д. Новобережка');
    assert.ok(first.similarity > last.similarity);
    assert.equal(last.as_written, 'с. Каменка');
    assert.equal(gwar.placeKey('с. Новобережка'), gwar.placeKey('д. Новобережка'));
  });

  test('test_places_keep_incomplete_input_visible', () => {
    const state = { query: {}, coverage: { complete: false }, hits: [hit(1)] };
    const result = gwar.places([['partial.json', state]]);
    assert.equal(result.coverage.complete, false);
    assert.equal(result.groups[0].settlements[0].as_written, 'Условное село');
    assert.throws(() => gwar.places([['other.json', { rows: [] }]]), SourceError);
  });

  test('test_places_preserve_settlements_named_like_administrative_units', () => {
    for (const name of ['Волково', 'Губино', 'с. Волково']) {
      const parts = gwar.placeParts({ birth_place: 'Тестовая губ., Северный уезд, Заречная вол., ' + name });
      assert.equal(parts.settlement, name);
      assert.equal(parts.volost, 'Заречная вол.');
    }
    assert.equal(gwar.similarity('Ая', 'Уя'), 0.5);
  });

  test('test_places_keep_namespaces_and_reject_conflicting_snapshots', () => {
    const first = hit(1);
    const second = hit(1);
    second._type = 'chelovek_gospital';
    const state = { hits: [first, second], coverage: { complete: true } };
    const result = gwar.places([['a.json', state]]);
    const entry = result.groups[0].settlements[0];
    assert.equal(result.cards, 2);
    assert.equal(new Set(entry.card_keys).size, 2);
    const changed = hit(1);
    changed._source.birth_place = 'Иное село';
    assert.throws(() => gwar.places([['a.json', state], ['b.json', { hits: [changed], coverage: { complete: true } }]]), SourceError);
  });

  test('test_places_reject_malformed_cards_and_nonboolean_coverage', () => {
    for (const bad of [null, {}, { _id: '1', _source: [] }]) {
      assert.throws(() => gwar.places([['bad.json', { hits: [bad], coverage: { complete: true } }]]), SourceError);
    }
    const result = gwar.places([['bad-coverage.json', { hits: [], coverage: { complete: 'false' } }]]);
    assert.equal(result.coverage.complete, false);
    assert.throws(() => gwar.places([]), SourceError);
  });

  test('test_offline_comparisons_never_overwrite_an_input_or_contact_the_site', async (t) => {
    for (const command of ['places', 'surnames']) {
      const directory = tempDir(t);
      const source = path.join(directory, 'source.json');
      saveJson(source, { source: 'gwar', hits: [hit(1)], coverage: { complete: true } });
      const original = fs.readFileSync(source);
      const deps = { ...captureIo(), sourceClient: () => assert.fail('offline command') };
      assert.equal(await gwar.main([command, '--input', source, '--out', source], deps), 1);
      assert.deepEqual(fs.readFileSync(source), original);
      assert.equal(await gwar.main([command, '--input', source, '--out', path.join(directory, 'out.json')], deps), 0);
      for (const aliasName of ['symlink.json', 'hardlink.json']) {
        const alias = path.join(directory, aliasName);
        try {
          if (aliasName === 'symlink.json') fs.symlinkSync(source, alias);
          else fs.linkSync(source, alias);
        } catch (error) {
          // Символические ссылки в Windows требуют режима разработчика.
          if (error.code === 'EPERM') continue;
          throw error;
        }
        assert.equal(await gwar.main([command, '--input', source, '--out', alias], deps), 1, `${command} ${aliasName}`);
      }
      assert.deepEqual(fs.readFileSync(source), original);
    }
  });

  test('test_surnames_rank_spellings_by_target_and_keep_card_context', () => {
    const card = (number, surname, given = '', kind = 'chelovek_donesenie', fields = {}) => ({
      _index: 'gwar', _type: kind, _id: String(number), _source: { last_name: surname, first_name: given, ...fields },
    });
    const complete = { coverage: { complete: true }, hits: [
      card(1, 'Тестенко', 'Иван', undefined, { middle_name: 'Первый', birth_place: 'Условное село' }),
      card(1, 'Тестенко', 'Пётр', 'chelovek_gospital', { birth_place_volost: 'Условная волость' }),
      card(2, 'Тэстенко', 'Пётр'), card(3, 'Дестенко'), card(4, 'Условный'), card(5, '')] };
    const partial = { coverage: { complete: false }, hits: [{ ...card(2, 'Тэстенко', 'Пётр'), _score: 4 }] };
    const result = gwar.surnames([['volost.json', complete], ['person.json', partial]], 'Тестенко');
    assert.deepEqual(result.surnames.map((item) => item.as_written), ['Тестенко', 'Тэстенко', 'Дестенко', 'Условный', '']);
    const [first] = result.surnames;
    assert.equal(first.cards, 2);
    const contexts = Object.fromEntries(first.card_context.map((row) => [row.card_key, row]));
    assert.deepEqual(contexts, {
      'gwar|chelovek_donesenie|1': { card_id: '1', card_key: 'gwar|chelovek_donesenie|1',
        first_name: 'Иван', middle_name: 'Первый', birth_place: 'Условное село' },
      'gwar|chelovek_gospital|1': { card_id: '1', card_key: 'gwar|chelovek_gospital|1',
        first_name: 'Пётр', birth_place_volost: 'Условная волость' },
    });
    assert.equal(result.surnames[1].cards, 1);
    assert.equal(result.surnames[1].similarity, 1);
    assert.ok(result.surnames[2].similarity > result.surnames[3].similarity);
    assert.equal(result.coverage.complete, false);
    assert.equal(result.coverage.scope, 'surname-spellings-in-saved-cards-not-kinship');
    assert.throws(() => gwar.surnames([['other.json', { rows: [] }]]), SourceError);
  });

  test('test_surnames_cli_writes_partial_result_and_returns_three', async (t) => {
    const directory = tempDir(t);
    const source = path.join(directory, 'partial.json');
    const output = path.join(directory, 'out.json');
    saveJson(source, { source: 'gwar', hits: [hit(1)], coverage: { complete: false } });
    const deps = { ...captureIo(), sourceClient: () => assert.fail('offline command') };
    assert.equal(await gwar.main(['surnames', '--input', source, '--out', output], deps), 3);
    const result = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.equal(result.coverage.complete, false);
    assert.equal(result.cards, 1);
  });
});

function registrationCase(t) {
  const directory = tempDir(t);
  const kase = initCase(directory, 'Кто родители условного человека?');
  const file = (name) => path.join(kase, name);
  const rows = (name) => dictReader(fs.readFileSync(file(name), 'utf8')).rows.map((entry) => entry.row);
  const browserResult = () => {
    const source = path.join(directory, 'fragment.json');
    saveJson(source, sampleFragment());
    return browserImport([source], compilePatterns(null, ['Петрова']));
  };
  const untouched = () => new Map(['claims-register.csv', 'person-register.csv', 'relationship-register.csv']
    .map((name) => [name, fs.readFileSync(file(name))]));
  const assertUntouched = (saved) => {
    for (const [name, content] of saved) assert.deepEqual(fs.readFileSync(file(name)), content);
  };
  const manualInput = (changes = {}) => ({
    source: 'manual', source_or_domain: 'archive.org', query: { surname: 'Иванов', place: 'Условный уезд' },
    coverage: { complete: true },
    items: [{
      id: 'https://archive.org/details/directory-1900#page=12', source_title: 'Адрес-календарь 1900, с. 12',
      source_url_or_path: 'https://archive.org/details/directory-1900', names_as_written: 'Иванов Пётр, мещанин',
      snapshot: { line: 'Иванов Пётр, мещанин, Садовая, 5' },
    }, {
      id: 'directory-1900:p13:l4', source_title: 'Адрес-календарь 1900, с. 13',
      source_url_or_path: 'https://archive.org/details/directory-1900', names_as_written: 'Иванова Анна',
      language_script: 'ru, кириллица',
    }],
    ...changes,
  });
  const registerManual = (data, name = 'manual.json') => {
    const input = path.join(directory, name);
    saveJson(input, data);
    return register(kase, input, 'Найти адреса');
  };
  const snapshots = (source) => {
    const folder = file(path.join('sources', source));
    return fs.readdirSync(folder).filter((name) => name.endsWith('.json')).sort().map((name) => path.join(folder, name));
  };
  return { directory, kase, file, rows, browserResult, untouched, assertUntouched, manualInput, registerManual, snapshots };
}

describe('RegistrationTests', () => {
  test('test_end_to_end_preserves_evidence_boundary_and_is_idempotent', async (t) => {
    const c = registrationCase(t);
    const input = path.join(c.directory, 'analysis.json');
    saveJson(input, c.browserResult());
    const saved = c.untouched();
    const first = await register(c.kase, input, 'Найти родителей');
    const second = await register(c.kase, input, 'Найти родителей');
    assert.equal(first.added_artifacts, 1);
    assert.equal(second.added_artifacts, 0);
    assert.equal(second.added_search_log, false);
    const artifact = c.rows('artifact-register.csv')[0];
    assert.equal(artifact.originality, 'index');
    assert.equal(artifact.directness, 'lead-only');
    assert.equal(artifact.independence_group, '');
    assert.equal(artifact.person_ids, '');
    assert.ok(artifact.archival_reference.toUpperCase().includes('DGS'));
    const snapshot = c.snapshots('familysearch')[0];
    assert.equal(createHash('sha256').update(fs.readFileSync(snapshot)).digest('hex'), artifact.sha256);
    c.assertUntouched(saved);
    const audit = runScript('audit_evidence.mjs', ['--case-dir', c.kase, '--json']);
    assert.equal(audit.status, 0, audit.stdout + audit.stderr);
    assert.ok(audit.stdout.includes('independence_group'));
  });

  test('test_preserves_manual_evaluation_and_source_revisions', async (t) => {
    const c = registrationCase(t);
    const input = path.join(c.directory, 'analysis.json');
    const result = c.browserResult();
    saveJson(input, result);
    await register(c.kase, input, 'goal');
    const [fields, rows] = readRegister(c.file('artifact-register.csv'), 'artifact_id');
    rows[0].independence_group = 'ORIGINAL-ACT-1';
    saveRegister(c.file('artifact-register.csv'), fields, rows);
    await register(c.kase, input, 'goal');
    assert.equal(c.rows('artifact-register.csv')[0].independence_group, 'ORIGINAL-ACT-1');
    result.candidates[0].record.persons['observed-1'].name = 'Исправленное имя';
    saveJson(input, result);
    assert.equal((await register(c.kase, input, 'goal')).added_artifacts, 1);
    assert.equal(c.rows('artifact-register.csv').length, 2);
  });

  test('test_partial_empty_result_is_not_negative_evidence', async (t) => {
    const c = registrationCase(t);
    const result = c.browserResult();
    result.candidates = [];
    result.coverage.complete = false;
    const input = path.join(c.directory, 'partial.json');
    saveJson(input, result);
    const report = await register(c.kase, input, 'goal');
    assert.equal(report.result_status, 'partial');
    assert.deepEqual(c.rows('artifact-register.csv'), []);
    assert.equal(c.rows('search-log.csv')[0].result_status, 'partial');
  });

  test('test_manual_source_registers_leads_and_is_idempotent', async (t) => {
    const c = registrationCase(t);
    const saved = c.untouched();
    const data = c.manualInput();
    const first = await c.registerManual(data);
    const second = await c.registerManual(data);
    assert.equal(first.added_artifacts, 2);
    assert.deepEqual(first.artifact_ids, ['A-0001', 'A-0002']);
    assert.equal(second.added_artifacts, 0);
    assert.equal(second.added_search_log, false);
    const artifacts = c.rows('artifact-register.csv');
    assert.equal(artifacts.length, 2);
    for (const artifact of artifacts) {
      assert.equal(artifact.status, 'lead-only');
      assert.equal(artifact.directness, 'lead-only');
      assert.ok(artifact.source_url_or_path.startsWith('https://archive.org/'));
      assert.ok(artifact.names_as_written);
      assert.equal(artifact.repository_or_archive, 'уточнить по источнику');
    }
    assert.equal(artifacts[1].language_script, 'ru, кириллица');
    const snapshots = c.snapshots('manual');
    assert.equal(snapshots.length, 2);
    const stored = JSON.parse(fs.readFileSync(snapshots[0], 'utf8'));
    assert.ok(data.items.some((item) => item.id === stored.record.id));
    const logs = c.rows('search-log.csv');
    assert.equal(logs.length, 1);
    assert.equal(logs[0].source_or_domain, 'archive.org');
    assert.equal(logs[0].result_status, 'found');
    assert.equal(logs[0].artifact_ids, 'A-0001;A-0002');
    c.assertUntouched(saved);
  });

  test('test_manual_sources_with_same_local_record_id_stay_separate', async (t) => {
    const c = registrationCase(t);
    const item = { id: 'page-1', source_title: 'Локальная заметка', snapshot: { line: 'Условный текст' } };
    await c.registerManual(c.manualInput({ source_or_domain: 'Источник A', items: [item] }));
    const second = await c.registerManual(c.manualInput({ source_or_domain: 'Источник B', items: [item] }), 'other.json');
    assert.equal(second.added_artifacts, 1);
    assert.equal(c.rows('artifact-register.csv').length, 2);
    const domains = c.snapshots('manual').map((file) => JSON.parse(fs.readFileSync(file, 'utf8')).record.source_or_domain);
    assert.deepEqual(new Set(domains), new Set(['Источник A', 'Источник B']));
  });

  test('test_manual_unknown_coverage_stays_partial_and_originality_unknown', async (t) => {
    const c = registrationCase(t);
    const data = c.manualInput();
    delete data.coverage;
    assert.equal((await c.registerManual(data)).result_status, 'partial');
    for (const artifact of c.rows('artifact-register.csv')) {
      assert.equal(artifact.originality, 'unknown');
      assert.equal(artifact.source_type, 'unknown');
      assert.ok(!artifact.provenance_level.includes('установлен'));
      assert.equal(artifact.independence_group, '');
    }
    assert.equal((await c.registerManual({ ...data, items: [] }, 'unknown-empty.json')).result_status, 'partial');
  });

  test('test_manual_source_empty_items_is_not_found', async (t) => {
    const c = registrationCase(t);
    assert.equal((await c.registerManual(c.manualInput({ items: [] }))).result_status, 'not-found');
    assert.deepEqual(c.rows('artifact-register.csv'), []);
    const report = await c.registerManual(c.manualInput({ items: [], coverage: { complete: false } }), 'partial.json');
    assert.equal(report.result_status, 'partial');
    assert.deepEqual(c.rows('search-log.csv').map((row) => row.result_status), ['not-found', 'partial']);
  });

  test('test_manual_source_rejects_bad_input', async (t) => {
    const c = registrationCase(t);
    const item = c.manualInput().items[0];
    const without = (key) => { const data = c.manualInput(); delete data[key]; return data; };
    const omit = (key) => Object.fromEntries(Object.entries(item).filter(([name]) => name !== key));
    const cases = {
      'no domain': without('source_or_domain'),
      'no items': without('items'),
      'items not a list': c.manualInput({ items: { id: 'x' } }),
      'no id': c.manualInput({ items: [omit('id')] }),
      'unknown key': c.manualInput({ items: [{ ...item, foo: 'bar' }] }),
      'no title': c.manualInput({ items: [omit('source_title')] }),
      'snapshot not dict': c.manualInput({ items: [{ ...item, snapshot: 'text' }] }),
    };
    for (const [label, data] of Object.entries(cases)) {
      await assert.rejects(c.registerManual(data, 'bad.json'), SourceError, label);
    }
    assert.deepEqual(c.rows('artifact-register.csv'), []);
    assert.deepEqual(c.rows('search-log.csv'), []);
  });

  test('test_manual_source_changed_snapshot_for_same_id_is_rejected', async (t) => {
    const c = registrationCase(t);
    await c.registerManual(c.manualInput());
    for (const snapshot of c.snapshots('manual')) {
      const saved = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
      saved.record.snapshot = { line: 'подменённая строка' };
      fs.writeFileSync(snapshot, JSON.stringify(saved), 'utf8');
    }
    const [fields] = readRegister(c.file('artifact-register.csv'), 'artifact_id');
    saveRegister(c.file('artifact-register.csv'), fields, []);
    await assert.rejects(c.registerManual(c.manualInput(), 'again.json'),
      (error) => error instanceof SourceError && error.message.includes('не соответствует'));
  });

  test('test_gwar_import_and_restart_between_register_writes', async (t) => {
    const c = registrationCase(t);
    const input = path.join(c.directory, 'gwar.json');
    saveJson(input, {
      source: 'gwar', hits: [hit(1), hit(2)], query: { birth_place: 'Условное село' },
      coverage: { complete: true }, captured_at: timestamp(),
    });
    const failLog = (file, fields, rows) => {
      if (path.basename(file) === 'search-log.csv') throw new Error('simulated interruption');
      saveRegister(file, fields, rows);
    };
    await assert.rejects(register(c.kase, input, 'goal', { saveRegister: failLog }), /simulated interruption/);
    const report = await register(c.kase, input, 'goal');
    assert.equal(report.added_artifacts, 0);
    assert.equal(c.rows('artifact-register.csv').length, 2);
    assert.equal(c.rows('search-log.csv').length, 1);
    assert.equal(c.rows('artifact-register.csv')[0].source_url_or_path, 'https://gwar.mil.ru/heroes/chelovek_donesenie1/');
  });

  test('test_gwar_card_locators_keep_unknown_routes_in_snapshot', () => {
    for (const [kind, identifier, suffix] of [
      ['chelovek_donesenie', '12', 'chelovek_donesenie12/'],
      ['chelovek_gospital', '34', 'chelovek_gospital34/'],
      ['chelovek_plen', '78', 'chelovek_plen78/'],
      ['unknown', '56', ''],
      ['chelovek_donesenie', '1/../../elsewhere', ''],
      ['chelovek_gospital', '１２', ''],
    ]) {
      const record = { ...hit(1), _type: kind, _id: identifier };
      const [item] = gwarItems({ hits: [record] });
      assert.equal(item.source_url_or_path, 'https://gwar.mil.ru/heroes/' + suffix);
      assert.deepEqual(item.snapshot, record);
    }
  });

  test('test_gwar_import_keeps_volost_uezd_and_gubernia', async (t) => {
    const c = registrationCase(t);
    const input = path.join(c.directory, 'gwar.json');
    const record = hit(1);
    Object.assign(record._source, {
      birth_place: null, birth_place_volost: 'Условная вол.',
      birth_place_uezd: 'Условный у.', birth_place_gubernia: 'Условная губ.',
    });
    saveJson(input, { source: 'gwar', hits: [record], coverage: { complete: true }, query: { last_name: 'Иванов' } });
    await register(c.kase, input, 'goal');
    assert.equal(c.rows('artifact-register.csv')[0].place_as_written, 'Условная вол., Условный у., Условная губ.');
  });

  test('test_gwar_search_score_changes_do_not_duplicate_source_cards', async (t) => {
    const c = registrationCase(t);
    const input = path.join(c.directory, 'gwar.json');
    const record = { ...hit(1), _score: 150.0 };
    const data = { source: 'gwar', hits: [record], coverage: { complete: true }, query: { birth_place: 'Условное село' } };
    saveJson(input, data);
    await register(c.kase, input, 'goal');
    const [fields, rows] = readRegister(c.file('artifact-register.csv'), 'artifact_id');
    rows[0].independence_group = 'REVIEWED-DOCUMENT';
    saveRegister(c.file('artifact-register.csv'), fields, rows);
    record._score = 95.0;
    data.query = { last_name: 'Иванов' };
    saveJson(input, data);
    const second = await register(c.kase, input, 'goal');
    assert.equal(second.added_artifacts, 0);
    assert.equal(second.added_search_log, true);
    assert.equal(c.rows('artifact-register.csv').length, 1);
    assert.equal(c.rows('artifact-register.csv')[0].independence_group, 'REVIEWED-DOCUMENT');
    record._source.first_name = 'Исправленное имя';
    saveJson(input, data);
    assert.equal((await register(c.kase, input, 'goal')).added_artifacts, 1);
  });

  test('test_browser_index_text_uses_same_registers_without_inventing_parent_role', async (t) => {
    const c = registrationCase(t);
    const page = path.join(c.directory, 'browser.json');
    saveJson(page, {
      url: 'https://www.familysearch.org/en/search/record/results?q.surname=test',
      scope: { description: 'one observed result', page: 1 },
      rows: [{
        name: 'Иван Иванов', url: 'https://www.familysearch.org/ark:/61903/1:1:TEST-ROW',
        text: 'Иван Иванов. Parents: Мария Петрова, Пётр Иванов',
      }],
    });
    const result = browserImport([page, page], compilePatterns(null, ['Петрова']));
    assert.equal(result.candidates.length, 1);
    assert.equal(result.hits['Петрова'][0].pid, null);
    assert.equal(result.hits['Петрова'][0].principal, null);
    assert.equal(result.coverage.complete, false);
    const { record } = result.candidates[0];
    assert.ok(!('rels' in record));
    assert.ok(record.browser_text.includes('Мария Петрова'));
    assert.ok(!('facts' in record.persons.principal));
    const output = path.join(c.directory, 'browser-analysis.json');
    saveJson(output, result);
    const report = await register(c.kase, output, 'Найти родителей');
    assert.equal(report.added_artifacts, 1);
    assert.equal(report.result_status, 'partial');
    assert.deepEqual(c.rows('claims-register.csv'), []);
  });

  test('test_browser_import_rejects_foreign_urls_and_conflicting_rows', (t) => {
    const c = registrationCase(t);
    const page = path.join(c.directory, 'browser.json');
    const snapshot = {
      url: 'https://www.familysearch.org/en/search/record/results', scope: {},
      rows: [{ name: 'Иван Иванов', url: 'https://other.invalid/ark:/61903/1:1:TEST', text: 'Иван Иванов' }],
    };
    saveJson(page, snapshot);
    assert.throws(() => browserImport([page], []), SourceError);
    snapshot.rows[0].url = 'https://www.familysearch.org/ark:/61903/1:1:TEST';
    snapshot.rows.push({ ...snapshot.rows[0], text: 'Исправленная строка' });
    saveJson(page, snapshot);
    assert.throws(() => browserImport([page], []), SourceError);
  });
});

describe('HttpAndCliTests', () => {
  const respond = (text) => ({ read: () => Buffer.from(text) });

  test('test_cyrillic_search_and_page_context_reach_source_unchanged', async () => {
    // Живой GWAR отдавал ложный пустой ответ, пока не сохранили UTF-8 JSON и контекст /heroes/.
    const client = new SourceClient(gwar.BASE, { interval: 0, referer: gwar.BASE + '/heroes/' });
    let request;
    client.opener = { open: async (value) => { request = value; return respond('{"hits":{"total":0,"hits":[]}}'); } };
    await client.request('/gt_data/?builder=Heroes', { queryFields: { last_name: 'Иванов' } });
    assert.ok(request.data.includes(Buffer.from('Иванов', 'utf8')));
    assert.equal(request.headers.Referer, gwar.BASE + '/heroes/');
  });

  test('test_html_challenge_is_access_failure_even_with_http_200', async () => {
    const client = new SourceClient(gwar.BASE, { interval: 0 });
    let calls = 0;
    client.opener = { open: async () => { calls += 1; return respond('<html><div class="smartcaptcha">human verification</div></html>'); } };
    await assert.rejects(client.request('/test'), (error) => error instanceof SourceError && error.status === 403);
    assert.equal(calls, 1);
  });

  test('test_rate_limit_and_access_denials_are_not_retried_or_echoed', async () => {
    const client = new SourceClient(gwar.BASE, { interval: 0 });
    for (const status of [401, 403, 429]) {
      let calls = 0;
      client.opener = { open: async () => { calls += 1; throw new HttpError(status, 'synthetic-secret', {}); } };
      await assert.rejects(client.request('/test'), (error) => error instanceof SourceError && !error.message.includes('synthetic-secret'));
      assert.equal(calls, 1);
    }
  });

  test('test_cross_origin_redirect_never_forwards_session', () => {
    const request = { url: gwar.BASE + '/test', method: 'GET', headers: { Cookie: 'public-session=synthetic' } };
    assert.throws(() => redirectRequest(request, 302, 'https://other.invalid/test'), SourceError);
  });

  test('test_command_help_is_available', () => {
    for (const script of ['familysearch.mjs', 'gwar.mjs', 'register_search.mjs']) {
      const result = runScript(script, ['--help']);
      assert.equal(result.status, 0, result.stderr);
    }
  });

  test('test_outputs_cannot_be_inside_skill', () => {
    for (const file of [path.join(SCRIPTS, 'private.json'), path.dirname(SCRIPTS)]) {
      assert.throws(() => outsideSkill(file), SourceError);
    }
  });

  test('test_state_lock_excludes_another_writer', async (t) => {
    const file = path.join(tempDir(t), 'lock');
    await stateLock(file, async () => {
      await assert.rejects(stateLock(file, async () => assert.fail('concurrent writer')), SourceError);
    });
    assert.ok(!fs.existsSync(file));
  });
});

// --- Перенесено из 1.37–1.61.0: раздельные локаторы, ширина ID, хеш локальной копии ---
describe('RegistrationLocatorTests', () => {
  const sha = (content) => createHash('sha256').update(content).digest('hex');
  const splitColumns = (c) => {
    const register = c.file('artifact-register.csv');
    fs.writeFileSync(register, fs.readFileSync(register, 'utf8').replace('source_url_or_path', 'source_url,local_path'), 'utf8');
  };

  test('test_register_adapts_to_split_locator_columns', async (t) => {
    const c = registrationCase(t);
    splitColumns(c);
    const copy = c.file(path.join('sources', 'extract.txt'));
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, 'Иванов Пётр, мещанин\n', 'utf8');
    const data = c.manualInput({ items: [
      { id: 'page-1', source_title: 'Выписка', source_url: 'https://example.org/book', local_path: 'sources/extract.txt',
        names_as_written: 'Иванов Пётр', independence_group: 'book-1900', snapshot: { line: 'Иванов Пётр' } },
      { id: 'page-2', source_title: 'Заметка без ссылки', names_as_written: 'Иванова Анна', snapshot: { line: 'Иванова Анна' } }] });
    const report = await c.registerManual(data);
    assert.equal(report.added_artifacts, 2);
    const [artifact, note] = c.rows('artifact-register.csv');
    assert.equal(artifact.source_url, 'https://example.org/book');
    assert.equal(artifact.local_path, 'sources/extract.txt');
    assert.equal(artifact.independence_group, 'book-1900');
    assert.equal(artifact.sha256, sha(fs.readFileSync(copy)));
    assert.ok(!('source_url_or_path' in artifact));
    assert.equal(note.source_url, '');
    assert.ok(!path.isAbsolute(note.local_path));
    assert.equal(path.posix.dirname(note.local_path), 'sources/manual');
    assert.equal(note.sha256, sha(fs.readFileSync(c.file(note.local_path))));
    assert.ok(note.access_notes.includes(`snapshot=${note.local_path}; sha256_of=${note.local_path}`), note.access_notes);
    assert.equal((await c.registerManual(data)).added_artifacts, 0);
    const audit = runScript('audit_evidence.mjs', ['--case-dir', c.kase, '--json']);
    assert.equal(audit.status, 0, audit.stdout + audit.stderr);
  });

  test('test_next_id_keeps_case_number_width', () => {
    assert.equal(nextId([{ artifact_id: 'A-001' }, { artifact_id: 'A-242' }], 'artifact_id', 'A-'), 'A-243');
    assert.equal(nextId([], 'artifact_id', 'A-'), 'A-0001');
    assert.equal(nextId([{ artifact_id: 'A-999' }], 'artifact_id', 'A-'), 'A-1000');
    assert.equal(nextId([{ search_id: 'S-009' }], 'search_id', 'S-'), 'S-010');
  });

  test('test_split_register_classifies_combined_local_path_and_streams_hash', async (t) => {
    const c = registrationCase(t);
    splitColumns(c);
    const content = Buffer.from('synthetic local source\n'.repeat(100));
    fs.writeFileSync(c.file('extract.txt'), content);
    await c.registerManual(c.manualInput({ items: [{ id: 'local', source_title: 'Synthetic extract', source_url_or_path: 'extract.txt' }] }));
    const [row] = c.rows('artifact-register.csv');
    assert.equal(row.source_url, '');
    assert.equal(row.local_path, 'extract.txt');
    assert.equal(row.sha256, sha(content));
    assert.equal(row.directness, 'lead-only');
  });

  test('test_missing_local_copy_keeps_unknown_hash_without_parent_guess', async (t) => {
    const c = registrationCase(t);
    splitColumns(c);
    fs.writeFileSync(path.join(path.dirname(c.kase), 'missing.txt'), 'unrelated parent file', 'utf8');
    const item = { id: 'missing', source_title: 'Unavailable copy', source_url: 'https://example.org/book', local_path: 'missing.txt' };
    await c.registerManual(c.manualInput({ items: [item] }));
    const [row] = c.rows('artifact-register.csv');
    assert.equal(row.local_path, 'missing.txt');
    assert.equal(row.sha256, '');
    assert.ok(row.access_notes.includes('local_copy_hash=unavailable'));
    assert.ok(c.snapshots('manual').length > 0);
    assert.equal((await c.registerManual(c.manualInput({ items: [item] }))).added_artifacts, 0);
  });

  test('test_single_column_url_keeps_snapshot_hash', async (t) => {
    const c = registrationCase(t);
    fs.writeFileSync(c.file('extract.txt'), 'different from the snapshot', 'utf8');
    const item = { id: 'url', source_title: 'Source URL', source_url_or_path: 'https://example.org/book', local_path: 'extract.txt' };
    await c.registerManual(c.manualInput({ items: [item] }));
    const [row] = c.rows('artifact-register.csv');
    const [snapshot] = c.snapshots('manual');
    assert.equal(row.source_url_or_path, item.source_url_or_path);
    assert.equal(row.sha256, sha(fs.readFileSync(snapshot)));
    assert.ok(row.access_notes.includes('sha256_of=snapshot'));
  });

  test('test_single_column_local_path_hashes_the_recorded_copy', async (t) => {
    const c = registrationCase(t);
    // В Windows двоеточие в имени файла открывает альтернативный поток NTFS.
    const name = process.platform === 'win32' ? 'scan-page.txt' : 'scan:page.txt';
    const copy = c.file(name);
    fs.writeFileSync(copy, 'synthetic copy');
    for (const [index, locator] of [name, copy].entries()) {
      await c.registerManual(c.manualInput({ items: [{ id: `local-${index}`, source_title: 'Local source', source_url_or_path: locator }] }));
      const row = c.rows('artifact-register.csv').at(-1);
      assert.equal(row.source_url_or_path, locator);
      assert.equal(row.sha256, sha(fs.readFileSync(copy)));
    }
  });

  test('test_combined_locator_keeps_windows_and_colon_paths_local', () => {
    for (const locator of ['C:\\scans\\page.jpg', 'C:/scans/page.jpg', 'scan:page.jpg']) {
      assert.deepEqual(locatorValues({ source_url_or_path: locator }, 'snapshot.json', ['source_url', 'local_path']),
        { source_url: '', local_path: locator }, locator);
    }
    assert.equal(isUrlLocator('https://example.org/scan'), true);
    assert.deepEqual(locatorValues({ source_url: 'urn:synthetic:source' }, 'snapshot.json', ['source_url', 'local_path']),
      { source_url: 'urn:synthetic:source', local_path: '' });
  });

  test('test_explicit_source_url_remains_authoritative_for_hash', async (t) => {
    const c = registrationCase(t);
    const item = { id: 'explicit', source_title: 'Explicit URI', source_url: 'urn:synthetic:source' };
    await c.registerManual(c.manualInput({ items: [item] }));
    const [row] = c.rows('artifact-register.csv');
    const [snapshot] = c.snapshots('manual');
    assert.equal(row.source_url_or_path, item.source_url);
    assert.equal(row.sha256, sha(fs.readFileSync(snapshot)));
  });

  test('test_unresolved_home_keeps_local_copy_hash_unknown', (t) => {
    const c = registrationCase(t);
    assert.equal(localCopyHash(c.kase, '~unavailable/scan.jpg'), '');
  });
});
