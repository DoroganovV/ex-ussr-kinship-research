// Перенос новых тестов test_source_search.py (upstream 1.80): поиск документов GWAR, коды выхода,
// переиндексация документов, локатор снимка и транспорт HTTP-клиента.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { browserImport, compilePatterns } from '../scripts/familysearch.mjs';
import * as gwar from '../scripts/gwar.mjs';
import { sha256File } from '../scripts/hash_artifact.mjs';
import { dictReader, writeCsv } from '../scripts/py_compat.mjs';
import * as registerSearch from '../scripts/register_search.mjs';
import {
  HttpError, MAX_RESPONSE_BYTES, NetworkError, SourceClient, SourceError, clientHooks, readJson, saveJson,
} from '../scripts/research_common.mjs';
import { CliExit } from '../scripts/cli.mjs';
import { FakeClient, captureIo, hit, initCase, runScript, sampleFragment, tempDir } from './helpers.mjs';

const TLS_FAILURE = 'Сетевая ошибка или ошибка TLS; проверьте доступ к источнику.';
const rowsOf = (file) => dictReader(fs.readFileSync(file, 'utf8')).rows.map((entry) => entry.row);
const snapshotOf = (row) => row.access_notes.split('snapshot=')[1].split(';')[0];
const mustNotConnect = () => assert.fail('must fail before client');

// Паузы клиента не ждут реального времени; записываются для проверок.
let slept = [];
const realSleep = clientHooks.sleep;
before(() => { clientHooks.sleep = async (seconds) => { slept.push(seconds); }; });
after(() => { clientHooks.sleep = realSleep; });

async function gwarMain(argv, client) {
  const io = captureIo();
  let code;
  try {
    code = await gwar.main(argv, { ...io, sourceClient: typeof client === 'function' ? client : () => client });
  } catch (error) {
    if (!(error instanceof CliExit)) throw error;
    code = error.code;
  }
  return { code, err: io.err };
}

