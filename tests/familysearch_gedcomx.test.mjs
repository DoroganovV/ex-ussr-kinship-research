// Перенос test_familysearch_gedcomx.py: записи FamilySearch в GedcomX JSON — идентификаторы, роли и факты как наблюдались.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { browserImport } from '../scripts/familysearch_browser.mjs';
import { compilePatterns } from '../scripts/familysearch.mjs';
import { gedcomxImport } from '../scripts/familysearch_gedcomx.mjs';
import { fsItems, readRegister, register, sameRecordNote, saveRegister } from '../scripts/register_search.mjs';
import { SourceError } from '../scripts/research_common.mjs';
import { ROOT, initCase, runScript, tempDir } from './helpers.mjs';

process.env.KINSHIP_LANG = 'en'; // Проверки цитируют английские сообщения.
const SITE = 'https://www.familysearch.org/ark:/61903/';
const FIXTURES = path.join(ROOT, 'tests', 'fixtures', 'gedcomx');
const ENV = { KINSHIP_LANG: 'en', ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };

const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
const sha = (data) => createHash('sha256').update(data).digest('hex');

function setup(t) {
  const folder = tempDir(t);
  const write = (name, content) => {
    const file = path.join(folder, name);
    fs.writeFileSync(file, JSON.stringify(content), 'utf8');
    return file;
  };
  const analyze = (paths, { surnames = [], beacons = [], capturedAt = null } = {}) => gedcomxImport(
    paths.map((item) => (path.isAbsolute(item) ? item : path.join(FIXTURES, item))), compilePatterns(null, surnames, beacons), capturedAt);
  const kase = () => initCase(folder, 'Check a record');
  const registerResult = (kaseDir, result, name) => register(kaseDir, write(name, result), 'goal');
  const rows = (kaseDir) => readRegister(path.join(kaseDir, 'artifact-register.csv'), 'artifact_id')[1];
  return { folder, write, analyze, kase, registerResult, rows };
}

