// Перенос test_register_add.py на временном деле из init_case.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { dictReader, writeCsv } from '../scripts/py_compat.mjs';
import { register } from '../scripts/register_search.mjs';
import { REGISTER_LOCK, SourceError, readRegister, registerLock, saveRegister } from '../scripts/research_common.mjs';
import { initCase, runScript, tempDir } from './helpers.mjs';

const ENV = { ...process.env, KINSHIP_LANG: 'en' };

// Кириллица А–я в cp1251 занимает 0xC0–0xFF; остальное здесь ASCII.
const cp1251 = (text) => Buffer.from([...text].map((char) => {
  const code = char.codePointAt(0);
  return code >= 0x410 && code <= 0x44f ? code - 0x410 + 0xc0 : code;
}));

function setup(t) {
  const directory = tempDir(t);
  const kase = initCase(directory);
  const add = (name, rows, ...extra) => {
    const result = runScript('register_add.mjs', ['--case-dir', kase, '--register', name, '--json', '-', ...extra],
      { input: JSON.stringify(rows), env: ENV });
    return [result.status, result.stdout.trim() ? JSON.parse(result.stdout) : {}, result.stderr];
  };
  const addBytes = (data) => runScript('register_add.mjs', ['--case-dir', kase, '--register', 'person', '--json', '-'],
    { input: data, env: ENV, encoding: 'buffer' });
  const file = (name) => path.join(kase, name);
  const rows = (name) => dictReader(fs.readFileSync(file(name), 'utf8').replace(/^\ufeff/, '')).rows.map((item) => ({ ...item.row }));
  return { directory, kase, add, addBytes, file, rows };
}

const problems = (out) => (out.problems ?? []).join(' ');

