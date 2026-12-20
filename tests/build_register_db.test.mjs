// Перенос test_build_register_db.py: частный снимок SQLite из реестров дел.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import * as exporter from '../scripts/build_register_db.mjs';
import { PyValueError } from '../scripts/research_common.mjs';
import { runScript, tempDir } from './helpers.mjs';

const sqlite = await import('node:sqlite');
const POSIX = process.platform !== 'win32';

// csv.writer: минимальные кавычки, строки через \r\n; файл в utf-8-sig.
const csvLine = (values) => (values.length === 1 && values[0] === '' ? '""'
  : values.map((value) => (/[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value)).join(','));

function setup(t) {
  const root = tempDir(t);
  const east = path.join(root, 'case-east');
  const west = path.join(root, 'case-west');
  fs.mkdirSync(east);
  fs.mkdirSync(west);
  const output = path.join(root, 'registers.sqlite');
  const write = (kase, name, ...rows) => {
    const file = path.join(kase, name);
    fs.writeFileSync(file, '\ufeff' + rows.map((row) => csvLine(row) + '\r\n').join(''), 'utf8');
    return file;
  };
  const query = (sql, file = output) => {
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare(sql).all().map((row) => Object.values(row));
    } finally {
      db.close();
    }
  };
  const cli = (...cases) => runScript('build_register_db.mjs', ['--output', output, ...cases.flatMap((kase) => ['--case-dir', kase])],
    { cwd: root, env: { ...process.env, KINSHIP_LANG: 'en' } });
  return { root, east, west, output, write, query, cli };
}

const sameMembers = (actual, expected) => assert.deepEqual([...actual].map((row) => JSON.stringify(row)).sort(),
  [...expected].map((row) => JSON.stringify(row)).sort());

async function withHooks(changes, action) {
  const saved = { ...exporter.hooks };
  Object.assign(exporter.hooks, changes);
  try {
    return await action();
  } finally {
    Object.assign(exporter.hooks, saved);
  }
}

const noLink = () => { throw Object.assign(new Error('hard links unsupported'), { code: 'EPERM' }); };