describe('Identifiers', () => {
  test('test_missing_local_ids_stay_local_without_colliding_or_inventing_relationships', (t) => {
    const c = setup(t);
    const document = fixture('no-identifiers.json');
    delete document.persons[0].id;
    document.persons[1].id = 'observed-1';
    document.relationships = [];
    const [candidate] = c.analyze([c.write('local.json', document)]).candidates;
    const people = candidate.record.persons;
    assert.ok(people['observed-1-local'].local_id);
    assert.ok(!people['observed-1'].local_id);
    document.relationships = [{ type: 'http://gedcomx.org/Couple', person1: { resource: '#observed-1-local' }, person2: { resource: '#observed-1' } }];
    assert.throws(() => c.analyze([c.write('unresolved.json', document)]), SourceError);
  });

  test('test_source_description_and_fallback_record_conflicts_are_not_silently_discarded', (t) => {
    const c = setup(t);
    const document = fixture('christening.json');
    document.links = { self: { href: SITE + '1:2:TEST-OTHER' } };
    assert.throws(() => c.analyze([c.write('conflict.json', document)]), SourceError);
    delete document.links;
    document.fields = [{ type: 'http://familysearch.org/types/fields/Unrelated', values: [{ text: JSON.stringify({ IMAGE_ARK: SITE + '3:1:TEST-OTHER' }) }] },
      { type: 'http://familysearch.org/types/fields/ExtData', values: [{ text: '{"nested":'.repeat(1500) + '{}' + '}'.repeat(1500) }] }];
    const [candidate] = c.analyze([c.write('not-extdata.json', document)]).candidates;
    assert.deepEqual(candidate.record.image_arks, ['3:1:TEST-IMG1']);
  });

  test('test_person_record_and_image_identifiers_stay_distinct', (t) => {
    const c = setup(t);
    const [candidate] = c.analyze(['christening.json'], { capturedAt: '2026-12-05T10:00:00Z' }).candidates;
    const { record } = candidate;
    assert.equal(candidate.rid, 'TEST-P001');
    assert.equal(record.identifier_kind, 'record-ark');
    assert.equal(record.record_ark, '1:2:TEST-R001');
    assert.deepEqual(Object.fromEntries(Object.entries(record.persons).map(([pid, person]) => [pid, person.ark])),
      { p_1: 'TEST-P001', p_2: 'TEST-P002', p_3: 'TEST-P003' });
    assert.deepEqual(candidate.locations.map((location) => location.image_url), [SITE + '3:1:TEST-IMG1']);
    assert.equal(candidate.locations[0].page_url, SITE + '1:1:TEST-P001');
    assert.equal(record.captured_at, '2026-12-05T10:00:00Z');
  });

  test('test_missing_identifiers_use_a_local_id', (t) => {
    const c = setup(t);
    const result = c.analyze(['no-identifiers.json']);
    const [candidate] = result.candidates;
    const { record } = candidate;
    assert.ok(candidate.rid.startsWith('gedcomx-file:'));
    assert.equal(record.identifier_kind, 'local-gedcomx-file');
    assert.deepEqual([record.record_ark, record.image_arks], ['', []]);
    assert.deepEqual([...new Set(Object.values(record.persons).map((person) => person.ark))], ['']);
    assert.deepEqual(candidate.locations, [{ page_url: '', image_url: '', scope: {} }]);
    assert.equal(result.registry[0].url, '');
  });

  test('test_record_ark_without_a_principal_ark', (t) => {
    const c = setup(t);
    const document = fixture('christening.json');
    delete document.persons[0].identifiers;
    const [candidate] = c.analyze([c.write('record.json', document)]).candidates;
    assert.equal(candidate.rid, '1:2:TEST-R001');
    assert.equal(candidate.record.identifier_kind, 'whole-record-ark');
    assert.equal(candidate.record.persons.p_1.ark, '');
    assert.equal(candidate.record.persons.p_2.ark, 'TEST-P002');
  });

  test('test_familysearch_links_and_ext_data_when_source_descriptions_lack_them', (t) => {
    const c = setup(t);
    const document = fixture('christening.json');
    delete document.sourceDescriptions;
    document.links = { self: { href: SITE + '1:2:TEST-R001' } };
    document.fields = [{ type: 'http://familysearch.org/types/fields/ExtData', values: [
      { text: JSON.stringify({ IMAGE_ARK: 'https://familysearch.org/ark:/61903/3:1:TEST-IMG1' }) }, { text: '{not json' }, { text: '1' }] }];
    const [candidate] = c.analyze([c.write('record.json', document)]).candidates;
    assert.equal(candidate.record.record_ark, '1:2:TEST-R001');
    assert.deepEqual(candidate.record.image_arks, ['3:1:TEST-IMG1']);
    assert.equal(candidate.record.citation, '');
  });

  test('test_record_citation_before_person_citations', (t) => {
    const c = setup(t);
    const document = fixture('christening.json');
    document.sourceDescriptions.unshift({ id: 'sd_p_2', resourceType: 'http://gedcomx.org/Person', about: SITE + '1:1:TEST-P002',
      citations: [{ value: 'Entry for Иван Примеров' }] });
    const [candidate] = c.analyze([c.write('record.json', document)]).candidates;
    assert.ok(candidate.record.citation.includes('12 Mar 1850'));
    assert.equal(candidate.record.record_ark, '1:2:TEST-R001');
  });

  test('test_several_people_on_one_image_stay_in_their_own_records', (t) => {
    const c = setup(t);
    const result = c.analyze(['christening.json', 'marriage.json'], { surnames: ['Примеров'] });
    const [first, second] = result.candidates;
    assert.deepEqual([first.record.record_ark, second.record.record_ark], ['1:2:TEST-R001', '1:2:TEST-R002']);
    assert.equal(first.locations[0].image_url, second.locations[0].image_url);
    const arks = Object.fromEntries(result.hits['Примеров'].map((match) => [`${match.rid}|${match.name}`, match.ark]));
    assert.deepEqual(arks, { 'TEST-P001|Анна Примерова': 'TEST-P001', 'TEST-P001|Иван Примеров': 'TEST-P002',
      'TEST-P011|Анна Примерова': 'TEST-P012', 'TEST-P011|Иван Примеров': 'TEST-P013' });
    assert.deepEqual([result.coverage.observed_rows, result.coverage.matched_rows], [2, 2]);
    assert.equal(result.coverage.complete, false);
  });
});

