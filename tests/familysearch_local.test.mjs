// Синтетические тесты локального анализа фрагментов и контрактов поиска GWAR.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { browserImport, compilePatterns } from '../scripts/familysearch.mjs';
import * as gwar from '../scripts/gwar.mjs';
import { readRegister, register, saveRegister } from '../scripts/register_search.mjs';
import { SourceClient, SourceError, readJson, saveJson } from '../scripts/research_common.mjs';
import { FakeClient, captureIo, initCase, runScript, sampleFragment, tempDir } from './helpers.mjs';

const IMAGE_URL = 'https://www.familysearch.org/ark:/61903/3:1:TEST-IMAGE';
const snapshot = (changes = {}) => ({
  url: IMAGE_URL, scope: { frame: 42, description: 'one relevant row' },
  captured_at: '2026-10-26T12:00:00Z', rows: [], ...changes,
});

function context(t) {
  const directory = tempDir(t);
  return { directory, fragment: path.join(directory, 'fragment.json') };
}

function forbidNetwork(t) {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('network request'); });
  t.mock.method(SourceClient.prototype, 'request', () => { throw new Error('network client'); });
}

test('test_targeted_fragment_matches_relatives_without_network_or_invented_ids', async (t) => {
  const { directory, fragment } = context(t);
  const row = {
    url: IMAGE_URL, observed_id: 'DGS:42:7', name: 'Иван Иванов',
    text: 'Primary Иван Иванов; Spouse Мария Петрова',
    people: [{ name: 'Иван Иванов', label: 'Primary' }, { name: 'Мария Петрова', label: 'Spouse' }],
  };
  saveJson(fragment, snapshot({ rows: [row] }));
  forbidNetwork(t);
  const result = browserImport([fragment, fragment], compilePatterns(null, ['Петрова']));
  assert.equal(result.coverage.observed_rows, 1);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.hits['Петрова'][0].pid, 'observed-2');
  assert.equal(result.hits['Петрова'][0].principal, false);
  const { record } = result.candidates[0];
  assert.deepEqual(record.raw.browser_row, row);
  assert.ok(!('rels' in record));
  const output = path.join(directory, 'analysis.json');
  saveJson(output, result);
  const kase = initCase(directory, 'Проверить запись');
  const names = ['person-register.csv', 'claims-register.csv', 'relationship-register.csv'];
  const protectedFiles = new Map(names.map((name) => [name, fs.readFileSync(path.join(kase, name))]));
  assert.equal((await register(kase, output, 'goal')).added_artifacts, 1);
  assert.equal((await register(kase, output, 'goal')).added_artifacts, 0);
  const [, rows] = readRegister(path.join(kase, 'artifact-register.csv'), 'artifact_id');
  const reference = JSON.parse(rows[0].archival_reference);
  assert.equal(reference.RID, '');
  assert.equal(reference.local_observation_id, 'browser-observation:DGS:42:7');
  assert.equal(rows[0].source_url_or_path, IMAGE_URL);
  assert.equal(rows[0].independence_group, '');
  for (const [name, content] of protectedFiles) assert.deepEqual(fs.readFileSync(path.join(kase, name)), content);
  const audit = runScript('audit_evidence.mjs', ['--case-dir', kase, '--json']);
  assert.equal(audit.status, 0, audit.stdout + audit.stderr);
  assert.deepEqual(JSON.parse(audit.stdout).errors, []);
});

test('test_empty_browser_fragment_keeps_unresolved_coverage', async (t) => {
  const { directory, fragment } = context(t);
  saveJson(fragment, snapshot());
  const result = browserImport([fragment], []);
  assert.deepEqual(result.coverage.unresolved_pages, [IMAGE_URL]);
  assert.deepEqual(result.coverage.not_indexed_pages, []);
  assert.equal(result.coverage.complete, false);
  const output = path.join(directory, 'analysis.json');
  saveJson(output, result);
  assert.equal((await register(initCase(directory), output, 'goal')).result_status, 'partial');
});

test('test_not_indexed_requires_explicit_source_evidence_and_is_not_book_coverage', (t) => {
  const { fragment } = context(t);
  saveJson(fragment, snapshot({ index_state: 'not-indexed' }));
  assert.throws(() => browserImport([fragment], []), SourceError);
  saveJson(fragment, snapshot({ index_state: 'not-indexed', state_evidence: 'This image has not been indexed.' }));
  const result = browserImport([fragment], []);
  assert.deepEqual(result.coverage.not_indexed_pages, [IMAGE_URL]);
  assert.equal(result.coverage.complete, false);
});