describe('GwarDocumentsTests', () => {
  test('test_blank_query_values_are_rejected_before_any_request', async (t) => {
    const directory = tempDir(t);
    for (const argv of [['documents', '--query', '  ', '--out', path.join(directory, 'docs.json')],
      ['documents', '--query', ' ', '--fond', '\t', '--out', path.join(directory, 'docs.json')],
      ['search', '--surname', ' ', '--out', path.join(directory, 'people.json')]]) {
      assert.equal((await gwarMain(argv, mustNotConnect)).code, 1, JSON.stringify(argv));
    }
    const client = new FakeClient((requestPath, body, asJson) => (asJson ? { hits: { total: 0, hits: [] } } : 'public page'));
    const result = await gwarMain(['documents', '--query', '  Условный приказ ', '--fond', ' ', '--out', path.join(directory, 'docs.json')], client);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(client.calls.at(-1)[1].queryFields, { document_name: 'Условный приказ' });
  });

  test('test_documents_cli_queries_documents_builder_and_registers', async (t) => {
    const directory = tempDir(t);
    const docHit = {
      _index: 'gwar_document_2023_08_16', _type: 'document', _id: '51538784',
      _source: {
        document_name: 'Реляция о бое 2-й Гренадерской дивизии под Тарнавкой 24-27 августа 1914 года', document_type: 'Реляции',
        document_number: null, document_author: '2-я гренадерская дивизия', archive: 'Российский Государственный Военно-исторический архив',
        fund_num: '2325', inventory_num: '2', deal_num: '334', document_date: '1914-08-27', document_date_from: '1914-08-27', document_date_to: '1914-08-27',
      },
    };
    const client = new FakeClient((requestPath, body, asJson) => (asJson ? { hits: { total: 1, hits: [docHit] } } : 'public page'));
    const out = path.join(directory, 'docs.json');
    const referers = [];
    const result = await gwarMain(['documents', '--query', 'Реляция о бое 2-й Гренадерской дивизии под Тарнавкой',
      '--fond', '2325', '--opis', '2', '--delo', '334', '--out', out], (referer) => { referers.push(referer); return client; });
    assert.equal(result.code, 0, result.err);
    assert.equal(referers.at(-1), '/documents/');
    assert.deepEqual(client.calls[0], ['/documents/', null, false]);
    const [requestPath, body] = client.calls.at(-1);
    assert.equal(requestPath, '/gt_data/?builder=Documents');
    assert.equal(body.builderType, 'Documents');
    assert.deepEqual(body.indices, ['gwar_document']);
    assert.deepEqual(body.entities, ['document']);
    assert.deepEqual(body.queryFields, { document_name: 'Реляция о бое 2-й Гренадерской дивизии под Тарнавкой', fund: '2325', opis: '2', box: '334' });
    const saved = readJson(out);
    assert.equal(saved.builder, 'Documents');
    const items = registerSearch.gwarItems(saved);
    assert.equal(items.length, 1);
    const [item] = items;
    assert.equal(item.source_title, 'GWAR — Реляция о бое 2-й Гренадерской дивизии под Тарнавкой 24-27 августа 1914 года');
    assert.equal(item.source_url_or_path, 'https://gwar.mil.ru/documents/view/?id=51538784');
    assert.equal(item.repository_or_archive, 'GWAR; Российский Государственный Военно-исторический архив');
    assert.equal(item.record_date, '1914-08-27');
    for (const part of ['2325', '334', 'Реляции']) assert.ok(item.archival_reference.includes(part), part);
    assert.throws(() => gwar.places([[out, saved]]), SourceError);
    assert.throws(() => gwar.surnames([[out, saved]]), SourceError);
    const { builder, ...stripped } = saved;
    assert.equal(builder, 'Documents');
    assert.throws(() => gwar.places([[out, stripped]]), SourceError);
    const missingParent = path.join(directory, 'no-parent');
    assert.equal((await gwarMain(['documents', '--out', path.join(missingParent, 'empty.json')], mustNotConnect)).code, 1);
    assert.ok(!fs.existsSync(missingParent));

    assert.equal((await gwarMain(['documents', '--text', 'Условный приказ', '--out', path.join(directory, 'docs-alias.json')], client)).code, 0);
    assert.deepEqual(client.calls.at(-1)[1].queryFields, { document_name: 'Условный приказ' });

    const fallbackDoc = { _index: 'gwar_document_2023_08_16', _type: 'document', _id: 'doc-77002',
      _source: { document_date: null, document_date_from: '1916-01-10', document_date_to: '1916-01-20', fund_num: '716' } };
    const [fallback] = registerSearch.gwarItems({ hits: [fallbackDoc], captured_at: '2026-12-08T00:00:00+00:00' });
    assert.equal(fallback.source_title, 'GWAR — doc-77002');
    assert.equal(fallback.source_url_or_path, 'https://gwar.mil.ru/documents/');
    assert.equal(fallback.repository_or_archive, 'GWAR; архив оригинала уточнить');
    assert.equal(fallback.record_date, '1916-01-10..1916-01-20');
    assert.ok(fallback.archival_reference.includes('716'));

    const kase = initCase(directory, 'Найти документ условного полка');
    const registered = await registerSearch.register(kase, out, 'Проверить документы полка');
    assert.equal(registered.added_artifacts, 1);
    assert.deepEqual([registered.claims_created, registered.persons_created, registered.relationships_created], [0, 0, 0]);
    assert.equal((await registerSearch.register(kase, out, 'Повторный импорт')).added_artifacts, 0);
    const artifacts = rowsOf(path.join(kase, 'artifact-register.csv'));
    assert.equal(artifacts.length, 1);
    assert.deepEqual([artifacts[0].originality, artifacts[0].directness, artifacts[0].status], ['index', 'lead-only', 'lead-only']);
    assert.deepEqual(rowsOf(path.join(kase, 'claims-register.csv')), []);
    const audit = runScript('audit_evidence.mjs', ['--case-dir', kase, '--verify-local-files']);
    assert.equal(audit.status, 0, audit.stdout + audit.stderr);
  });

  test('test_documents_checkpoint_resumes_and_rejects_builder_mismatch', async (t) => {
    const makeDoc = (number) => ({ _index: 'gwar_document_2023_08_16', _type: 'document', _id: String(number),
      _source: { document_name: `Документ ${number}`, fund_num: '2325' } });
    const client = new FakeClient((requestPath, body, asJson) => {
      if (!asJson) return 'public page';
      const hits = [];
      for (let i = body.from; i < Math.min(2, body.from + body.size); i += 1) hits.push(makeDoc(i));
      return { hits: { total: 2, hits } };
    });
    const checkpoint = path.join(tempDir(t), 'docs.json');
    const first = await gwar.collect(client, { fund: '2325' }, ['document'], 1, checkpoint, { builder: 'Documents' });
    assert.equal(first.coverage.complete, false);
    const second = await gwar.collect(client, { fund: '2325' }, ['document'], 2, checkpoint, { builder: 'Documents' });
    assert.equal(second.coverage.complete, true);
    assert.equal(second.hits.length, 2);
    await assert.rejects(gwar.collect(client, { fund: '2325' }, ['document'], 2, checkpoint, { builder: 'Heroes' }), SourceError);
  });

  test('test_blank_volost_and_legacy_checkpoint_resume', async (t) => {
    const directory = tempDir(t);
    assert.equal((await gwarMain(['volost', '--volost', ' ', '--gubernia', 'Условная', '--out', path.join(directory, 'v.json')], mustNotConnect)).code, 1);
    const client = new FakeClient((requestPath, body, asJson) => {
      if (!asJson) return 'public page';
      const hits = [];
      for (let i = body.from; i < Math.min(2, body.from + body.size); i += 1) {
        hits.push({ _index: 'gwar_document_2023_08_16', _type: 'document', _id: String(i), _source: { document_name: `Приказ ${i}` } });
      }
      return { hits: { total: 2, hits } };
    });
    const checkpoint = path.join(directory, 'docs.json');
    // Контрольная точка прежней версии с необрезанным значением.
    await gwar.collect(client, { document_name: ' Приказ ' }, ['document'], 1, checkpoint, { builder: 'Documents' });
    const resumed = await gwarMain(['documents', '--query', ' Приказ ', '--max-records', '2', '--out', checkpoint], client);
    assert.equal(resumed.code, 0, resumed.err);
    const saved = readJson(checkpoint);
    assert.equal(saved.coverage.complete, true);
    assert.deepEqual(saved.query, { document_name: ' Приказ ' });
    assert.deepEqual(client.calls.at(-1)[1].queryFields, { document_name: ' Приказ ' });
    assert.equal((await gwarMain(['documents', '--query', 'Другой', '--out', checkpoint], client)).code, 1);
  });

  test('test_exit_codes_separate_complete_partial_and_failed_runs', async (t) => {
    const pagesOf = (total, failFrom = null) => (requestPath, body, asJson) => {
      if (!asJson) return 'public page';
      if (failFrom !== null && body.from >= failFrom) throw new SourceError(TLS_FAILURE);
      const hits = [];
      for (let i = body.from; i < Math.min(total, body.from + 2); i += 1) hits.push(hit(i));
      return { hits: { total, hits } };
    };
    const tlsFailure = () => { throw new SourceError(TLS_FAILURE); };
    for (const [name, handler, limit, expected] of [['complete', pagesOf(2), '5', 0], ['limit', pagesOf(3), '2', 3],
      ['later-page-failed', pagesOf(4, 2), '5', 3], ['tls', tlsFailure, '5', 1]]) {
      const out = path.join(tempDir(t), 'gwar.json');
      const result = await gwarMain(['search', '--surname', 'Иванов', '--max-records', limit, '--out', out], new FakeClient(handler));
      assert.equal(result.code, expected, name);
      assert.ok(fs.existsSync(out), name);
      if (expected === 1) assert.ok(result.err.includes('TLS'), result.err);
    }
    const out = path.join(tempDir(t), 'pages.json');
    const partial = new FakeClient((requestPath, body, asJson) => (asJson ? { hits: { total: 2, hits: [hit(1)] } } : 'page'));
    assert.equal((await gwarMain(['page', '--pages', '1', '--out', out], partial)).code, 3);
    assert.equal((await gwarMain(['page', '--pages', '1', '--out', out], new FakeClient(tlsFailure))).code, 1);
    assert.equal((await gwarMain(['search'], mustNotConnect)).code, 2);
  });
});