describe('RolesAndFacts', () => {
  test('test_relationship_references_resolve_only_explicit_local_or_person_ark_links', (t) => {
    const c = setup(t);
    const document = fixture('christening.json');
    document.relationships[0].person1 = { resource: SITE + '1:1:TEST-P002' };
    const result = c.analyze([c.write('uri-reference.json', document)]);
    assert.equal(result.candidates[0].record.relationships[0].person1, 'p_2');
    for (const resource of ['##p_2', 'p_2']) {
      document.relationships[0].person1 = { resource };
      assert.throws(() => c.analyze([c.write('ambiguous-reference.json', document)]), SourceError, resource);
    }
  });

  test('test_roles_and_facts_as_indexed', (t) => {
    const c = setup(t);
    const { record } = c.analyze(['christening.json']).candidates[0];
    const [child, father] = [record.persons.p_1, record.persons.p_2];
    assert.equal(child.principal, true);
    assert.equal(father.principal, false);
    assert.deepEqual([child.gender, father.gender], ['Female', 'Male']);
    assert.deepEqual(child.facts, [{ type: 'Christening', date: '12 Mar 1850', place: 'Exampleton, Example Uyezd' }]);
    assert.deepEqual(father.facts, []);
    assert.deepEqual(record.relationships, [
      { type: 'ParentChild', person1: 'p_2', person2: 'p_1', facts: [] },
      { type: 'ParentChild', person1: 'p_3', person2: 'p_1', facts: [] },
      { type: 'Couple', person1: 'p_2', person2: 'p_3', facts: [] }]);
    assert.ok(record.citation.includes('12 Mar 1850'));
    assert.equal(record.collection, 'Example Parish Registers, 1800-1900 (synthetic)');
  });

  test('test_marriage_date_stays_on_the_couple', (t) => {
    const c = setup(t);
    const { record } = c.analyze(['marriage.json']).candidates[0];
    assert.deepEqual(Object.values(record.persons).map((person) => person.facts), [[], [], []]);
    const [couple] = record.relationships;
    assert.deepEqual([couple.type, couple.person1, couple.person2], ['Couple', 'p_1', 'p_2']);
    assert.deepEqual(couple.facts, [{ type: 'Marriage', date: '3 Feb 1870', place: 'Exampleton, Example Uyezd' }]);
  });

  test('test_beacons_see_dates_places_and_the_citation', (t) => {
    const c = setup(t);
    const result = c.analyze(['christening.json', 'marriage.json'], { beacons: ['Feb 1870'] });
    assert.deepEqual(result.candidates.map((candidate) => candidate.rid), ['TEST-P011']);
    assert.equal(result.hits['Feb 1870'][0].pid, null);
    assert.equal(result.registry.length, 2);
  });

  test('test_same_record_twice_counts_once_and_a_changed_copy_is_refused', (t) => {
    const c = setup(t);
    assert.equal(c.analyze(['christening.json', 'christening.json']).coverage.observed_rows, 1);
    const changed = fixture('christening.json');
    changed.persons[1].names[0].nameForms[0].fullText = 'Иоанн Примеров';
    assert.throws(() => c.analyze(['christening.json', c.write('changed.json', changed)]),
      (error) => error instanceof SourceError && error.message.includes('another saved version of record TEST-P001 differs'));
  });
});

