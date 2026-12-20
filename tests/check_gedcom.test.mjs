// Тесты check_gedcom.mjs на синтетических файлах без семейных данных.
// Запуск: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { checkFile } from '../scripts/check_gedcom.mjs';
import { initCase, runScript, tempDir } from './helpers.mjs';

const HEAD_551 = `0 HEAD
1 SOUR test
1 SUBM @U1@
1 GEDC
2 VERS 5.5.1
2 FORM LINEAGE-LINKED
1 CHAR UTF-8
0 @U1@ SUBM
1 NAME Тест
`;

const FAMILY = `0 @I1@ INDI
1 NAME Иван /Тестов/
1 REFN P-0001
1 FAMS @F1@
0 @I2@ INDI
1 NAME Мария /Тестова/
1 REFN P-0002
1 FAMS @F1@
0 @I3@ INDI
1 NAME Пётр /Тестов/
1 REFN P-0003
1 BIRT
2 DATE ABT 1890
2 SOUR @S1@
1 FAMC @F1@
0 @F1@ FAM
1 HUSB @I1@
1 WIFE @I2@
1 CHIL @I3@
0 @S1@ SOUR
1 TITL Синтетический источник
`;

const HEAD_7 = '0 HEAD\n1 GEDC\n2 VERS 7.0\n';
const gedcom = (body = FAMILY, head = HEAD_551) => head + body + '0 TRLR\n';
const some = (items, predicate, message = JSON.stringify(items)) => assert.ok(items.some(predicate), message);

// Кодировка cp1251 для кириллицы синтетического файла.
function cp1251(text) {
  return Buffer.from([...text].map((char) => {
    const code = char.codePointAt(0);
    if (code < 0x80) return code;
    if (code >= 0x410 && code <= 0x44f) return code - 0x410 + 0xc0;
    if (char === 'Ё') return 0xa8;
    if (char === 'ё') return 0xb8;
    if (char === '№') return 0xb9;
    throw new Error(`нет в cp1251: ${char}`);
  }));
}

function gedcomCase(t) {
  const dir = tempDir(t);
  const check = (text, raw = null, caseDir = null) => {
    const file = path.join(dir, 'tree.ged');
    fs.writeFileSync(file, raw ?? Buffer.from(text, 'utf8'));
    return checkFile(file, caseDir);
  };
  return { dir, check };
}

function assertClean(result) {
  assert.deepEqual(result.errors, [], JSON.stringify(result));
  assert.deepEqual(result.warnings, [], JSON.stringify(result));
}