test('test_raw_empty_json_and_loading_rows_cannot_be_successful_observations', (t) => {
  const { fragment } = context(t);
  for (const value of [{}, snapshot({ loading: true, rows: [{ name: 'Иван', text: 'Иван' }] })]) {
    saveJson(fragment, value);
    assert.throws(() => browserImport([fragment], []), SourceError);
  }
  saveJson(fragment, snapshot({ loading: true }));
  assert.deepEqual(browserImport([fragment], []).coverage.unresolved_pages, [IMAGE_URL]);
});

test('test_unresolved_coverage_cannot_be_imported_as_not_found', async (t) => {
  const { directory } = context(t);
  const output = path.join(directory, 'analysis.json');
  saveJson(output, { source: 'familysearch', candidates: [], coverage: { complete: true, unresolved_pages: [IMAGE_URL] } });
  assert.equal((await register(initCase(directory), output, 'goal')).result_status, 'partial');
});

test('test_all_observed_names_and_text_are_searchable_locally', (t) => {
  const { fragment } = context(t);
  const value = sampleFragment();
  saveJson(fragment, value);
  const patterns = compilePatterns({ surnames: { latin: 'Sidorov', cyrillic: String.raw`\bПетрова\b` } });
  forbidNetwork(t);
  const result = browserImport([fragment], patterns);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.hits.latin[0].principal, false);
  assert.equal(result.hits.cyrillic[0].principal, false);
  assert.deepEqual(result.candidates[0].record.raw.browser_row, value.rows[0]);
});

test('test_minimal_fragment_searches_name_and_keeps_text_only_hits_unassigned', (t) => {
  const { fragment } = context(t);
  const row = {
    url: 'https://www.familysearch.org/ark:/61903/1:1:TEST-ROW',
    name: 'Иван Петров', text: 'Birth, 1900. Parent: Мария Сидорова.',
  };
  saveJson(fragment, snapshot({ rows: [row] }));
  const result = browserImport([fragment], compilePatterns(null, ['Петров', 'Сидорова']));
  assert.equal(result.candidates.length, 1);
  const principal = result.hits['Петров'][0];
  assert.equal(principal.pid, 'principal');
  assert.equal(principal.name, row.name);
  assert.equal(principal.principal, true);
  const textOnly = result.hits['Сидорова'][0];
  assert.equal(textOnly.pid, null);
  assert.equal(textOnly.principal, null);
  assert.equal(result.coverage.complete, false);
});

test('test_source_hash_describes_original_file_bytes', (t) => {
  const { fragment } = context(t);
  saveJson(fragment, sampleFragment());
  const result = browserImport([fragment], []);
  assert.deepEqual(result.inputs, [{
    path: fragment,
    sha256: createHash('sha256').update(fs.readFileSync(fragment)).digest('hex'),
  }]);
});

test('test_invalid_search_configuration_fails_before_analysis', () => {
  for (const config of [{ surnames: [] }, { surnames: { name: '[' } }, { unknown: true }]) {
    assert.throws(() => compilePatterns(config), SourceError);
  }
  assert.throws(() => compilePatterns(null, [String.raw`\p{L}`]), SourceError);
});

test('test_cli_writes_matches_with_partial_coverage', (t) => {
  const { directory, fragment } = context(t);
  saveJson(fragment, sampleFragment());
  const output = path.join(directory, 'analysis.json');
  const result = runScript('familysearch.mjs', ['browser-import', fragment, '--surnames', 'Sidorov', '--out', output]);
  assert.equal(result.status, 0, result.stderr);
  const data = readJson(output);
  assert.equal(data.candidates.length, 1);
  assert.equal(data.coverage.complete, false);
});

test('test_blocked_and_unresolved_pages_keep_distinct_states', (t) => {
  const { fragment } = context(t);
  saveJson(fragment, snapshot({ index_state: 'blocked', state_evidence: 'Access unavailable' }));
  const result = browserImport([fragment], []);
  assert.deepEqual(result.coverage.blocked_pages, [IMAGE_URL]);
  assert.deepEqual(result.coverage.unresolved_pages, []);
  assert.equal(result.coverage.complete, false);
});

const emptySearch = () => new FakeClient((p, body, asJson) => (asJson ? { hits: { total: 0, hits: [] } } : 'public page'));