describe('Errors', () => {
  test('test_every_bad_file_is_reported_with_its_place', (t) => {
    const c = setup(t);
    const tree = fixture('christening.json');
    tree.persons[1].identifiers['http://gedcomx.org/Persistent'] = [SITE + '4:1:TEST-TREE'];
    const dangling = fixture('christening.json');
    dangling.relationships[0].person1 = { resource: '#p_9' };
    const twoRecords = fixture('christening.json');
    twoRecords.sourceDescriptions.push({ about: SITE + '1:2:TEST-R002' });
    const search = { entries: [{ content: { gedcomx: fixture('christening.json') } }] };
    const repeated = fixture('christening.json');
    repeated.persons[2].id = 'p_2';
    const paths = [['tree.json', tree], ['dangling.json', dangling], ['two.json', twoRecords], ['search.json', search],
      ['empty.json', { persons: [] }], ['list.json', []], ['repeated.json', repeated]].map(([name, document]) => c.write(name, document));
    let message = '';
    assert.throws(() => c.analyze(['christening.json', ...paths]), (error) => { message = error.message; return error instanceof SourceError; });
    for (const expected of ['problems in the GedcomX files: 7', `${paths[0]}: persons[1].identifiers: `,
      'is a Family Tree person, not an indexed record', `${paths[1]}: relationships[0]: person1 does not name a person of this record`,
      `${paths[2]}: several record links (1:2:…) in one file`, `${paths[3]}: this is a list of search results`,
      `${paths[4]}: a GedcomX record needs persons`, `${paths[5]}: a GedcomX record must be a JSON object`,
      `${paths[6]}: persons: the same id is used for two people`]) {
      assert.ok(message.includes(expected), `${expected}\n${message}`);
    }
  });

  test('test_captured_at_must_be_a_date_and_time', (t) => {
    const c = setup(t);
    assert.throws(() => c.analyze(['christening.json'], { capturedAt: 'yesterday' }), SourceError);
  });

  test('test_cli', (t) => {
    const c = setup(t);
    const command = ['gedcomx-import', path.join(FIXTURES, 'christening.json'), '--surnames', 'Образцов', '--captured-at', '2026-12-05T10:00:00Z'];
    let result = runScript('familysearch.mjs', command, { env: ENV });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.transport, 'gedcomx');
    assert.equal(output.hits['Образцов'][0].ark, 'TEST-P003');
    result = runScript('familysearch.mjs', ['gedcomx-import', c.write('broken.json', [])], { env: ENV });
    assert.equal(result.status, 1);
    assert.ok(!result.stderr.includes('    at '), result.stderr);
    assert.ok(result.stderr.includes('problems in the GedcomX files: 1'), result.stderr);
  });

  test('test_cli_output_cannot_replace_the_saved_input_or_configuration', (t) => {
    const c = setup(t);
    const source = c.write('source.json', fixture('christening.json'));
    const config = c.write('config.json', { surnames: { example: 'Примеров' } });
    const alias = path.join(c.folder, 'source-alias.json');
    fs.linkSync(source, alias);
    const before = new Map([source, config, alias].map((file) => [file, fs.readFileSync(file)]));
    for (const output of [source, config, alias]) {
      const result = runScript('familysearch.mjs', ['gedcomx-import', source, '--config', config, '--out', output], { env: ENV });
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes('output must not replace'), result.stderr);
      assert.ok(!result.stderr.includes('    at '), result.stderr);
    }
    for (const [file, content] of before) assert.deepEqual(fs.readFileSync(file), content);
  });
});

