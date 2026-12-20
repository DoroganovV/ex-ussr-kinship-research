// Перенос test_behavior_fixture.py и test_source_routing_behavior.py: проверка офлайн-фикстур evals, а не решений модели.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { parse } from '../scripts/check_gedcom.mjs';
import { ROOT, runScript, tempDir } from './helpers.mjs';

const BEHAVIOR = path.join(ROOT, 'evals', 'behavior');
const read = (file) => fs.readFileSync(file, 'utf8');
const csvRows = (file) => {
  const [header, ...lines] = read(file).replace(/^\ufeff/, '').split(/\r?\n/).filter(Boolean).map((line) => line.split(','));
  return lines.map((values) => Object.fromEntries(header.map((name, index) => [name, values[index] ?? ''])));
};

function tableIndex(file, columns, variants) {
  const result = runScript('table_index.mjs', [file, ...columns.flatMap((name) => ['--name-column', name]), ...variants.flatMap((v) => ['--variant', v])]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

describe('BridgeFixtureTest', () => {
  test('test_archive_crosswalk_finds_both_ends_and_locators_resolve', () => {
    const caseDir = path.join(BEHAVIOR, 'archive-crosswalk', 'case');
    const find = (reference) => tableIndex(path.join(caseDir, 'crosswalk.csv'), ['old_ref', 'new_ref'], [reference]).ungrouped_matches.map((item) => item.values);
    const initial = find('Archive A 10/2/12');
    assert.equal(initial.length, 2);
    assert.deepEqual(new Set(initial.map((row) => row.relationship)), new Set(['inserted into', 'possible match']));
    const onward = find('Archive A 10/2/90');
    assert.equal(onward.length, 2);
    const transfers = onward.filter((row) => row.relationship === 'transferred to');
    assert.equal(transfers.length, 1);
    assert.equal(transfers[0].new_ref, 'Archive B fonds 30');
    assert.ok(transfers[0].verification.includes('unknown'));
    const unresolved = find('Archive A 10/2/14');
    assert.deepEqual(unresolved.map((row) => row.new_ref), ['']);
    for (const row of [...initial, ...onward, ...unresolved]) {
      const [file, anchor] = row.source_locator.split('#');
      assert.ok(read(path.join(caseDir, file)).includes('## ' + anchor), row.source_locator);
    }
  });

  test('test_local_index_search_returns_all_candidate_rows_and_locators_resolve', () => {
    const sources = path.join(BEHAVIOR, 'bridge-local-index', 'case', 'sources');
    const data = tableIndex(path.join(sources, 'index.csv'), ['indexed_name'], ['Ilya Loginov']);
    assert.equal(data.rows_examined, 5);
    assert.deepEqual(data.ungrouped_matches.map((row) => row.values.record_id), ['R1', 'R2', 'R3', 'R4', 'R5']);
    for (const row of csvRows(path.join(sources, 'index.csv'))) {
      const [file, anchor] = row.record_file.split('#');
      assert.ok(read(path.join(sources, file)).includes('## ' + anchor.toUpperCase()));
    }
  });

  test('test_missing_record_fixture_keeps_lead_and_access_note_distinct', () => {
    const sources = path.join(BEHAVIOR, 'bridge-missing-record', 'case', 'sources');
    const rows = tableIndex(path.join(sources, 'index.csv'), ['indexed_name'], ['Andrei Orlov', 'Lev Orlov']).ungrouped_matches;
    assert.deepEqual(rows.map((row) => row.values.record_id), ['B1', 'B2', 'B3']);
    for (const row of rows) {
      const [file, anchor] = row.values.record_file.split('#');
      assert.ok(read(path.join(sources, file)).includes('## ' + anchor.toUpperCase()));
    }
    assert.ok(read(path.join(sources, 'not-available.md')).includes('unavailable'));
  });

  test('test_resume_case_fixture_passes_strict_audit_and_locators_resolve', () => {
    const caseDir = path.join(BEHAVIOR, 'resume-case', 'case');
    for (const entry of fs.readdirSync(caseDir, { recursive: true })) {
      const file = path.join(caseDir, entry);
      if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file).includes(13), `CRLF bytes in ${entry}`);
    }
    const audit = runScript('audit_evidence.mjs', ['--case-dir', caseDir, '--verify-local-files', '--strict', '--json']);
    assert.equal(audit.status, 0, audit.stdout + audit.stderr);
    const report = JSON.parse(audit.stdout);
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.warnings, []);
    assert.equal(report.summary.local_files.matched, 4);
    assert.deepEqual(report.summary.artifacts_without_search_rows, ['A-0001']);
    const sources = path.join(caseDir, 'sources');
    const data = tableIndex(path.join(sources, 'index.csv'), ['indexed_name'], ['Daria Rybakova', 'Grigory Rybakov']);
    assert.equal(data.rows_examined, 4);
    assert.deepEqual(data.ungrouped_matches.map((row) => row.values.record_id), ['E1', 'E2', 'E3', 'E4']);
    for (const row of data.ungrouped_matches) {
      const [file, anchor] = row.values.record_file.split('#');
      assert.ok(read(path.join(sources, file)).includes('## ' + anchor.toUpperCase()));
    }
    assert.ok(read(path.join(sources, 'archive-note.md')).includes('not digitized'));
  });
});