describe('StructureTest', () => {
  test('test_cli_help_and_json', (t) => {
    const { dir } = gedcomCase(t);
    const file = path.join(dir, 'tree.ged');
    fs.writeFileSync(file, gedcom(), 'utf8');
    let result = runScript('check_gedcom.mjs', ['--help'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('usage:'));
    result = runScript('check_gedcom.mjs', [file, '--json'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assertClean(JSON.parse(result.stdout));
  });

  test('test_valid_551_with_any_line_ending_and_bom', (t) => {
    const { check } = gedcomCase(t);
    const text = gedcom();
    assertClean(check(text));
    assertClean(check('', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text.replaceAll('\n', '\r\n'), 'utf8')])));
    const result = check(text);
    assert.equal(result.version, '5.5.1');
    assert.deepEqual(result.counts, { INDI: 3, FAM: 1, SOUR: 1 });
  });

  test('test_missing_final_line_break', (t) => {
    const { check } = gedcomCase(t);
    some(check(gedcom().replace(/\n+$/, '')).errors, (e) => e.includes('перевода строки'));
  });

  test('test_head_requirements_for_551', (t) => {
    const { check } = gedcomCase(t);
    const { errors } = check(gedcom(FAMILY, '0 HEAD\n1 GEDC\n2 VERS 5.5.1\n'));
    for (const tag of ['SOUR', 'SUBM', 'CHAR', 'FORM']) some(errors, (e) => e.includes(tag), `${tag} ${JSON.stringify(errors)}`);
  });

  test('test_missing_version_and_order_of_records', (t) => {
    const { check } = gedcomCase(t);
    const { errors } = check('0 @I1@ INDI\n0 HEAD\n');
    some(errors, (e) => e.includes('HEAD') && e.includes('первая'));
    some(errors, (e) => e.includes('TRLR'));
    some(errors, (e) => e.includes('VERS'));
  });

  test('test_levels_and_blank_lines', (t) => {
    const { check } = gedcomCase(t);
    const result = check(gedcom(FAMILY.replace('1 TITL', '3 TITL') + '\n'));
    some(result.errors, (e) => e.includes('уровень 3 после уровня 0'));
    some(result.warnings, (w) => w.includes('пустая строка'));
  });

  test('test_xref_rules', (t) => {
    const { check } = gedcomCase(t);
    const { errors } = check(gedcom(FAMILY + '0 @I1@ INDI\n1 NAME Дубль\n0 @1X@ NOTE начальная цифра допустима в 5.5.1\n'));
    some(errors, (e) => e.includes('@I1@ уже объявлен'));
    assert.ok(!errors.some((e) => e.includes('@1X@')), JSON.stringify(errors));
  });

  test('test_unresolved_and_wrong_target', (t) => {
    const { check } = gedcomCase(t);
    const { errors } = check(gedcom(FAMILY.replace('2 SOUR @S1@', '2 SOUR @S9@').replace('1 FAMC @F1@', '1 FAMC @F1@\n1 FAMS @S1@')));
    some(errors, (e) => e.includes('@S9@ не найдена'));
    some(errors, (e) => e.includes('FAMS @S1@ указывает на SOUR'));
  });

  test('test_family_links_must_be_reciprocal', (t) => {
    const { check } = gedcomCase(t);
    some(check(gedcom(FAMILY.replace('1 FAMC @F1@\n', ''))).errors, (e) => e.includes('@F1@ CHIL @I3@') && e.includes('FAMC'));
    some(check(gedcom(FAMILY.replace('1 CHIL @I3@\n', ''))).errors, (e) => e.includes('@I3@ FAMC @F1@'));
  });

  test('test_repeated_header_and_reserved_void_xref_are_errors', (t) => {
    const { check } = gedcomCase(t);
    some(check(gedcom(FAMILY + '0 HEAD\n')).errors, (e) => e.includes('ровно одна запись HEAD'));
    some(check(gedcom('0 @VOID@ INDI\n', HEAD_7)).errors, (e) => e.includes('не как XREF'));
  });

  test('test_deep_extension_tree_does_not_exhaust_recursion', (t) => {
    const { check } = gedcomCase(t);
    let body = '0 @I1@ INDI\n';
    for (let level = 1; level < 1100; level += 1) body += `${level} _DETAIL x\n`;
    assert.deepEqual(check(gedcom(body, HEAD_7)).errors, []);
  });

  test('test_exact_header_and_change_dates', (t) => {
    const { check } = gedcomCase(t);
    const heads = [['5.5.1', HEAD_551.replace('1 SUBM', '1 DATE 1 JAN 2000\n1 SUBM')], ['7', HEAD_7 + '1 DATE 1 JAN 2000\n']];
    const body = FAMILY + '0 @I4@ INDI\n1 CHAN\n2 DATE 2 FEB 2000\n';
    for (const [version, head] of heads) {
      assertClean(check(gedcom(body, head)));
      let result = check(gedcom(body.replace('2 DATE 2 FEB 2000', '2 DATE ABT 2 FEB 2000'), head.replace('1 DATE 1 JAN 2000', '1 DATE JAN 2000')));
      some(result.errors, (e) => e.includes('HEAD.DATE'));
      some(result.errors, (e) => e.includes('CHAN.DATE'));
      assert.deepEqual(result.warnings, []);
      result = check(gedcom(body, head.replace('1 DATE 1 JAN 2000', '1 DATE 15 FEB 1699/00')));
      assert.equal(result.errors.some((e) => e.includes('HEAD.DATE')), version === '7', JSON.stringify(result));
    }
  });

  test('test_other_date_contexts_share_one_manual_review_warning', (t) => {
    const { check } = gedcomCase(t);
    const result = check(gedcom(FAMILY + '0 @S2@ SOUR\n1 DATA\n2 EVEN BIRT\n3 DATE FROM 1800 TO 1900\n2 EVEN DEAT\n3 DATE FROM 1900 TO 2000\n'));
    assert.deepEqual(result.errors, []);
    assert.equal(result.warnings.length, 1);
    assert.equal(result.warnings[0].split('(EVEN)').length - 1, 2);
  });
});