describe('RegisterSnapshot', () => {
  test('test_scoped_evidence_searches_and_examples', (t) => {
    const c = setup(t);
    c.write(c.east, 'person-register.csv', ['person_id', 'source_artifact_ids'], ['P-0001', 'A-0001']);
    c.write(c.east, 'claims-register.csv', ['claim_id', 'subject_person_ids', 'artifact_ids', 'contradicting_artifact_ids', 'status'],
      ['C-0001', 'P-0001', 'A-0001; A-0002,A-0001', 'A-0003;A-0004', 'hypothesis']);
    c.write(c.east, 'artifact-register.csv', ['artifact_id', 'source_title', 'independence_group', 'person_ids', 'related_claim_ids', 'archival_reference'],
      ['A-0001', 'Запись', 'G1', 'P-0001', 'C-0001', ''], ['A-0002', 'Copy', 'G1', '', '', 'Ф. Р-1234, оп. 5, спр. 67'],
      ['A-0003', 'Conflicting testimony', 'G2', '', '', '']);
    c.write(c.east, 'search-log.csv', ['search_id', 'target_person_ids', 'query', 'result_status', 'artifact_ids'],
      ['S1', 'P-0001', 'fictional place', 'no-result', ''], ['S2', 'P-0001', 'index', 'found', 'A-0001'],
      ['S3', '', 'ЁЛКИН, архив Р-1234', 'no-result', '']);
    c.write(c.west, 'artifact-register.csv', ['artifact_id', 'source_title'], ['A-0001', 'Other case'], ['A-0004', 'West only']);
    c.write(c.west, 'claims-register.csv', ['claim_id', 'artifact_ids'], ['C-0001', 'A-0004']);
    const result = c.cli(c.east, c.west);
    assert.equal(result.status, 0, result.stderr);
    const guide = fs.readFileSync(path.join(exporter.ASSETS, '..', 'references', 'register-sqlite.md'), 'utf8').replaceAll('\r\n', '\n');
    const [evidence, searches, earlier, missing] = [...guide.matchAll(/```sql\n([\s\S]*?)\n```/g)].map((match) => c.query(match[1]));
    sameMembers(evidence.map((row) => row.slice(0, 4)), [
      ['support', 'A-0001', 'Запись', 'G1'], ['support', 'A-0002', 'Copy', 'G1'],
      ['contra', 'A-0003', 'Conflicting testimony', 'G2'], ['contra', 'A-0004', null, null]]);
    assert.deepEqual(searches.map((row) => [row[0], row[3]]), [['S1', 'no-result'], ['S2', 'found']]);
    assert.deepEqual(earlier, [['artifacts', 'A-0002'], ['searches', 'S3']]);
    assert.deepEqual(c.query("SELECT id FROM register_text WHERE instr(folded, 'елкин') > 0"), [['S3']]);
    assert.deepEqual(missing, [['case-east', 'claims', 'C-0001', 'contradicting_artifact_ids', 'artifacts', 'A-0004']]);
    assert.deepEqual(c.query('SELECT person_id, claim_id, status FROM v_person_claims'), [['P-0001', 'C-0001', 'hypothesis']]);
    assert.deepEqual(c.query('SELECT person_id, source_title FROM v_person_artifacts'), [['P-0001', 'Запись']]);
    assert.deepEqual(c.query('SELECT ref_id FROM search_artifacts'), [['A-0001']]);
    assert.deepEqual(c.query('PRAGMA foreign_key_check'), []);
    assert.deepEqual(c.query('PRAGMA integrity_check'), [['ok']]);
  });

  test('test_direction_roles_and_missing_targets', async (t) => {
    const c = setup(t);
    c.write(c.east, 'relationship-register.csv', ['relationship_id', 'person_a_id', 'person_b_id', 'claim_ids', 'supporting_artifact_ids', 'contradicting_artifact_ids'],
      ['R1', 'P1', 'P2', 'C1', 'A1', 'A2']);
    c.write(c.east, 'person-register.csv', ['person_id', 'source_artifact_ids'], ['P1', 'A1']);
    c.write(c.east, 'artifact-register.csv', ['artifact_id', 'related_claim_ids'], ['A1', 'C2']);
    c.write(c.east, 'claims-history.csv', ['claim_id', 'seq', 'text'], ['C3', '10', 'Earlier rationale']);
    await exporter.build([c.east], c.output);
    sameMembers(c.query('SELECT ref_id, role FROM relationship_persons'), [['P1', 'a'], ['P2', 'b']]);
    sameMembers(c.query('SELECT ref_id, role FROM relationship_artifacts'), [['A1', 'support'], ['A2', 'contra']]);
    sameMembers(c.query('SELECT source_column, ref_id FROM v_dangling_refs'), [['person_b_id', 'P2'], ['claim_ids', 'C1'],
      ['contradicting_artifact_ids', 'A2'], ['related_claim_ids', 'C2'], ['claim_id', 'C3']]);
    assert.deepEqual(c.query('SELECT seq, text FROM claim_history'), [[10, 'Earlier rationale']]);
    assert.deepEqual(c.query('SELECT src_id, ref_id FROM person_artifacts'), [['P1', 'A1']]);
    assert.deepEqual(c.query('SELECT * FROM v_person_artifacts'), []);
    assert.deepEqual(c.query('SELECT * FROM claim_artifacts'), []);
  });

  test('test_older_headers_extended_columns_and_rebuild', async (t) => {
    const c = setup(t);
    const note = '  Примітка, "цитата"\nдругий рядок  ';
    const file = c.write(c.east, 'person-register.csv', ['person_id', 'extra"field', 'notes'], ['  P1 ', note, '']);
    const original = fs.readFileSync(file);
    c.write(c.west, 'person-register.csv', ['person_id', 'other'], ['P1', 'West']);
    await exporter.build([c.east, c.west], c.output);
    assert.deepEqual(c.query('SELECT person_id, "extra""field", notes, other FROM persons ORDER BY case_id'),
      [['P1', note, '', null], ['P1', null, null, 'West']]);
    assert.deepEqual(fs.readFileSync(file), original);
    c.write(c.east, 'person-register.csv', ['person_id'], ['P2']);
    await exporter.build([c.east], c.output);
    assert.deepEqual(c.query('SELECT case_id, person_id FROM persons'), [['case-east', 'P2']]);
    assert.ok(!c.query('PRAGMA table_info(persons)').map((column) => column[1]).includes('other'));
    if (POSIX) assert.equal(fs.statSync(c.output).mode & 0o077, 0);
  });

  test('test_empty_templates_and_bad_inputs_preserve_snapshot', async (t) => {
    const c = setup(t);
    for (const [name] of Object.values(exporter.REGISTERS)) fs.copyFileSync(path.join(exporter.ASSETS, name), path.join(c.east, name));
    await exporter.build([c.east], c.output);
    const old = fs.readFileSync(c.output);
    const badCsv = ['person_id,notes\nP1,ok\nP1,duplicate\n', 'person_id,notes\nP1\n',
      'person_id\nP1,extra\n', 'person_id\n"unterminated', 'person_id\n" "\n',
      'missing_id\nP1\n', 'person_id,notes,NOTES\n', 'person_id,case_id\n',
      'person_id,\n', 'person_id,notes\nP1,broken\0text\n'];
    for (const contents of badCsv) {
      fs.writeFileSync(path.join(c.east, 'person-register.csv'), contents);
      const result = c.cli(c.east);
      assert.notEqual(result.status, 0, JSON.stringify(contents));
      assert.ok(result.stderr.includes('person-register.csv:'), result.stderr);
      assert.deepEqual(fs.readFileSync(c.output), old);
    }
  });

  test('test_refuses_unrelated_files_and_ambiguous_case_names', async (t) => {
    const c = setup(t);
    const file = c.write(c.east, 'claims-register.csv', ['claim_id'], ['C1']);
    const db = new sqlite.DatabaseSync(c.output);
    db.exec('CREATE TABLE unrelated (note TEXT)');
    db.close();
    const mode = fs.statSync(c.output).mode;
    await assert.rejects(exporter.build([c.east], c.output), PyValueError);
    assert.deepEqual(c.query('SELECT * FROM unrelated'), []);
    assert.equal(fs.statSync(c.output).mode, mode);
    await assert.rejects(exporter.build([c.east], file), PyValueError);
    await assert.rejects(exporter.build([c.west], c.output), PyValueError);
    const other = path.join(c.root, 'elsewhere', path.basename(c.east));
    fs.mkdirSync(other, { recursive: true });
    await assert.rejects(exporter.build([c.east, other], c.output), PyValueError);
  });

  test('test_first_publication_keeps_a_file_created_meanwhile', async (t) => {
    const c = setup(t);
    c.write(c.east, 'person-register.csv', ['person_id'], ['P1']);
    c.write(c.west, 'person-register.csv', ['person_id'], ['P2']);
    const other = path.join(c.root, 'other.sqlite');
    await exporter.build([c.west], other);
    for (const links of [true, false]) {
      for (const contents of [Buffer.from('written by another program'), fs.readFileSync(other)]) {
        fs.rmSync(c.output, { force: true });
        // Другая программа создаёт файл перед самой публикацией снимка.
        const beforePublish = () => { if (!fs.existsSync(c.output)) fs.writeFileSync(c.output, contents); };
        await withHooks({ beforePublish, ...(links ? {} : { link: noLink }) }, async () => {
          await assert.rejects(exporter.build([c.east], c.output), (error) => error.code === 'EEXIST');
        });
        assert.deepEqual(fs.readFileSync(c.output), contents);
      }
    }
  });

  test('test_first_publication_without_hard_links', async (t) => {
    const c = setup(t);
    c.write(c.east, 'person-register.csv', ['person_id'], ['P1']);
    await withHooks({ link: noLink }, () => exporter.build([c.east], c.output));
    assert.deepEqual(c.query('SELECT person_id FROM persons'), [['P1']]);
    assert.deepEqual(c.query('PRAGMA application_id'), [[exporter.APPLICATION_ID]]);
    if (POSIX) assert.equal(fs.statSync(c.output).mode & 0o077, 0);
    assert.deepEqual(fs.readdirSync(c.root).filter((name) => name.startsWith('tmp')), []);
  });

  test('test_rebuild_restores_private_permissions', { skip: !POSIX && 'POSIX: биты прав' }, async (t) => {
    const c = setup(t);
    c.write(c.east, 'person-register.csv', ['person_id'], ['P1']);
    await exporter.build([c.east], c.output);
    fs.chmodSync(c.output, 0o644);
    c.write(c.east, 'person-register.csv', ['person_id'], ['P2']);
    await exporter.build([c.east], c.output);
    assert.equal(fs.statSync(c.output).mode & 0o777, 0o600);
    assert.deepEqual(c.query('SELECT person_id FROM persons'), [['P2']]);
  });

  test('test_rebuild_refuses_hard_linked_snapshot_and_sidecars', async (t) => {
    const c = setup(t);
    c.write(c.east, 'person-register.csv', ['person_id'], ['P1']);
    c.write(c.west, 'person-register.csv', ['person_id'], ['P2']);
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const output = path.join(c.root, `case${suffix}.sqlite`);
      await exporter.build([c.east], output);
      const original = fs.readFileSync(output);
      const file = output + suffix;
      if (suffix) {
        fs.writeFileSync(file, 'unrelated data');
        fs.chmodSync(file, 0o600);
      }
      const alias = output.replace(/\.sqlite$/, '.alias');
      fs.linkSync(file, alias);
      const before = fs.readFileSync(alias);
      await assert.rejects(exporter.build([c.west], output), PyValueError, suffix);
      assert.equal(fs.statSync(file).ino, fs.statSync(alias).ino);
      assert.deepEqual(fs.readFileSync(alias), before);
      assert.deepEqual(fs.readFileSync(output), original);
    }
  });

  test('test_orphan_sidecar_preserved_before_first_publication', async (t) => {
    const c = setup(t);
    c.write(c.east, 'person-register.csv', ['person_id'], ['P1']);
    for (const file of exporter.sidecars(c.output)) {
      fs.writeFileSync(file, 'existing');
      await assert.rejects(exporter.build([c.east], c.output), (error) => error.code === 'EEXIST', file);
      assert.equal(fs.readFileSync(file, 'utf8'), 'existing');
      assert.ok(!fs.existsSync(c.output));
      fs.unlinkSync(file);
    }
  });

  test('test_snapshot_rebuild_with_open_wal_reader', async (t) => {
    const c = setup(t);
    c.write(c.east, 'person-register.csv', ['person_id'], ['P1']);
    await exporter.build([c.east], c.output);
    const reader = new sqlite.DatabaseSync(c.output);
    try {
      reader.exec('PRAGMA journal_mode=WAL');
      reader.exec('BEGIN');
      const first = () => Object.values(reader.prepare('SELECT person_id FROM persons').get());
      assert.deepEqual(first(), ['P1']);
      c.write(c.east, 'person-register.csv', ['person_id'], ['P2']);
      await exporter.build([c.east], c.output);
      assert.deepEqual(first(), ['P1']);
      if (POSIX) for (const file of exporter.sidecars(c.output).slice(0, 2)) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      reader.exec('ROLLBACK');
      assert.deepEqual(first(), ['P2']);
    } finally {
      reader.close();
    }
  });

  test('test_busy_database_remains_usable_after_retry', async (t) => {
    const c = setup(t);
    c.write(c.east, 'person-register.csv', ['person_id'], ['P1']);
    await exporter.build([c.east], c.output);
    c.write(c.east, 'person-register.csv', ['person_id'], ['P2']);
    const writer = new sqlite.DatabaseSync(c.output);
    try {
      writer.exec('BEGIN IMMEDIATE');
      await withHooks({ publishTimeout: 0 }, () => assert.rejects(exporter.build([c.east], c.output), PyValueError));
      assert.deepEqual(Object.values(writer.prepare('SELECT person_id FROM persons').get()), ['P1']);
      writer.exec('ROLLBACK');
    } finally {
      writer.close();
    }
    await exporter.build([c.east], c.output);
    assert.deepEqual(c.query('SELECT person_id FROM persons'), [['P2']]);
  });

  test('test_history_errors_and_linked_registers_leave_no_output', async (t) => {
    const c = setup(t);
    c.write(c.east, 'claims-register.csv', ['claim_id'], ['C1']);
    const history = c.write(c.east, 'claims-history.csv', ['claim_id', 'seq', 'text'], ['C1', 'bad', 'Fictional text']);
    await assert.rejects(exporter.build([c.east], c.output), (error) => error instanceof PyValueError && error.message.includes('claims-history.csv:2'));
    assert.ok(!fs.existsSync(c.output));
    fs.unlinkSync(history);
    const source = c.write(c.west, 'person-register.csv', ['person_id'], ['P1']);
    try {
      fs.symlinkSync(source, path.join(c.east, 'person-register.csv'));
    } catch {
      t.skip('symlinks unavailable');
      return;
    }
    await assert.rejects(exporter.build([c.east], c.output), PyValueError);
    assert.ok(!fs.existsSync(c.output));
  });
});