test('test_volost_and_settlement_cli_use_distinct_source_fields', async (t) => {
  const directory = tempDir(t);
  const client = emptySearch();
  for (const [command, field, value] of [
    [['volost', '--volost', 'Условная волость'], 'birth_place_volost', 'Условная волость'],
    [['search', '--birth-place', 'Условное село'], 'birth_place', 'Условное село'],
  ]) {
    const output = path.join(directory, field + '.json');
    const code = await gwar.main([...command, '--gubernia', 'Условная губерния', '--out', output], { sourceClient: () => client });
    assert.equal(code, 0);
    const fields = client.calls.at(-1)[1].queryFields;
    assert.deepEqual(fields, { [field]: value, birth_place_gubernia: 'Условная губерния' });
    assert.deepEqual(readJson(output).query, fields);
  }
});

test('test_checkpoint_cannot_be_reused_for_a_different_query', async (t) => {
  const output = path.join(tempDir(t), 'checkpoint.json');
  const client = emptySearch();
  await gwar.collect(client, { birth_place: 'Условная', birth_place_gubernia: 'Губерния' }, Object.values(gwar.KINDS), 1000, output);
  const before = fs.readFileSync(output);
  const calls = client.calls.length;
  const code = await gwar.main(['volost', '--volost', 'Условная', '--gubernia', 'Губерния', '--out', output],
    { sourceClient: () => client, ...captureIo() });
  assert.equal(code, 1);
  assert.equal(client.calls.length, calls);
  assert.deepEqual(fs.readFileSync(output), before);
});

test('test_public_http_request_has_no_authorization_header', async () => {
  const client = new SourceClient(gwar.BASE, { interval: 0 });
  let request;
  client.opener = { open: async (value) => { request = value; return { read: () => Buffer.from('{}') }; } };
  await client.request('/test');
  assert.equal(request.headers.Authorization, undefined);
  assert.equal(request.headers.Cookie, undefined);
});

// --- Субъект записи, несколько расположений одной строки и обогащение ссылок (upstream 1.80) ---

const locationsOf = (...pages) => pages.map((page) => ({ page_url: page.url, image_url: page.rows[0].image_url ?? '', scope: page.scope }));

test('test_record_ark_belongs_to_the_row_subject', (t) => {
  const { fragment } = context(t);
  const mother = { name: 'Mira Other', label: 'Mother' };
  const child = { name: 'Anna Example', label: 'Primary' };
  const namesake = { name: child.name, label: 'Witness' };
  for (const [people, expected] of [[[mother], 'principal'], [[mother, child], 'observed-2'], [[namesake], 'principal'],
    [[namesake, child], 'observed-2'], [[mother, { name: child.name }], 'observed-2']]) {
    const row = { name: child.name, url: 'https://www.familysearch.org/ark:/61903/1:1:TEST-ROW', text: 'Baptism', people };
    saveJson(fragment, snapshot({ rows: [row] }));
    const result = browserImport([fragment], compilePatterns(null, ['Example']));
    assert.deepEqual((result.hits.Example ?? []).filter((hit) => hit.principal).map((hit) => hit.pid), [expected], JSON.stringify(people));
    const { persons } = result.candidates[0].record;
    assert.deepEqual(Object.entries(persons).filter(([, person]) => person.ark === 'TEST-ROW').map(([pid]) => pid), [expected]);
    assert.deepEqual(Object.entries(persons).filter(([pid]) => pid.startsWith('observed-')).map(([, person]) => [person.name, person.indexed_label]),
      people.map((person) => [person.name, person.label ?? '']));
    assert.equal(Object.keys(persons).length, people.length + (expected === 'principal' ? 1 : 0));
  }
});

test('test_registration_keeps_search_and_image_locations_for_one_row', async (t) => {
  const { directory, fragment } = context(t);
  const search = sampleFragment();
  const image = snapshot({ rows: [{ ...search.rows[0], image_url: IMAGE_URL }] });
  const imageFile = path.join(directory, 'image.json');
  saveJson(fragment, search);
  saveJson(imageFile, image);
  const result = browserImport([fragment, imageFile, imageFile], compilePatterns(null, ['Sidorov']));
  assert.equal(result.hits.Sidorov.length, 1);
  assert.equal(browserImport([imageFile, fragment], []).candidates.length, 1);
  const output = path.join(directory, 'analysis.json');
  saveJson(output, result);
  const kase = initCase(directory, 'Проверить запись');
  assert.equal((await register(kase, output, 'goal')).added_artifacts, 1);
  const [, rows] = readRegister(path.join(kase, 'artifact-register.csv'), 'artifact_id');
  assert.deepEqual(JSON.parse(rows[0].archival_reference).locations, locationsOf(search, image));
});