describe('Version551Test', () => {
  const dateErrors = (check, value) => check(gedcom(FAMILY.replace('2 DATE ABT 1890', `2 DATE ${value}`))).errors;

  test('test_unusual_exact_years_warn_without_rejecting_the_file', (t) => {
    const { check } = gedcomCase(t);
    for (const [year, warn] of [['20', true], ['12345', true], ['20/21', true], ['12345/46', true], ['850', false], ['2000', false], ['1699/00', false]]) {
      const head = HEAD_551.replace('1 SUBM', `1 DATE 1 JAN ${year}\n1 SUBM`);
      const result = check(gedcom(FAMILY + `0 @I4@ INDI\n1 CHAN\n2 DATE 2 FEB ${year}\n`, head));
      assert.deepEqual(result.errors, [], year);
      assert.equal(result.warnings.length, warn ? 2 : 0, year);
      for (const context of ['HEAD.DATE', 'CHAN.DATE']) assert.equal(result.warnings.some((w) => w.includes(context)), warn, year);
    }
  });

  test('test_valid_dates', (t) => {
    const { check } = gedcomCase(t);
    for (const value of ['1890', 'MAR 1890', '12 MAR 1890', '@#DJULIAN@ 12 MAR 1890', '1699/00', 'BET 1890 AND 1895', 'FROM 1890 TO 1895',
      'BEF 1900', 'CAL 1890', '(около 1850)', 'INT 1850 (по словам семьи)', '850 B.C.', '@#DHEBREW@ 850 B.C.', '@#DFRENCH R@ 850 B.C.']) {
      assert.deepEqual(dateErrors(check, value), [], value);
    }
  });

  test('test_invalid_dates', (t) => {
    const { check } = gedcomCase(t);
    for (const value of ['около 1850', '1890-03-12', '12.03.1890', '32 MAR 1890', 'ABT', 'ABT 1850 г.']) {
      some(dateErrors(check, value), (e) => e.includes('дата') && e.includes('GEDCOM 5.5.1'), value);
    }
  });

  test('test_line_length_and_at_sign', (t) => {
    const { check } = gedcomCase(t);
    const result = check(gedcom(FAMILY + '0 @N1@ NOTE ' + 'x'.repeat(260) + '\n1 CONT адрес a@b\n1 CONT a@@b @#DJULIAN@\n'));
    some(result.errors, (e) => e.includes('в 5.5.1 не больше 255'));
    assert.equal(result.warnings.filter((w) => w.includes('одиночный @')).length, 1, JSON.stringify(result.warnings));
  });

  test('test_conc_split_at_space', (t) => {
    const { check } = gedcomCase(t);
    some(check(gedcom(FAMILY + '0 @N1@ NOTE начало \n1 CONC продолжение\n')).warnings, (w) => w.includes('CONC разрывает текст на пробеле'));
  });

  test('test_non_ascii_needs_utf8_char', (t) => {
    const { check } = gedcomCase(t);
    some(check(gedcom(FAMILY, HEAD_551.replace('CHAR UTF-8', 'CHAR ANSEL'))).errors, (e) => e.includes('HEAD.CHAR'));
  });

  test('test_not_utf8', (t) => {
    const { check } = gedcomCase(t);
    some(check('', cp1251(gedcom())).errors, (e) => e.includes('не в UTF-8'));
  });

  // Файл CRLF, заметка которого перенесена по числу байтов в указанных местах.
  function splitNote(tag, ...cuts) {
    const note = Buffer.from('Записано со слов соседей, дом № 5', 'utf8');
    const before = Buffer.from(gedcom(FAMILY, HEAD_551).replace(/0 TRLR\n$/, '').replaceAll('\n', '\r\n'), 'utf8');
    const bounds = [0, ...cuts, note.length];
    const pieces = bounds.slice(0, -1).map((start, index) => note.subarray(start, bounds[index + 1]));
    const separator = Buffer.from(`\r\n1 ${tag} `);
    const wrapped = Buffer.concat(pieces.flatMap((piece, index) => (index ? [separator, piece] : [piece])));
    return Buffer.concat([before, Buffer.from('0 @N1@ NOTE '), wrapped, Buffer.from('\r\n0 TRLR\r\n')]);
  }

  test('test_utf8_character_split_across_conc_is_joined', (t) => {
    const { dir, check } = gedcomCase(t);
    const raw = splitNote('CONC', 9); // Внутри «с» в «Записано».
    const result = check('', raw);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.counts, { INDI: 3, FAM: 1, SOUR: 1 });
    assert.equal(result.warnings.length, 1, JSON.stringify(result.warnings));
    assert.ok(result.warnings[0].includes('CONC делит многобайтовый символ UTF-8'));
    assert.ok(result.warnings[0].includes('Строки 32.'));
    assert.deepEqual(fs.readFileSync(path.join(dir, 'tree.ged')), raw);
  });

  test('test_consecutive_conc_splits_after_a_space', (t) => {
    const { check } = gedcomCase(t);
    // Первый разрез после пробела внутри «с», второй — внутри трёхбайтового «№».
    const result = check('', splitNote('CONC', 32, 56));
    assert.deepEqual(result.errors, []);
    assert.equal(result.warnings.length, 1, JSON.stringify(result.warnings));
    assert.ok(result.warnings[0].includes('Строки 32, 33.'));
  });

  test('test_utf8_character_split_across_cont_is_not_utf8', (t) => {
    const { check } = gedcomCase(t);
    some(check('', splitNote('CONT', 9)).errors, (e) => e.includes('не в UTF-8'));
  });

  test('test_unfinished_character_before_conc_keeps_its_offset', (t) => {
    const { check } = gedcomCase(t);
    const raw = Buffer.concat([Buffer.from(gedcom(FAMILY).replace(/0 TRLR\n$/, ''), 'utf8'), Buffer.from('0 @N1@ NOTE abc\xd0\n1 CONC xyz\n0 TRLR\n', 'latin1')]);
    const offset = raw.indexOf(Buffer.from('abc\xd0', 'latin1')) + 3;
    assert.deepEqual(check('', raw).errors, [`файл не в UTF-8 (байт ${offset}); проверка читает только UTF-8`]);
  });

  test('test_later_invalid_byte_keeps_its_file_offset_with_bom', (t) => {
    const { check } = gedcomCase(t);
    let raw = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), splitNote('CONC', 9)]);
    const trailer = Buffer.from('0 TRLR\r\n');
    const at = raw.lastIndexOf(trailer);
    raw = Buffer.concat([raw.subarray(0, at), Buffer.from('0 @N2@ NOTE bad\xff\r\n', 'latin1'), trailer]);
    const offset = raw.indexOf(0xff);
    assert.deepEqual(check('', raw).errors, [`файл не в UTF-8 (байт ${offset}); проверка читает только UTF-8`]);
  });

  test('test_split_before_unrelated_or_unsupported_conc_stays_invalid', (t) => {
    const { check } = gedcomCase(t);
    const raw = splitNote('CONC', 9).toString('latin1');
    for (const [name, invalid] of Object.entries({
      'unrelated sibling': raw.replace('0 @N1@ NOTE ', '1 NOTE '),
      'GEDCOM 7': raw.replace('2 VERS 5.5.1', '2 VERS 7.0'),
      'declared non-UTF-8': raw.replace('1 CHAR UTF-8', '1 CHAR ANSEL'),
    })) {
      const result = check('', Buffer.from(invalid, 'latin1'));
      some(result.errors, (e) => e.includes('не в UTF-8'), name);
      assert.deepEqual(result.warnings, [], name);
    }
  });
});