describe('ReindexedDocumentTests', () => {
  const capture = (file, value, fund) => saveJson(file, { source: 'gwar', builder: 'Documents', captured_at: '2026-12-10T00:00:00+00:00',
    hits: [value], coverage: { complete: true }, query: { fund } });
  const rewrite = (kase, rows) => {
    const fields = Object.keys(rows[0]);
    fs.writeFileSync(path.join(kase, 'artifact-register.csv'), '\ufeff' + writeCsv(fields, rows), 'utf8');
  };

  test('test_reindexed_document_lookup_rejects_unsafe_or_ambiguous_snapshots', async (t) => {
    const directory = tempDir(t);
    const doc = (index) => ({ _index: index, _type: 'document', _id: '990002', _source: { document_name: 'Условная ведомость', fund_num: '9998' } });
    const [first, second, third] = ['a.json', 'b.json', 'c.json'].map((name) => path.join(directory, name));
    capture(first, doc('gwar_document_2023_08_16'), '9998');
    capture(second, doc('gwar_document_2025_02_01'), '9998');
    capture(third, doc('gwar_document_2027_01_05'), '9998');
    for (const label of ['outside', 'edited', 'different_record', 'ambiguous']) {
      const kase = path.join(directory, label);
      const init = runScript('init_case.mjs', ['--case-dir', kase, '--research-question', 'Найти условную ведомость']);
      assert.equal(init.status, 0, init.stderr);
      const register = path.join(kase, 'artifact-register.csv');
      await registerSearch.register(kase, first, 'Первый импорт');
      if (label === 'outside') {
        const [row] = rowsOf(register);
        const stored = snapshotOf(row);
        const copy = path.join(directory, `${label}-outside.json`);
        fs.copyFileSync(path.join(kase, stored), copy);
        row.access_notes = row.access_notes.replace('snapshot=' + stored, 'snapshot=../' + path.basename(copy));
        rewrite(kase, [row]);
      } else if (label === 'edited') {
        const stored = path.join(kase, snapshotOf(rowsOf(register)[0]));
        fs.appendFileSync(stored, '\n', 'utf8');
      } else if (label === 'different_record') {
        const [row] = rowsOf(register);
        const stored = path.join(kase, snapshotOf(row));
        const snapshot = readJson(stored);
        snapshot.record._id = '990003';
        snapshot.source_record_id = gwar.hitKey(snapshot.record);
        saveJson(stored, snapshot);
        row.sha256 = sha256File(stored);
        rewrite(kase, [row]);
      } else {
        // Два прежних артефакта одного документа, зарегистрированные до появления этой проверки.
        const real = registerSearch.hooks.previousGwarDocument;
        registerSearch.hooks.previousGwarDocument = () => [];
        try {
          await registerSearch.register(kase, second, 'Второй импорт без проверки');
        } finally {
          registerSearch.hooks.previousGwarDocument = real;
        }
      }
      const result = await registerSearch.register(kase, third, 'После переиндексации');
      assert.equal(result.added_artifacts, 1, label);
      if (label === 'ambiguous') {
        const newest = rowsOf(register).at(-1);
        assert.ok(newest.reliability_notes.includes('A-0001, A-0002'), newest.reliability_notes);
        assert.ok(newest.reliability_notes.includes('not merged automatically'), newest.reliability_notes);
      }
    }
  });

  test('test_reindexed_document_reuses_artifact_only_for_same_content', async (t) => {
    const directory = tempDir(t);
    const doc = (index, name = 'Условный приказ по полку') => ({ _index: index, _type: 'document', _id: '990001',
      _source: { document_name: name, fund_num: '9999', deal_num: '1' } });
    const kase = initCase(directory, 'Найти условный приказ');
    const [first, moved, edited] = ['a.json', 'b.json', 'c.json'].map((name) => path.join(directory, name));
    capture(first, doc('gwar_document_2023_08_16'), '9999');
    capture(moved, doc('gwar_document_2027_01_05'), '9999');
    capture(edited, doc('gwar_document_2027_01_05', 'Условный приказ по полку, исправленный'), '9999');
    const original = await registerSearch.register(kase, first, 'Первый импорт');
    assert.equal(original.added_artifacts, 1);
    const again = await registerSearch.register(kase, moved, 'После переиндексации');
    assert.deepEqual([again.added_artifacts, again.artifact_ids], [0, original.artifact_ids]);
    const register = path.join(kase, 'artifact-register.csv');
    const reused = rowsOf(register);
    assert.equal(reused.length, 1);
    assert.ok(reused[0].access_notes.includes('reindexed_as=gwar_document_2027_01_05|document|990001'), reused[0].access_notes);
    fs.unlinkSync(path.join(kase, snapshotOf(reused[0])));
    const rerun = await registerSearch.register(kase, moved, 'Повтор по ключу');
    assert.deepEqual([rerun.added_artifacts, rerun.artifact_ids], [0, original.artifact_ids]);
    assert.equal((await registerSearch.register(kase, edited, 'Изменённое описание')).added_artifacts, 1);
    assert.equal(rowsOf(register).length, 2);
  });
});