describe('RegisterAddCase', () => {
  test('test_assigns_next_ids_and_writes', (t) => {
    const c = setup(t);
    let [code, out, err] = c.add('person', [{ preferred_label: 'A' }, { preferred_label: 'B' }]);
    assert.equal(code, 0, err);
    assert.deepEqual(out.assigned_ids, ['P-0001', 'P-0002']);
    [code, out] = c.add('person', { preferred_label: 'C' });
    assert.deepEqual(out.assigned_ids, ['P-0003']);
    assert.deepEqual(c.rows('person-register.csv').map((row) => row.person_id), ['P-0001', 'P-0002', 'P-0003']);
  });

  test('test_rejects_duplicate_and_unknown_field', (t) => {
    const c = setup(t);
    c.add('person', { preferred_label: 'A' });
    let [code, out] = c.add('person', { person_id: 'P-0001', preferred_label: 'dup' });
    assert.equal(code, 1);
    assert.ok(out.problems.some((problem) => problem.includes('already exists')));
    [code, out] = c.add('person', { preferred_label: 'x', no_such_field: '1' });
    assert.equal(code, 1);
    assert.ok(out.problems.some((problem) => problem.includes('unknown fields')));
    assert.equal(c.rows('person-register.csv').length, 1);
  });

  test('test_claim_group_must_be_backed_by_artifact', (t) => {
    const c = setup(t);
    c.add('person', { preferred_label: 'A' });
    let [code, out, err] = c.add('artifact', { source_title: 'doc', person_ids: 'P-0001', independence_group: 'DOC-1', related_claim_ids: 'C-0001' });
    assert.equal(code, 0, err);
    [code, out] = c.add('claim', { claim_text: 't', subject_person_ids: 'P-0001', artifact_ids: 'A-0001',
      supporting_independence_groups: 'OTHER', status: 'single-source' });
    assert.equal(code, 1);
    assert.ok(out.problems.some((problem) => problem.includes('OTHER')));
    [code, out, err] = c.add('claim', { claim_text: 't', subject_person_ids: 'P-0001', artifact_ids: 'A-0001',
      supporting_independence_groups: 'DOC-1', status: 'single-source', confidence: 'moderate' });
    assert.equal(code, 0, err);
    assert.deepEqual(out.assigned_ids, ['C-0001']);
  });

  test('test_missing_reference_and_dry_run', (t) => {
    const c = setup(t);
    let [code, out] = c.add('artifact', { source_title: 'doc', person_ids: 'P-0099', independence_group: 'G' });
    assert.equal(code, 1);
    assert.ok(out.problems.some((problem) => problem.includes('P-0099')));
    c.add('person', { preferred_label: 'A' });
    [code, out] = c.add('artifact', { source_title: 'doc', person_ids: 'P-0001', independence_group: 'G' }, '--dry-run');
    assert.equal(code, 0);
    assert.equal(out.written, false);
    assert.deepEqual(c.rows('artifact-register.csv'), []);
  });

  test('test_artifact_allows_pending_group_but_rejects_multiple_groups', (t) => {
    const c = setup(t);
    let [code, out] = c.add('artifact', { source_title: 'doc', independence_group: 'A;B' });
    assert.equal(code, 1);
    [code, out] = c.add('artifact', { source_title: 'doc' });
    assert.equal(code, 0, JSON.stringify(out));
    const [row] = c.rows('artifact-register.csv');
    assert.equal(row.independence_group, '');
    assert.equal(row.directness, 'lead-only');
    assert.equal(row.originality, 'unknown');
    assert.equal(row.status, 'lead-only');
  });

  test('test_unrelated_broken_register_does_not_block_an_append', (t) => {
    const c = setup(t);
    const original = Buffer.from('claim_id,claim_id\nC-0001,C-0002\n');
    fs.writeFileSync(c.file('claims-register.csv'), original);
    const [code, , err] = c.add('person', { preferred_label: 'A' });
    assert.equal(code, 0, err);
    assert.deepEqual(fs.readFileSync(c.file('claims-register.csv')), original);
  });

  test('test_malformed_headers_and_new_values_preserve_the_register', (t) => {
    const c = setup(t);
    const file = c.file('person-register.csv');
    const original = fs.readFileSync(file);
    let [code, , err] = c.add('person', { preferred_label: 'invalid\0text' });
    assert.equal(code, 1, err);
    assert.deepEqual(fs.readFileSync(file), original);
    for (const invalid of ['person_id,notes,notes\nP-0001,first,second\n', 'person_id,notes\nP-0001,invalid\0text\n']) {
      fs.writeFileSync(file, invalid);
      [code, , err] = c.add('person', { preferred_label: 'A' });
      assert.equal(code, 2, err);
      assert.equal(fs.readFileSync(file, 'utf8'), invalid);
    }
  });
});