describe('Version7Test', () => {
  test('test_valid_7', (t) => {
    const { check } = gedcomCase(t);
    const result = check(gedcom((FAMILY + '0 @I4@ INDI\n1 FAMC @VOID@\n').replace('ABT 1890', 'JULIAN 12 MAR 1890'), HEAD_7));
    assert.equal(result.version, '7');
    assertClean(result);
  });

  test('test_rules_specific_to_7', (t) => {
    const { check } = gedcomCase(t);
    const body = FAMILY.replace('ABT 1890', '(около 1890)') + '0 @N1@ SNOTE начало\n1 CONC конец\n0 @n2@ SNOTE @ в начале\n';
    const { errors } = check(gedcom(body, HEAD_7));
    some(errors, (e) => e.includes('дата') && e.includes('GEDCOM 7'));
    some(errors, (e) => e.includes('CONC нет в GEDCOM 7'));
    some(errors, (e) => e.includes('недопустимый XREF @n2@'));
    some(errors, (e) => e.includes('начальный @ удваивают'));
  });

  test('test_shared_note_uses_snote_in_7', (t) => {
    const { check } = gedcomCase(t);
    const body = '0 @I1@ INDI\n1 NOTE @N1@\n0 @N1@ NOTE общая заметка\n';
    some(check(gedcom(body, HEAD_7)).errors, (e) => e.includes('используют SNOTE'));
    assertClean(check(gedcom(body.replaceAll('NOTE', 'SNOTE'), HEAD_7)));
  });

  test('test_disproven_child_link_needs_no_asserted_reverse_child', (t) => {
    const { check } = gedcomCase(t);
    assertClean(check(gedcom('0 @I1@ INDI\n1 FAMC @F1@\n2 STAT DISPROVEN\n0 @F1@ FAM\n', HEAD_7)));
  });
});