describe('RegistrationOutputTests', () => {
  const caseFor = (t) => {
    const directory = tempDir(t);
    return { directory, kase: initCase(directory, 'Кто родители условного человека?') };
  };

  test('test_snapshot_locator_is_relative_and_verified_by_audit', async (t) => {
    const { directory, kase } = caseFor(t);
    const source = path.join(directory, 'fragment.json');
    saveJson(source, sampleFragment());
    const result = browserImport([source], compilePatterns(null, ['Петрова']));
    result.candidates[0].record.browser_url = '';
    result.candidates[0].record.persons = { p1: { name: 'Анна Петрова', principal: true } };
    const input = path.join(directory, 'analysis.json');
    saveJson(input, result);
    await registerSearch.register(kase, input, 'goal');
    const [row] = rowsOf(path.join(kase, 'artifact-register.csv'));
    const locator = row.source_url_or_path;
    assert.ok(!path.isAbsolute(locator), locator);
    assert.equal(path.posix.dirname(locator), 'sources/familysearch');
    assert.ok(!locator.includes('\\'), locator); // прямые слеши на любой ОС: дело переносимо
    assert.ok(row.access_notes.includes(`snapshot=${locator}; sha256_of=${locator}`), row.access_notes);
    const audit = () => JSON.parse(runScript('audit_evidence.mjs', ['--case-dir', kase, '--json', '--verify-local-files'], { cwd: directory }).stdout);
    assert.equal(audit().summary.local_files.matched, 1);
    fs.writeFileSync(path.join(kase, locator), '{}\n', 'utf8');
    assert.equal(audit().summary.local_files.mismatched, 1);
  });

  test('test_malformed_search_output_fails_without_traceback', (t) => {
    const { directory, kase } = caseFor(t);
    const person = { name: 'Анна', principal: true };
    const fsInput = (candidate) => ({ source: 'familysearch', coverage: { complete: true }, candidates: [candidate] });
    const fsRecord = (changes) => fsInput({ rid: 'R1', record: { persons: { p1: person }, ...changes } });
    const cases = {
      'top-level array': [{ source: 'gwar', hits: [] }],
      'candidate not object': fsInput('x'),
      'candidate without rid': fsInput({ record: { persons: { p1: person } } }),
      'rid not text': fsInput({ rid: ['R1'], record: { persons: { p1: person } } }),
      'person not object': fsRecord({ persons: { p1: 'Анна' } }),
      'persons value list': fsRecord({ persons: { p1: ['Анна'] } }),
      'ark not text': fsRecord({ persons: { p1: { ...person, ark: 5 } } }),
      'names not list': fsRecord({ persons: { p1: { ...person, names: 'Анна' } } }),
      'browser_url not text': fsRecord({ browser_url: 5 }),
      'locations not list': fsInput({ rid: 'R1', record: { persons: { p1: person } }, locations: 'x' }),
      'hit not object': { source: 'gwar', coverage: { complete: true }, hits: ['x'] },
      'hit without _id': { source: 'gwar', coverage: { complete: true }, hits: [{ _source: {} }] },
      'gwar captured_at not text': { source: 'gwar', coverage: { complete: true }, captured_at: 5, hits: [{ _id: '1', _source: {} }] },
    };
    const input = path.join(directory, 'bad.json');
    for (const [label, data] of Object.entries(cases)) {
      saveJson(input, data);
      const proc = runScript('register_search.mjs', ['--case-dir', kase, '--input', input, '--research-goal', 'goal']);
      assert.equal(proc.status, 1, label);
      assert.ok(proc.stderr.startsWith('Ошибка: '), `${label}: ${proc.stderr}`);
      assert.ok(!proc.stderr.includes('    at '), `${label}: ${proc.stderr}`);
    }
    assert.deepEqual(rowsOf(path.join(kase, 'artifact-register.csv')), []);
    assert.deepEqual(rowsOf(path.join(kase, 'search-log.csv')), []);
  });
});