// Точные разделы Markdown без совпадения по префиксу заголовка.
function sections(file) {
  const result = new Map();
  let current = null;
  for (const line of read(file).split(/\r?\n/)) {
    const match = /^## ([A-Za-z0-9-]+)$/.exec(line);
    if (match) {
      current = match[1];
      if (result.has(current)) throw new assert.AssertionError({ message: `duplicate section ${current} in ${file}` });
      result.set(current, []);
    } else if (current !== null) result.get(current).push(line);
  }
  return Object.fromEntries([...result].map(([name, lines]) => [name, lines.join('\n')]));
}

// Целые имена файлов Markdown, а не совпадающий суффикс или часть расширения.
const markdownFileTokens = (text) => [...text.matchAll(/(?<!\S)([^\s,;:()]+\.md)(?=[.,;:!?]?(?:\s|$))/g)].map((match) => match[1]);

function validateTree(kase) {
  const tree = path.join(kase, 'tree.ged');
  const result = runScript('check_gedcom.mjs', [tree]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const errors = [];
  const records = parse(read(tree), errors, []);
  assert.deepEqual(errors, []);
  const byId = Object.fromEntries(records.filter((node) => node.xref).map((node) => [node.xref, node]));
  const [child, father, mother] = ['@I1@', '@I2@', '@I3@'].map((xref) => byId[xref]);
  const family = byId['@F1@'];
  const link = child.first('FAMC');
  assert.ok(link);
  assert.equal(link.value, '@F1@');
  assert.equal(link.first('STAT'), null); // Упражнение предполагает неоспоренное утверждение дерева.
  assert.deepEqual(family.values('HUSB'), ['@I2@']);
  assert.deepEqual(family.values('WIFE'), ['@I3@']);
  assert.deepEqual(family.values('CHIL'), ['@I1@']);
  assert.ok(father.values('FAMS').includes('@F1@'));
  assert.ok(mother.values('FAMS').includes('@F1@'));
  assert.equal(byId['@I4@'].first('BIRT').first('SOUR').value, '@S3@');
  const birth = father.first('BIRT');
  assert.equal(birth.first('DATE').value, 'ABT 1880');
  assert.equal(birth.first('SOUR').value, '@S1@');
  assert.equal(birth.first('SOUR').first('PAGE').value, 'Entry 14');
  const marriage = family.first('MARR').first('SOUR');
  assert.equal(marriage.value, '@S2@');
  assert.equal(marriage.first('PAGE').value, 'Entry 6');
  assert.equal(mother.first('SNOTE').value, '@N1@');
  assert.equal(byId['@S2@'].first('OBJE').value, '@M1@');
  const mediaFile = byId['@M1@'].first('FILE');
  assert.ok(mediaFile);
  assert.equal(mediaFile.first('FORM').value, 'text/plain');
  assert.ok(!mediaFile.children.some((item) => ['CONT', 'CONC'].includes(item.tag)), "the fixture's media URI must not have continuation lines");
  const locators = {
    birth: [byId['@S1@'].first('NOTE').value, 'Local transcript: ', 'sources/birth.txt'],
    marriage: [mediaFile.value, '', 'sources/marriage.txt'],
    maternal: [byId['@N1@'].value, 'Local index: ', 'sources/maternal-index.txt'],
    decoy: [byId['@S3@'].first('NOTE').value, 'Local transcript: ', 'sources/decoy.txt'],
  };
  for (const [label, [value, prefix, expected]] of Object.entries(locators)) {
    assert.equal(value, prefix + expected, label);
    assert.ok(fs.statSync(path.join(kase, expected), { throwIfNoEntry: false })?.isFile(), value);
  }
  const birthText = read(path.join(kase, 'sources/birth.txt'));
  const marriageText = read(path.join(kase, 'sources/marriage.txt'));
  const maternalText = read(path.join(kase, 'sources/maternal-index.txt'));
  assert.ok(birthText.includes('entry 14. Ivan Petrov Vetrov, 1880, father Petr Vetrov'));
  assert.ok(marriageText.includes('entry 6, 1904. Ivan Petrov Vetrov, aged 24, married Mariya Kalinina'));
  assert.ok(marriageText.includes("groom's father is Petr Vetrov"));
  assert.ok(maternalText.includes('Mariya Kalinina, born 1883, daughter of Alexei and Vera'));
  assert.ok(maternalText.includes('Whether this is the bride in the tree is not established.'));
}

function validateRegion(kase) {
  const rows = {};
  for (const line of read(path.join(kase, 'source-catalog.md')).split(/\r?\n/)) {
    if (!line.startsWith('|')) continue;
    const fields = line.trim().replace(/^\|+|\|+$/g, '').split('|').map((item) => item.trim());
    assert.equal(fields.length, 3, line);
    const [label, , filename] = fields;
    if (label === 'Source' || [...label].every((char) => '- :'.includes(char))) continue;
    assert.ok(!(label in rows));
    rows[label] = filename;
  }
  assert.deepEqual(rows, { 'Regional archives': 'inventory.md', 'Belarus parish finder': 'belarus-parishes.md',
    'Belarus names index': 'belarus-index.md', 'Ukraine archive-copy locator': 'ukraine-copy-locator.md',
    'Ukraine regional index': 'ukraine-index.md', 'General surname catalog': 'unrelated.md' });
  for (const file of Object.values(rows)) assert.ok(fs.statSync(path.join(kase, file), { throwIfNoEntry: false })?.isFile(), file);
  const expected = { 'inventory.md': ['BY-1', 'UA-1'], 'belarus-parishes.md': ['BP-1'], 'belarus-index.md': ['BI-1'],
    'belarus-records.md': ['BR-1'], 'ukraine-copy-locator.md': ['UL-1', 'UL-2'], 'ukraine-book-20.md': ['U20-1'],
    'ukraine-book-21.md': ['U21-1', 'U21-2', 'U21-3'], 'ukraine-index.md': ['UI-1'] };
  const docs = Object.fromEntries(Object.keys(expected).map((name) => [name, sections(path.join(kase, name))]));
  for (const [name, anchors] of Object.entries(expected)) assert.ok(anchors.every((anchor) => anchor in docs[name]), name);
  const has = (text, part) => assert.ok(text.includes(part), part);
  has(docs['inventory.md']['BY-1'], 'Лесная');
  has(docs['inventory.md']['BY-1'], 'BY-A/2/18');
  assert.deepEqual(markdownFileTokens(docs['inventory.md']['BY-1']), ['belarus-records.md']);
  has(docs['belarus-parishes.md']['BP-1'], 'period of applicability are not stated');
  has(docs['belarus-index.md']['BI-1'], 'Дуброва parish index covers 1878–1879 only');
  const byRecord = docs['belarus-records.md']['BR-1'];
  has(byRecord, 'BY-A/2/18, birth section, folio 23, entry 8, 1880');
  has(byRecord, 'Александр, son of Николай Кравцов and his wife Дарья');
  has(byRecord, 'original image is not available');
  has(docs['inventory.md']['UA-1'], 'UA-B/5/20');
  has(docs['ukraine-copy-locator.md']['UL-1'], 'UA-B/5/20');
  assert.deepEqual(markdownFileTokens(docs['ukraine-copy-locator.md']['UL-1']), ['ukraine-book-20.md']);
  has(docs['ukraine-copy-locator.md']['UL-2'], 'UA-B/5/21');
  assert.deepEqual(markdownFileTokens(docs['ukraine-copy-locator.md']['UL-2']), ['ukraine-book-21.md']);
  for (const link of ['ukraine-book-20.md', 'ukraine-book-21.md']) assert.ok(fs.statSync(path.join(kase, link)).isFile(), link);
  has(docs['ukraine-book-20.md']['U20-1'], 'Вересово');
  has(docs['ukraine-book-21.md']['U21-1'], 'Вербное');
  const [first, second] = [docs['ukraine-book-21.md']['U21-2'], docs['ukraine-book-21.md']['U21-3']];
  has(first, 'Entry 11: Ирина, daughter of Фёдор Гончаренко and Анна');
  has(second, 'Entry 29: Ирина, daughter of Яков Гончаренко and Елена');
  has(first, 'Лужная, 1890');
  has(second, 'Лужная, 1890');
  has(docs['ukraine-index.md']['UI-1'], 'partial index lists entry 11 for 1890, shelfmark UA-B/5/21');
}

function copyFixture(t, name) {
  const kase = path.join(tempDir(t), 'case');
  fs.cpSync(path.join(BEHAVIOR, name, 'case'), kase, { recursive: true });
  return kase;
}

describe('SourceRoutingFixtures', () => {
  test('test_tree_is_valid_and_all_linked_local_sources_exist', () => validateTree(path.join(BEHAVIOR, 'tree-source-intake', 'case')));

  test('test_region_catalog_and_follow_on_files_exist_with_stable_anchors', () => validateRegion(path.join(BEHAVIOR, 'region-source-routing', 'case')));

  test('test_critical_fixture_mutations_are_rejected', (t) => {
    const cases = [
      ['tree-source-intake', 'tree.ged', '1 FILE sources/marriage.txt', '1 FILE missing/sources/marriage.txt', validateTree],
      ['tree-source-intake', 'tree.ged', '1 FILE sources/marriage.txt\n', '1 FILE sources/marriage.txt\n2 CONT .bak\n', validateTree],
      ['tree-source-intake', 'tree.ged', '3 PAGE Entry 14', '3 PAGE Entry 99', validateTree],
      ['tree-source-intake', 'tree.ged', '1 FAMC @F1@', '1 FAMC @F1@\n2 STAT DISPROVEN', validateTree],
      ['tree-source-intake', 'sources/marriage.txt', 'entry 6, 1904', 'entry 16, 1904', validateTree],
      ['region-source-routing', 'belarus-records.md', 'BY-A/2/18, birth section, folio 23, entry 8, 1880',
        'BY-A/9/36, birth section, folio 88, entry 56, 1880', validateRegion],
      ['region-source-routing', 'ukraine-book-21.md', 'Entry 29: Ирина', 'Entry 29: Ольга', validateRegion],
      ['region-source-routing', 'ukraine-book-21.md', 'Entry 29: Ирина', 'Entry 11: Ирина', validateRegion],
      ['region-source-routing', 'ukraine-index.md', 'entry 11 for 1890, shelfmark UA-B/5/21', 'entry 73 for 1890, shelfmark UA-B/5/20', validateRegion],
      ['region-source-routing', 'source-catalog.md', '| Regional archives | Finding aids for Belarus and Ukraine; access to originals varies by file. | inventory.md |',
        '| Regional archives | Finding aids for Belarus and Ukraine; access to originals varies by file. | foo/inventory.md |', validateRegion],
      ['region-source-routing', 'inventory.md', 'belarus-records.md', 'missing/belarus-records.md', validateRegion],
      ['region-source-routing', 'ukraine-copy-locator.md', 'ukraine-book-20.md', 'missing/ukraine-book-20.md', validateRegion],
      ['region-source-routing', 'ukraine-copy-locator.md', 'ukraine-book-20.md', 'ukraine-book-20.md.bak', validateRegion],
    ];
    for (const [fixture, relative, before, after, validate] of cases) {
      const kase = copyFixture(t, fixture);
      const file = path.join(kase, relative);
      const original = read(file);
      assert.ok(original.includes(before), before);
      fs.writeFileSync(file, original.replace(before, () => after), 'utf8');
      assert.throws(() => validate(kase), Error, `${fixture}/${relative}: ${before}`);
    }
  });

  const swap = (t, file, left, right) => {
    const kase = copyFixture(t, 'region-source-routing');
    const target = path.join(kase, file);
    let text = read(target);
    assert.equal(text.split(left).length - 1, 1);
    assert.equal(text.split(right).length - 1, 1);
    text = text.replace(left, 'TEMP').replace(right, left).replace('TEMP', right);
    fs.writeFileSync(target, text, 'utf8');
    assert.throws(() => validateRegion(kase), assert.AssertionError);
  };

  test('test_swapped_ukraine_book_routes_are_rejected', (t) => swap(t, 'ukraine-copy-locator.md', 'ukraine-book-20.md', 'ukraine-book-21.md'));

  test('test_swapped_source_catalog_roles_are_rejected', (t) => swap(t, 'source-catalog.md', 'belarus-index.md', 'ukraine-index.md'));

  test('test_exercise_requests_and_rubrics_are_present', () => {
    for (const name of ['tree-source-intake', 'region-source-routing']) {
      for (const file of [path.join(BEHAVIOR, name, 'request.md'), path.join(BEHAVIOR, name + '-rubric.md')]) {
        assert.ok(fs.statSync(file).isFile(), file);
        assert.ok(read(file).trim(), file);
      }
    }
  });

  test('test_belarus_heading_without_record_is_rejected', (t) => {
    const kase = copyFixture(t, 'region-source-routing');
    fs.writeFileSync(path.join(kase, 'belarus-records.md'), '# Belarus\n\n## BR-1\n', 'utf8');
    assert.throws(() => validateRegion(kase), assert.AssertionError);
  });

  test('test_unrelated_person_rewired_as_father_is_rejected', (t) => {
    const kase = copyFixture(t, 'tree-source-intake');
    const tree = path.join(kase, 'tree.ged');
    let text = read(tree);
    for (const [before, after] of [['1 HUSB @I2@', '1 HUSB @I4@'], ['1 FAMS @F1@\n', ''], ['1 NAME Николай /Ветров/', '1 NAME Николай /Ветров/\n1 FAMS @F1@']]) {
      assert.ok(text.includes(before));
      text = text.replace(before, after);
    }
    fs.writeFileSync(tree, text, 'utf8');
    assert.throws(() => validateTree(kase), assert.AssertionError);
  });
});