describe('RegisterTest', () => {
  function registerCase(t) {
    const base = gedcomCase(t);
    const kase = initCase(base.dir);
    const add = (name, values) => {
      const file = path.join(kase, name);
      const header = fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].replace(/^﻿/, '').split(',');
      fs.appendFileSync(file, header.map((column) => values[column] ?? '').join(',') + '\n', 'utf8');
    };
    const relation = (id, a, kind, b, status) => add('relationship-register.csv', {
      relationship_id: id, person_a_id: a, relationship_type: kind, person_b_id: b, status,
    });
    for (const id of ['P-0001', 'P-0002', 'P-0003']) add('person-register.csv', { person_id: id, living_status: 'deceased' });
    return { ...base, kase, add, relation, checkCase: (text) => base.check(text, null, kase) };
  }

  test('test_established_links_pass', (t) => {
    const c = registerCase(t);
    c.relation('R-0001', 'P-0001', 'spouse-of', 'P-0002', 'single-source');
    c.relation('R-0002', 'P-0001', 'parent-of', 'P-0003', 'corroborated');
    c.relation('R-0003', 'P-0002', 'parent-of', 'P-0003', 'single-source');
    assertClean(c.checkCase(gedcom()));
  });

  test('test_hypothesis_and_missing_links_are_errors', (t) => {
    const c = registerCase(t);
    c.relation('R-0001', 'P-0001', 'spouse', 'P-0002', 'hypothesis');
    c.relation('R-0002', 'P-0001', 'parent-of', 'P-0003', 'hypothesis');
    const { errors } = c.checkCase(gedcom());
    some(errors, (e) => e.includes('пара P-0001 и P-0002') && e.includes('hypothesis'));
    some(errors, (e) => e.includes('P-0001 parent-of P-0003') && e.includes('hypothesis'));
    some(errors, (e) => e.includes('P-0002 parent-of P-0003 нет'));
  });

  test('test_existing_spouse_spelling_is_compared', (t) => {
    const c = registerCase(t);
    c.relation('R-0001', 'P-0002', 'spouse', 'P-0001', 'single-source');
    c.relation('R-0002', 'P-0001', 'parent-of', 'P-0003', 'single-source');
    c.relation('R-0003', 'P-0002', 'parent-of', 'P-0003', 'single-source');
    assertClean(c.checkCase(gedcom()));
  });

  test('test_sibling_row_cannot_establish_a_couple', (t) => {
    const c = registerCase(t);
    c.relation('R-0001', 'P-0001', 'sibling-of', 'P-0002', 'corroborated');
    c.relation('R-0002', 'P-0001', 'parent-of', 'P-0003', 'single-source');
    c.relation('R-0003', 'P-0002', 'parent-of', 'P-0003', 'single-source');
    const result = c.checkCase(gedcom());
    assert.deepEqual(result.errors, []);
    some(result.warnings, (w) => w.includes('нет строки spouse-of или spouse') && w.includes('R-0001 (sibling-of)'));
  });

  test('test_ambiguous_refn_and_duplicate_register_ids_are_diagnosed', (t) => {
    const c = registerCase(t);
    some(c.checkCase(gedcom(FAMILY.replace('1 REFN P-0001', '1 REFN P-0001\n1 REFN P-0002'))).errors, (e) => e.includes('несколько REFN'));
    c.add('person-register.csv', { person_id: 'P-0001', living_status: 'deceased' });
    some(c.checkCase(gedcom()).errors, (e) => e.includes('дублирующиеся person_id'));
  });

  test('test_malformed_register_returns_diagnostics', (t) => {
    const c = registerCase(t);
    const file = path.join(c.kase, 'relationship-register.csv');
    fs.writeFileSync(file, 'relationship_id,status\nR-0001,single-source\n', 'utf8');
    some(c.checkCase(gedcom()).errors, (e) => e.includes('отсутствуют колонки'));
    fs.writeFileSync(file, 'relationship_id,person_a_id,relationship_type,person_b_id,status\nR-0001,P-0001,parent-of,P-0003,single-source,extra\n', 'utf8');
    some(c.checkCase(gedcom()).errors, (e) => e.includes('больше полей'));
  });

  test('test_birth_pedigree_compares_parent_links_in_both_versions', (t) => {
    const c = registerCase(t);
    c.relation('R-0001', 'P-0001', 'spouse-of', 'P-0002', 'single-source');
    c.relation('R-0002', 'P-0001', 'parent-of', 'P-0003', 'single-source');
    for (const [head, pedigree] of [[HEAD_551, 'birth'], [HEAD_7, 'BIRTH']]) {
      const result = c.checkCase(gedcom(FAMILY.replace('1 FAMC @F1@\n', `1 FAMC @F1@\n2 PEDI ${pedigree}\n`), head));
      some(result.errors, (e) => e.includes('P-0002 parent-of P-0003 нет'));
      assert.deepEqual(result.warnings, [], pedigree);
    }
  });

  test('test_qualified_parent_link_requires_review_for_that_child', (t) => {
    const c = registerCase(t);
    c.relation('R-0001', 'P-0001', 'spouse-of', 'P-0002', 'single-source');
    c.add('relationship-register.csv', { relationship_id: 'R-0002', person_a_id: 'P-0001', relationship_type: 'parent-of',
      person_b_id: 'P-0003', biological_legal_household: 'legal', status: 'single-source' });
    c.add('person-register.csv', { person_id: 'P-0004', living_status: 'deceased' });
    const secondChild = '0 @I4@ INDI\n1 REFN P-0004\n1 FAMC @F1@\n2 PEDI birth\n';
    for (const extra of ['1 FAMC @F1@\n2 PEDI adopted\n', '1 FAMC @F1@\n2 PEDI birth\n2 STAT challenged\n',
      '1 FAMC @F1@\n2 PEDI birth\n1 ADOP\n2 FAMC @F1@\n3 ADOP HUSB\n']) {
      const body = FAMILY.replace('1 FAMC @F1@\n', extra).replace('1 CHIL @I3@\n', '1 CHIL @I3@\n1 CHIL @I4@\n');
      const result = c.checkCase(gedcom(body + secondChild));
      assert.ok(!result.errors.some((e) => e.includes('parent-of P-0003')), JSON.stringify(result));
      some(result.errors, (e) => e.includes('parent-of P-0004 нет'));
      some(result.warnings, (w) => w.includes('CHIL @I3@') && w.includes('этого ребёнка пропущена'));
    }
  });

  test('test_warnings', (t) => {
    const c = registerCase(t);
    c.add('person-register.csv', { person_id: 'P-0004', living_status: 'unknown' });
    c.relation('R-0002', 'P-0001', 'parent-of', 'P-0003', 'single-source');
    c.relation('R-0003', 'P-0002', 'parent-of', 'P-0003', 'single-source');
    c.relation('R-0004', 'P-0001', 'parent-of', 'P-0004', 'single-source');
    let body = FAMILY.replace('2 SOUR @S1@\n', '') + '0 @I4@ INDI\n1 REFN P-0004\n0 @I5@ INDI\n';
    body = body.replace('1 REFN P-0001\n', '1 REFN P-0001\n1 DEAT Y\n2 NOTE дата не установлена\n');
    const { warnings } = c.checkCase(gedcom(body));
    for (const text of ['для пары P-0001 и P-0002 нет строки spouse-of или spouse', 'R-0004', 'living_status unknown',
      '@I3@ BIRT с датой или местом без SOUR', 'не сверены: @I5@']) {
      some(warnings, (w) => w.includes(text), `${text} ${JSON.stringify(warnings)}`);
    }
    assert.ok(!warnings.some((w) => w.includes('@I1@ DEAT')), JSON.stringify(warnings));
  });

  test('test_cli', (t) => {
    const c = registerCase(t);
    const file = path.join(c.dir, 'tree.ged');
    fs.writeFileSync(file, gedcom(), 'utf8');
    let proc = runScript('check_gedcom.mjs', [file]);
    assert.equal(proc.status, 0, proc.stderr);
    assert.ok(proc.stdout.includes('Версия: 5.5.1'));
    fs.writeFileSync(file, gedcom(FAMILY.replace('@S1@\n1 FAMC', '@S9@\n1 FAMC')), 'utf8');
    proc = runScript('check_gedcom.mjs', [file, '--json']);
    assert.equal(proc.status, 1, proc.stderr);
    proc = runScript('check_gedcom.mjs', [path.join(c.dir, 'missing.ged')]);
    assert.equal(proc.status, 2, proc.stderr);
    proc = runScript('check_gedcom.mjs', [file, '--case-dir', c.dir]);
    assert.equal(proc.status, 2, proc.stderr);
  });
});