test('test_later_import_enriches_only_generated_citations_and_is_idempotent', async (t) => {
  const { directory, fragment } = context(t);
  const search = sampleFragment();
  const image = snapshot({ rows: [{ ...search.rows[0], image_url: IMAGE_URL }] });
  const imageFile = path.join(directory, 'image.json');
  const output = path.join(directory, 'analysis.json');
  saveJson(fragment, search);
  saveJson(imageFile, image);
  const patterns = compilePatterns(null, ['Sidorov']);
  saveJson(output, browserImport([fragment], patterns));
  const kase = initCase(directory, 'Проверить запись');
  assert.equal((await register(kase, output, 'goal')).added_artifacts, 1);
  const file = path.join(kase, 'artifact-register.csv');
  let [fields, rows] = readRegister(file, 'artifact_id');
  assert.ok(fields.includes('source_url_or_path'));
  Object.assign(rows[0], { status: 'single-source', directness: 'direct', originality: 'image-of-original',
    independence_group: 'reviewed-source', provenance_level: 'reviewed' });
  saveRegister(file, fields, rows);
  const without = (row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'archival_reference'));
  const protectedRow = without(rows[0]);
  const folder = path.join(kase, 'sources', 'familysearch');
  const snapshotFile = path.join(folder, fs.readdirSync(folder).find((name) => name.endsWith('.json')));
  const sourceBytes = fs.readFileSync(snapshotFile);

  saveJson(output, browserImport([imageFile], patterns));
  assert.equal((await register(kase, output, 'goal')).added_artifacts, 0);
  [, rows] = readRegister(file, 'artifact_id');
  assert.equal(rows.length, 1);
  assert.deepEqual(without(rows[0]), protectedRow);
  assert.deepEqual(JSON.parse(rows[0].archival_reference).locations, locationsOf(search, image));
  assert.deepEqual(fs.readFileSync(snapshotFile), sourceBytes);
  const enriched = rows[0].archival_reference;
  assert.equal((await register(kase, output, 'goal')).added_artifacts, 0);
  [, rows] = readRegister(file, 'artifact_id');
  assert.equal(rows[0].archival_reference, enriched);

  saveJson(output, browserImport([fragment], patterns));
  const annotated = JSON.parse(enriched);
  annotated.locations[0].annotation = 'page checked by hand';
  for (const manual of [JSON.stringify(annotated), '{"RID": "TEST-ROW", "locations": [{"image_url": {"note": "keep"}}]}',
    'Manual archival citation', '{"custom": "legacy citation"}', '{"RID": "TEST-ROW", "locations": [], "annotation": "keep"}']) {
    rows[0].archival_reference = manual;
    saveRegister(file, fields, rows);
    assert.equal((await register(kase, output, 'goal')).added_artifacts, 0, manual);
    [, rows] = readRegister(file, 'artifact_id');
    assert.equal(rows[0].archival_reference, manual);
    assert.deepEqual(fs.readFileSync(snapshotFile), sourceBytes);
  }

  search.rows[0].text += ' Revised source text.';
  saveJson(fragment, search);
  saveJson(output, browserImport([fragment], patterns));
  assert.equal((await register(kase, output, 'goal')).added_artifacts, 1);
  const [, versions] = readRegister(file, 'artifact_id');
  assert.equal(versions.length, 2);
  assert.deepEqual(versions[0], rows[0]);
  assert.deepEqual(fs.readFileSync(snapshotFile), sourceBytes);
});

test('test_missing_image_locator_does_not_hide_conflicting_images', async (t) => {
  const { directory, fragment } = context(t);
  const search = sampleFragment();
  saveJson(fragment, search);
  const files = [1, 2].map((number) => {
    const file = path.join(directory, `image${number}.json`);
    saveJson(file, snapshot({ rows: [{ ...search.rows[0], image_url: IMAGE_URL + number }] }));
    return file;
  });
  for (const group of [[fragment, ...files], [files[0], fragment, files[1]]]) assert.throws(() => browserImport(group, []), SourceError);
  const output = path.join(directory, 'analysis.json');
  for (const [order, expected] of [[[0, null, 1], [1, 1, 2]], [[null, 0, 1], [1, 1, 2]], [[0, 1, null], [1, 2, 3]], [[1, 0, null], [1, 2, 3]]]) {
    const kase = path.join(directory, JSON.stringify(order).replace(/[^\w]/g, '_'));
    const init = runScript('init_case.mjs', ['--case-dir', kase, '--research-question', 'Проверить запись']);
    assert.equal(init.status, 0, init.stderr);
    for (const [step, index] of order.entries()) {
      saveJson(output, browserImport([index === null ? fragment : files[index]], []));
      assert.deepEqual((await register(kase, output, 'goal')).artifact_ids, [`A-${String(expected[step]).padStart(4, '0')}`], JSON.stringify(order));
    }
  }
});