describe('ClientTransportTests', () => {
  const respond = (data, status = 200) => ({ status, read: () => (Buffer.isBuffer(data) ? data : Buffer.from(data)) });
  const clientWith = (open) => {
    const client = new SourceClient(gwar.BASE, { interval: 0 });
    let calls = 0;
    client.opener = { open: async (request) => { calls += 1; return open(request, calls); } };
    return { client, calls: () => calls };
  };
  const outcome = async (open, asJson = true) => {
    slept = [];
    const { client, calls } = clientWith(open);
    try {
      return { value: await client.request('/test', null, asJson), calls: calls() };
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      return { error, calls: calls() };
    }
  };

  test('test_transport_failures_give_clear_errors', async () => {
    let result = await outcome(() => { throw new NetworkError('incomplete read'); });
    assert.ok(result.error instanceof SourceError);
    assert.equal(result.calls, 3);
    result = await outcome((request, call) => { if (call === 1) throw new NetworkError('incomplete read'); return respond('{"ok": 1}'); });
    assert.deepEqual([result.value, result.calls], [{ ok: 1 }, 2]);
    result = await outcome(() => respond(Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x20, 0x22, 0xff, 0x22, 0x7d])));
    assert.ok(result.error.message.includes('UTF-8'), result.error.message);
    assert.equal(result.calls, 1);
    result = await outcome(() => { throw new NetworkError('certificate verify failed', { certificate: true }); });
    assert.ok(result.error.message.includes('Сертификат TLS'), result.error.message);
    assert.equal(result.calls, 1);
    result = await outcome(() => respond(Buffer.alloc(MAX_RESPONSE_BYTES + 1, 0x61)));
    assert.ok(result.error.message.includes('МБ'), result.error.message);
  });

  test('test_short_retry_after_waits_once_and_long_or_429_stops', async () => {
    const busy = (seconds, status = 503) => new HttpError(status, 'busy', { 'retry-after': seconds });
    let result = await outcome((request, call) => { if (call === 1) throw busy('5'); return respond('{"ok": 1}'); });
    assert.deepEqual(result.value, { ok: 1 });
    assert.equal(result.calls, 2);
    assert.ok(slept.includes(5), JSON.stringify(slept));
    for (const [errors, calls] of [[[busy('5'), busy('5')], 2], [[busy('600')], 1], [[busy('Wed, 21 Oct 2026 07:28:00 GMT')], 1], [[busy('5', 429)], 1]]) {
      result = await outcome((request, call) => { throw errors[call - 1] ?? new Error('unexpected request'); });
      assert.ok(result.error instanceof SourceError, JSON.stringify(errors.map((error) => error.headers)));
      assert.equal(result.calls, calls);
    }
  });

  test('test_empty_http_200_json_response_retries_while_non_json_stops', async () => {
    let result = await outcome(() => respond('  \n'));
    assert.equal(result.calls, 3);
    assert.equal(result.error.retryable, true);
    result = await outcome((request, call) => respond(call === 1 ? '' : '{"ok": 1}'));
    assert.deepEqual([result.value, result.calls], [{ ok: 1 }, 2]);
    result = await outcome(() => respond('', 204));
    assert.ok(result.error instanceof SourceError);
    assert.equal(result.calls, 1);
    result = await outcome(() => respond('plain text error'));
    assert.equal(result.calls, 1);
    assert.equal(result.error.retryable, false);
    result = await outcome(() => respond(''), false);
    assert.deepEqual([result.value, result.calls], ['', 1]);
    for (const payload of ['<html>login</html>', '<div class="smartcaptcha"></div>']) {
      result = await outcome(() => respond(payload));
      assert.equal(result.calls, 1, payload);
      assert.equal(result.error.status, 403, payload);
      assert.equal(result.error.retryable, false, payload);
    }
  });

  test('test_truncated_declared_body_is_not_accepted_as_valid_json', async () => {
    // Настоящий сокет: сервер объявляет Content-Length больше отправленного тела и закрывает соединение.
    const replies = [];
    const server = net.createServer((socket) => {
      socket.once('data', () => {
        const [body, length] = replies.shift() ?? ['{}', 10];
        socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n${body}`);
      });
    });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      slept = [];
      let client = new SourceClient(base, { interval: 0 });
      replies.push(['{}', 10], ['{}', 10], ['{}', 10]);
      await assert.rejects(client.request('/test'), SourceError);
      assert.equal(replies.length, 0);
      client = new SourceClient(base, { interval: 0 });
      replies.push(['{}', 10], ['{"ok": 1}', 9]);
      assert.deepEqual(await client.request('/test'), { ok: 1 });
      assert.equal(replies.length, 0);
    } finally {
      server.close();
    }
  });
});