describe('RegisterFormat', () => {
  test('test_writes_keep_the_register_line_endings_and_bom', (t) => {
    const c = setup(t);
    const file = c.file('person-register.csv');
    const template = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    fs.writeFileSync(file, template);
    let [code, , err] = c.add('person', { preferred_label: 'A' });
    assert.equal(code, 0, err);
    let data = fs.readFileSync(file, 'utf8');
    assert.ok(!data.includes('\r'));
    assert.ok(data.startsWith(template), 'the header and earlier lines must stay byte-identical');
    fs.writeFileSync(file, '\ufeff' + data.replaceAll('\n', '\r\n'));
    [code, , err] = c.add('person', { preferred_label: 'B' });
    assert.equal(code, 0, err);
    data = fs.readFileSync(file);
    assert.deepEqual([...data.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const text = data.toString('utf8');
    assert.equal(text.split('\n').length, text.split('\r\n').length);
    assert.deepEqual(c.rows('person-register.csv').map((row) => row.person_id), ['P-0001', 'P-0002']);
  });

  test('test_embedded_line_endings_survive_register_rewrites', (t) => {
    const c = setup(t);
    const file = c.file('person-register.csv');
    const header = fs.readFileSync(file, 'utf8').replace(/[\r\n]+$/, '');
    const label = 'One\rTwo\nThree\r\nFour';
    for (const ending of ['\n', '\r\n', '\r']) {
      fs.writeFileSync(file, header + ending);
      let [code, , err] = c.add('person', { preferred_label: label });
      assert.equal(code, 0, err);
      [code, , err] = c.add('person', { preferred_label: 'Later' });
      assert.equal(code, 0, err);
      assert.ok(fs.readFileSync(file, 'utf8').endsWith(ending), JSON.stringify(ending));
      assert.deepEqual(c.rows('person-register.csv').map((row) => row.preferred_label), [label, 'Later']);
    }
  });

  test('test_save_register_keeps_lf_registers', (t) => {
    const c = setup(t);
    const artifacts = c.file('artifact-register.csv');
    const log = c.file('search-log.csv');
    for (const file of [artifacts, log]) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n'));
    for (const [file, id] of [[artifacts, 'artifact_id'], [log, 'search_id']]) {
      const [fields, rows] = readRegister(file, id);
      saveRegister(file, fields, rows);
      assert.ok(!fs.readFileSync(file, 'utf8').includes('\r'));
    }
  });
});

describe('SharedRegisterLock', () => {
  test('test_register_add_refuses_while_another_writer_holds_the_lock', async (t) => {
    const c = setup(t);
    const before = c.rows('person-register.csv');
    const [code, , err] = await registerLock(c.kase, async () => c.add('person', [{ preferred_label: 'A' }]));
    assert.equal(code, 2);
    assert.ok(err.includes(REGISTER_LOCK), err);
    assert.deepEqual(c.rows('person-register.csv'), before);
    const [again, , againErr] = c.add('person', [{ preferred_label: 'A' }]);
    assert.equal(again, 0, againErr);
  });

  test('test_register_search_refuses_while_register_add_lock_is_held', async (t) => {
    const c = setup(t);
    const source = path.join(c.directory, 'manual.json');
    fs.writeFileSync(source, JSON.stringify({ source: 'manual', source_or_domain: 'example.org', query: { q: 'x' },
      items: [{ id: 'x-1', source_title: 'Условная запись', source_url_or_path: 'https://example.org/x-1' }] }), 'utf8');
    await registerLock(c.kase, async () => {
      await assert.rejects(register(c.kase, source, 'Проверка блокировки'), SourceError);
    });
    assert.deepEqual(c.rows('artifact-register.csv'), []);
    assert.equal((await register(c.kase, source, 'После блокировки')).added_artifacts, 1);
  });
});

describe('AuditAgreement', () => {
  const prepared = (t) => {
    const c = setup(t);
    assert.equal(c.add('person', [{ preferred_label: 'A' }, { preferred_label: 'B' }])[0], 0);
    assert.equal(c.add('artifact', [{ source_title: 't', independence_group: 'G' }, { source_title: 'u', independence_group: 'H' }])[0], 0);
    assert.equal(c.add('claim', [{ claim_text: 'c', subject_person_ids: 'P-0001', artifact_ids: 'A-0001',
      supporting_independence_groups: 'G', status: 'single-source', confidence: 'moderate' }])[0], 0);
    c.audit = () => runScript('audit_evidence.mjs', ['--case-dir', c.kase]);
    return c;
  };

  test('test_relationship_groups_may_rest_on_its_claims', (t) => {
    const c = prepared(t);
    const [code, out] = c.add('relationship', [{ person_a_id: 'P-0001', person_b_id: 'P-0002', claim_ids: 'C-0001',
      independence_groups: 'G', status: 'single-source', confidence: 'moderate' }]);
    assert.equal(code, 0, JSON.stringify(out));
    const audit = c.audit();
    assert.equal(audit.status, 0, audit.stdout);
  });

  test('test_single_person_fields_take_one_id', (t) => {
    const c = prepared(t);
    const [code, out] = c.add('relationship', [{ person_a_id: 'P-0001;P-0002', person_b_id: 'P-0002', status: 'hypothesis', confidence: 'low' }]);
    assert.equal(code, 1);
    assert.ok(problems(out).includes('person_a_id'));
  });

  test('test_non_string_values_are_reported_not_crashed', (t) => {
    const c = prepared(t);
    for (const row of [{ person_ids: ['P-0001'], independence_group: 'G' }, { artifact_id: 7, independence_group: 'G' },
      { source_title: null, independence_group: 'G' }]) {
      const [code, out, err] = c.add('artifact', [row]);
      assert.equal(code, 1, err);
      assert.ok(problems(out).includes('must be a string'), JSON.stringify(out));
      assert.ok(!err.includes('    at '), err);
    }
  });

  test('test_bad_encoding_and_broken_csv_are_errors', (t) => {
    const c = prepared(t);
    const source = path.join(c.directory, 'cp1251.json');
    fs.writeFileSync(source, cp1251('{"preferred_label": "Иван"}'));
    const result = runScript('register_add.mjs', ['--case-dir', c.kase, '--register', 'person', '--json', source], { env: ENV });
    assert.equal(result.status, 2);
    assert.ok(!result.stderr.includes('    at '), result.stderr);
    fs.appendFileSync(c.file('person-register.csv'), Buffer.from('P-0099,"broken\x00\n'));
    const [code, , err] = c.add('person', [{ preferred_label: 'C' }]);
    assert.equal(code, 2);
    assert.ok(!err.includes('    at '), err);
  });

  test('test_mistyped_case_dir_creates_nothing', (t) => {
    const c = prepared(t);
    const missing = path.join(c.directory, 'typo-case');
    const result = runScript('register_add.mjs', ['--case-dir', missing, '--register', 'person', '--json', '-'], { input: '{}', env: ENV });
    assert.equal(result.status, 2);
    assert.ok(!fs.existsSync(missing));
  });

  test('test_malformed_artifact_group_is_reported_once_by_the_audit', (t) => {
    const c = prepared(t);
    const rows = c.rows('artifact-register.csv');
    rows[1].independence_group = 'H;K';
    fs.writeFileSync(c.file('artifact-register.csv'), '\ufeff' + writeCsv(Object.keys(rows[0]), rows), 'utf8');
    const [code, out] = c.add('claim', [{ claim_text: 'd', subject_person_ids: 'P-0001', artifact_ids: 'A-0002',
      supporting_independence_groups: 'H', status: 'hypothesis', confidence: 'low' }]);
    assert.equal(code, 0, JSON.stringify(out));
  });

  test('test_forward_claim_references_are_reported_and_checked', (t) => {
    const c = prepared(t);
    let [code, out] = c.add('artifact', [{ source_title: 'v', independence_group: 'K', related_claim_ids: 'C-0009' }]);
    assert.equal(code, 0, JSON.stringify(out));
    assert.deepEqual(out.pending_references, ['A-0003: related_claim_ids C-0009']);
    [code, out] = c.add('artifact', [{ source_title: 'w', independence_group: 'K', related_claim_ids: 'C-00O1' }]);
    assert.equal(code, 1);
    assert.ok(problems(out).includes('C-00O1'));
  });
});

describe('StdinInput', () => {
  test('test_stdin_is_utf8_with_or_without_bom', (t) => {
    const c = setup(t);
    const payload = Buffer.from(JSON.stringify({ preferred_label: 'Иван' }), 'utf8');
    for (const data of [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), payload]), payload]) {
      const result = c.addBytes(data);
      assert.equal(result.status, 0, String(result.stderr));
    }
    assert.deepEqual(c.rows('person-register.csv').map((row) => row.preferred_label), ['Иван', 'Иван']);
  });

  test('test_stdin_that_is_not_utf8_is_an_error_without_writing', (t) => {
    const c = setup(t);
    const before = fs.readFileSync(c.file('person-register.csv'));
    const result = c.addBytes(cp1251(JSON.stringify({ preferred_label: 'Иван' })));
    assert.equal(result.status, 2);
    assert.ok(!String(result.stderr).includes('    at '));
    assert.deepEqual(fs.readFileSync(c.file('person-register.csv')), before);
  });
});