// --- Схема GEDCOM 7, таблица --id-map и противоречивые статусы (upstream 1.80) ---

describe('Upstream180Version7', () => {
  test('test_submitter_pointer_to_record_declared_in_schema', (t) => {
    const { check } = gedcomCase(t);
    const body = '0 @U1@ _USER\n1 NAME Submitter\n0 @I1@ INDI\n1 SUBM @U1@\n';
    const schema = HEAD_7 + '1 SCHMA\n2 TAG _USER https://gedcom.io/terms/v7/record-SUBM\n';
    // Подструктура может использовать тот же тег расширения, что и запись.
    assertClean(check(gedcom(body, schema + '2 TAG _USER https://gedcom.io/terms/v7/SUBM\n')));
    for (const head of [HEAD_7, schema.replace('record-SUBM', 'SUBM'), schema.replace('record-SUBM', 'record-SOUR'),
      schema + '2 TAG _USER https://gedcom.io/terms/v7/record-SOUR\n']) {
      some(check(gedcom(body, head)).errors, (e) => e.includes('указывает на _USER, ожидается SUBM'), head);
    }
  });
});

describe('Upstream180Register', () => {
  function registerCase(t) {
    const dir = tempDir(t);
    const kase = initCase(dir);
    const add = (name, values) => {
      const file = path.join(kase, name);
      const header = fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].replace(/^\ufeff/, '').split(',');
      fs.appendFileSync(file, header.map((column) => values[column] ?? '').join(',') + '\n', 'utf8');
    };
    const relation = (id, a, kind, b, status) => add('relationship-register.csv', {
      relationship_id: id, person_a_id: a, relationship_type: kind, person_b_id: b, status,
    });
    for (const id of ['P-0001', 'P-0002', 'P-0003']) add('person-register.csv', { person_id: id, living_status: 'deceased' });
    const tree = path.join(dir, 'tree.ged');
    const checkCase = (text) => {
      fs.writeFileSync(tree, text, 'utf8');
      return checkFile(tree, kase);
    };
    const mappedCheck = (text, csvText) => {
      const mapping = path.join(dir, 'identities.csv');
      fs.writeFileSync(tree, text, 'utf8');
      fs.writeFileSync(mapping, csvText, 'utf8');
      const [beforeTree, beforeMap] = [fs.readFileSync(tree), fs.readFileSync(mapping)];
      const result = checkFile(tree, kase, mapping);
      assert.deepEqual(fs.readFileSync(tree), beforeTree);
      assert.deepEqual(fs.readFileSync(mapping), beforeMap);
      return result;
    };
    return { dir, kase, add, relation, tree, checkCase, mappedCheck };
  }
  const withoutRefn = (body = FAMILY) => ['P-0001', 'P-0002', 'P-0003'].reduce((text, person) => text.replace(`1 REFN ${person}\n`, ''), body);
  const FULL_MAP = 'xref,person_id\n@I1@,P-0001\n@I2@,P-0002\n@I3@,P-0003\n';

  test('test_explicit_map_reconciles_export_without_refn', (t) => {
    const c = registerCase(t);
    c.relation('R-0001', 'P-0001', 'spouse-of', 'P-0002', 'single-source');
    c.add('relationship-register.csv', { relationship_id: 'R-0002', person_a_id: 'P-0001', relationship_type: 'parent-of',
      person_b_id: 'P-0003', status: 'hypothesis', supporting_artifact_ids: 'A-0001', contradicting_artifact_ids: 'A-0002' });
    c.relation('R-0003', 'P-0002', 'parent-of', 'P-0003', 'single-source');
    const result = c.mappedCheck(gedcom(withoutRefn()), FULL_MAP);
    some(result.errors, (e) => e.includes('P-0001 parent-of P-0003') && e.includes('hypothesis'));
    some(result.errors, (e) => e.includes('R-0002'));
    some(result.errors, (e) => e.includes('A-0001') && e.includes('A-0002'));
    assert.ok(!result.errors.some((e) => e.includes('P-0002 parent-of P-0003')), JSON.stringify(result));
  });

  test('test_invalid_map_stops_register_reconciliation', (t) => {
    const c = registerCase(t);
    for (const mapping of ['xref,person_id\n@I1@,P-0001\n@I1@,P-0002\n', 'xref,person_id\n@I1@,P-0001\n@I2@,P-0001\n',
      'xref,person_id\n@I9@,P-0001\n', 'xref,person_id\n@I1@,P-9999\n', 'xref,xref,person_id\n@I1@,@I2@,P-0001\n']) {
      const result = c.mappedCheck(gedcom(), mapping);
      assert.ok(result.errors.length, mapping);
      some(result.warnings, (w) => w.includes('сверка с реестрами пропущена'), mapping);
      assert.ok(!result.errors.some((e) => e.includes('parent-of')), mapping);
    }
  });

  test('test_map_conflicting_with_refn_is_not_silently_preferred', (t) => {
    const result = registerCase(t).mappedCheck(gedcom(), 'xref,person_id\n@I1@,P-0002\n');
    some(result.errors, (e) => e.includes('противоречит таблице'));
    some(result.warnings, (w) => w.includes('сверка с реестрами пропущена'));
  });

  test('test_partial_map_does_not_match_unmapped_names', (t) => {
    const body = FAMILY.replace('1 REFN P-0002\n', '').replace('1 REFN P-0003\n', '');
    const result = registerCase(t).mappedCheck(gedcom(body), 'xref,person_id\n@I1@,P-0001\n');
    some(result.warnings, (w) => w.includes('@I2@') && w.includes('@I3@'));
    assert.ok(!result.errors.some((e) => e.includes('parent-of')));
  });

  test('test_map_without_case_dir_is_rejected', (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, 'tree.ged');
    fs.writeFileSync(file, gedcom(), 'utf8');
    assert.ok(checkFile(file, null, path.join(dir, 'map.csv')).errors.includes('--id-map требует --case-dir'));
  });

  test('test_cli_map_reports_hypothesis_without_changing_tree', (t) => {
    const c = registerCase(t);
    c.relation('R-0001', 'P-0001', 'spouse-of', 'P-0002', 'single-source');
    c.relation('R-0002', 'P-0001', 'parent-of', 'P-0003', 'hypothesis');
    c.relation('R-0003', 'P-0002', 'parent-of', 'P-0003', 'single-source');
    const mapping = path.join(c.dir, 'map.csv');
    fs.writeFileSync(c.tree, gedcom(withoutRefn()), 'utf8');
    fs.writeFileSync(mapping, FULL_MAP, 'utf8');
    const before = fs.readFileSync(c.tree);
    const run = runScript('check_gedcom.mjs', [c.tree, '--case-dir', c.kase, '--id-map', mapping, '--json']);
    assert.equal(run.status, 1, run.stderr);
    some(JSON.parse(run.stdout).errors, (e) => e.includes('R-0002') && e.includes('hypothesis'));
    assert.deepEqual(fs.readFileSync(c.tree), before);
  });

  test('test_conflicting_spouse_statuses_are_visible', (t) => {
    const c = registerCase(t);
    c.relation('R-0001', 'P-0001', 'spouse-of', 'P-0002', 'single-source');
    c.relation('R-0004', 'P-0001', 'spouse-of', 'P-0002', 'contradicted');
    c.relation('R-0002', 'P-0001', 'parent-of', 'P-0003', 'single-source');
    c.relation('R-0003', 'P-0002', 'parent-of', 'P-0003', 'single-source');
    some(c.checkCase(gedcom()).warnings, (w) => w.includes('R-0001') && w.includes('R-0004') && w.includes('contradicted'));
  });

  test('test_conflicting_parent_statuses_warn_with_register_ids', (t) => {
    const c = registerCase(t);
    c.relation('R-0001', 'P-0001', 'spouse-of', 'P-0002', 'single-source');
    c.relation('R-0002', 'P-0002', 'parent-of', 'P-0003', 'single-source');
    c.relation('R-0003', 'P-0001', 'parent-of', 'P-0003', 'contradicted');
    c.relation('R-0004', 'P-0003', 'parent-of', 'P-0002', 'contradicted');
    let result = c.checkCase(gedcom());
    some(result.errors, (e) => e.includes('P-0001 parent-of P-0003') && e.includes('contradicted'));
    assert.deepEqual(result.warnings, []);
    c.relation('R-0005', 'P-0001', 'parent-of', 'P-0003', 'corroborated');
    result = c.checkCase(gedcom());
    assert.deepEqual(result.errors, []);
    assert.equal(result.warnings.length, 1, JSON.stringify(result));
    for (const text of ['P-0001 parent-of P-0003', 'R-0003 (contradicted)', 'R-0005 (corroborated)']) assert.ok(result.warnings[0].includes(text));
  });
});