describe('Registration', () => {
  test('test_interrupted_registration_recovers_semantic_content_and_rejects_changed_snapshot', async (t) => {
    const c = setup(t);
    const kase = c.kase();
    const document = fixture('christening.json');
    const input = c.write('input.json', document);
    await c.registerResult(kase, c.analyze([input]), 'analysis.json');
    const folder = path.join(kase, 'sources', 'familysearch');
    const snapshot = path.join(folder, fs.readdirSync(folder).find((name) => name.endsWith('.json')));
    const originalBytes = fs.readFileSync(snapshot);
    const clearRegisters = () => {
      for (const [name, key] of [['artifact-register.csv', 'artifact_id'], ['search-log.csv', 'search_id']]) {
        const [fields] = readRegister(path.join(kase, name), key);
        saveRegister(path.join(kase, name), fields, []);
      }
    };
    clearRegisters(); // Источник сохранён, запись CSV прервана.
    fs.writeFileSync(input, JSON.stringify(document, null, 4), 'utf8');
    const restored = await c.registerResult(kase, c.analyze([input]), 'reformatted.json');
    assert.deepEqual(restored.artifact_ids, ['A-0001']);
    assert.deepEqual(fs.readFileSync(snapshot), originalBytes);
    assert.equal(c.rows(kase)[0].sha256, sha(originalBytes));
    clearRegisters();
    const changed = JSON.parse(originalBytes.toString('utf8'));
    changed.record.raw.gedcomx.persons[0].names[0].nameForms[0].fullText = 'Changed source content';
    fs.writeFileSync(snapshot, JSON.stringify(changed), 'utf8');
    await assert.rejects(c.registerResult(kase, c.analyze([input]), 'retry.json'), SourceError);
  });

  test('test_source_payload_and_input_digest_survive_registration_without_formatting_duplicates', async (t) => {
    const c = setup(t);
    const kase = c.kase();
    const document = fixture('christening.json');
    document.attribution = { changeMessage: 'Synthetic source annotation' };
    let input = c.write('observed.json', document);
    const result = c.analyze([input]);
    const [candidate] = result.candidates;
    assert.deepEqual(candidate.record.raw.gedcomx, document);
    assert.equal(candidate.record.input_sha256, sha(fs.readFileSync(input)));
    await c.registerResult(kase, result, 'analysis.json');
    const [row] = c.rows(kase);
    const snapshotPath = path.join(kase, row.access_notes.split('; snapshot=')[1].split(';')[0]);
    const saved = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')).record;
    assert.deepEqual(saved.raw.gedcomx, document);
    assert.equal(saved.input_sha256, candidate.record.input_sha256);
    fs.writeFileSync(input, JSON.stringify(document, null, 4), 'utf8');
    assert.equal((await c.registerResult(kase, c.analyze([input]), 'reformatted.json')).added_artifacts, 0);
    document.attribution.changeMessage = 'A changed source annotation';
    input = c.write('changed-metadata.json', document);
    assert.equal((await c.registerResult(kase, c.analyze([input]), 'changed-analysis.json')).added_artifacts, 1);
  });

  test('test_cross_references_skip_other_sources_and_conflicting_record_arks', (t) => {
    const c = setup(t);
    const [item] = fsItems(c.analyze(['christening.json']));
    const rows = [
      { artifact_id: 'A-foreign', source_url_or_path: 'https://example.invalid/item', archival_reference: JSON.stringify({ RID: 'TEST-P001', record_ark: '1:2:TEST-R001' }) },
      { artifact_id: 'A-conflict', source_url_or_path: SITE + '1:1:TEST-P001', archival_reference: JSON.stringify({ RID: 'TEST-P001', record_ark: '1:2:TEST-OTHER' }) },
      { artifact_id: 'A-known', source_url_or_path: SITE + '1:1:TEST-P002', archival_reference: JSON.stringify({ RID: 'TEST-P002' }) },
    ];
    const note = sameRecordNote('familysearch', rows, item);
    assert.ok(note.includes('A-known'));
    assert.ok(!note.includes('A-foreign'));
    assert.ok(!note.includes('A-conflict'));
    const document = fixture('christening.json');
    for (const person of document.persons) person.principal = false;
    let [only] = fsItems(c.analyze([c.write('no-principal.json', document)]));
    assert.equal(only.source_url_or_path, SITE + '1:2:TEST-R001');
    document.persons[0].principal = true;
    document.persons[1].principal = true;
    [only] = fsItems(c.analyze([c.write('two-principals.json', document)]));
    assert.equal(only.source_url_or_path, SITE + '1:2:TEST-R001');
  });

  test('test_same_record_is_cross_referenced_and_independence_left_open', async (t) => {
    const c = setup(t);
    const kase = c.kase();
    const fragment = { url: 'https://www.familysearch.org/en/search/record/results', captured_at: '2026-12-04T10:00:00Z',
      scope: { description: 'test' }, index_state: 'indexed',
      rows: [{ url: SITE + '1:1:TEST-P002', name: 'Иван Примеров', text: 'Christening 1850' }] };
    const browserResult = browserImport([c.write('fragment.json', fragment)], []);
    assert.deepEqual((await c.registerResult(kase, browserResult, 'a.json')).artifact_ids, ['A-0001']);
    const christening = c.analyze(['christening.json'], { capturedAt: '2026-12-05T10:00:00Z' });
    assert.deepEqual((await c.registerResult(kase, christening, 'b.json')).artifact_ids, ['A-0002']);
    assert.equal((await c.registerResult(kase, christening, 'b.json')).added_artifacts, 0);
    const marriage = c.analyze(['marriage.json']);
    assert.deepEqual((await c.registerResult(kase, marriage, 'c.json')).artifact_ids, ['A-0003']);
    const changed = fixture('christening.json');
    changed.persons[1].names[0].nameForms[0].fullText = 'Иоанн Примеров';
    const corrected = c.analyze([c.write('changed.json', changed)]);
    assert.deepEqual((await c.registerResult(kase, corrected, 'd.json')).artifact_ids, ['A-0004']);
    const rows = Object.fromEntries(c.rows(kase).map((row) => [row.artifact_id, row]));
    const reference = JSON.parse(rows['A-0002'].archival_reference);
    assert.deepEqual([reference.RID, reference.record_ark], ['TEST-P001', '1:2:TEST-R001']);
    assert.equal(reference.locations[0].image_url, SITE + '3:1:TEST-IMG1');
    assert.equal(rows['A-0002'].source_url_or_path, SITE + '1:1:TEST-P001');
    assert.ok(rows['A-0002'].reliability_notes.includes('Shared FamilySearch record/person locator with A-0001;'), rows['A-0002'].reliability_notes);
    assert.ok(!rows['A-0003'].reliability_notes.includes('Shared FamilySearch'));
    assert.ok(rows['A-0004'].reliability_notes.includes('with A-0001, A-0002;'), rows['A-0004'].reliability_notes);
    assert.ok(!('record_ark' in JSON.parse(rows['A-0001'].archival_reference)));
    assert.deepEqual([...new Set(Object.values(rows).map((row) => row.independence_group))], ['']);
    const audit = runScript('audit_evidence.mjs', ['--case-dir', kase, '--json']);
    assert.equal(audit.status, 0, audit.stdout + audit.stderr);
  });

  test('test_references_written_by_hand_are_skipped', async (t) => {
    const c = setup(t);
    const kase = c.kase();
    const file = path.join(kase, 'artifact-register.csv');
    const [fields, rows] = readRegister(file, 'artifact_id');
    ['Метрическая книга, л. 12', '["TEST-P001"]', '"TEST-P001"', '{"RID": ["TEST-P001"], "record_ark": null}'].forEach((reference, index) => {
      rows.push({ ...Object.fromEntries(fields.map((name) => [name, ''])), artifact_id: `A-000${index + 1}`, archival_reference: reference });
    });
    saveRegister(file, fields, rows);
    await c.registerResult(kase, c.analyze(['christening.json']), 'a.json');
    const row = c.rows(kase).at(-1);
    assert.equal(row.artifact_id, 'A-0005');
    assert.ok(!row.reliability_notes.includes('Shared FamilySearch'));
  });

  test('test_record_without_identifiers_is_a_local_observation', async (t) => {
    const c = setup(t);
    const kase = c.kase();
    await c.registerResult(kase, c.analyze(['no-identifiers.json']), 'a.json');
    const [row] = c.rows(kase);
    const reference = JSON.parse(row.archival_reference);
    assert.equal(reference.RID, '');
    assert.ok(reference.local_observation_id.startsWith('gedcomx-file:'));
    assert.ok(!('record_ark' in reference));
    assert.ok(row.source_url_or_path.startsWith('sources/familysearch/'), row.source_url_or_path);
  });

  test('test_record_ark_is_the_link_when_the_principal_has_none', async (t) => {
    const c = setup(t);
    const kase = c.kase();
    const document = fixture('christening.json');
    delete document.persons[0].identifiers;
    await c.registerResult(kase, c.analyze([c.write('record.json', document)]), 'a.json');
    const [row] = c.rows(kase);
    assert.equal(row.source_url_or_path, SITE + '1:2:TEST-R001');
    assert.equal(JSON.parse(row.archival_reference).RID, '1:2:TEST-R001');
  });
});
