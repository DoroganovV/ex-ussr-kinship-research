// Перенос test_gedcom_sources.py: поиск источников — не доказательство и не изменение дерева.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { dumps } from '../scripts/py_compat.mjs';
import { runScript, tempDir } from './helpers.mjs';

const GED551 = `0 HEAD
1 GEDC
2 VERS 5.5.1
1 CHAR UTF-8
0 @I1@ INDI
1 NAME Person /One/
1 FAMC @F1@
1 FAMC @FMISSING@
1 BIRT
2 DATE 1900
2 SOUR @S1@
3 PAGE л. 12
2 NOTE See https://example.test/scan?i=75
3 CONC 7&frame=2
3 CONT Фонд 12, оп. 3, д. 4
0 @I2@ INDI
1 NAME Private /Other/
1 NOTE https://private.test/should-not-be-emitted
0 @F1@ FAM
1 HUSB @I2@
1 CHIL @I1@
1 MARR
2 SOUR @S2@
3 PAGE sheet 5
0 @S1@ SOUR
1 TITL Birth register
1 NOTE @N1@
0 @N1@ NOTE shared source note
1 OBJE @M1@
0 @M1@ OBJE
1 FILE /private/archive.jpg
2 _URL https://example.test/media?x=1&i=757
0 @S2@ SOUR
1 TITL Family record
1 NOTE @N2@
0 @N2@ NOTE chain
1 NOTE @N2@
1 NOTE @N404@
0 TRLR
`;

const GED7 = `0 HEAD
1 GEDC
2 VERS 7.0.0
0 @I1@ INDI
1 BIRT
2 SOUR @S1@
3 PAGE image 8
2 SNOTE @N1@
0 @S1@ SOUR
1 TITL Historic record
1 _LINK https://example.test/ark?i=7&foo=2
0 @N1@ SNOTE
1 CONT See https://example.test/notes?id=8
0 TRLR
`;

function setup(t) {
  const tree = path.join(tempDir(t), 'input.ged');
  const write = (text) => fs.writeFileSync(tree, text, 'utf8');
  const run = (...args) => runScript('gedcom_sources.mjs', [tree, ...args]);
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return [result, JSON.parse(result.stdout)];
  };
  return { tree, write, run, ok };
}

const urls = (data) => data.findings.filter((item) => item.kind === 'url').map((item) => item.value);
const count = (data, kind) => data.diagnostics.filter((item) => item.kind === kind).length;
const absent = (result, secrets) => {
  for (const secret of secrets) {
    assert.ok(!result.stdout.includes(secret), secret);
    assert.ok(!result.stderr.includes(secret), secret);
  }
};
const sameSet = (actual, expected) => assert.deepEqual([...new Set(actual)].sort(), [...new Set(expected)].sort());
const isSubset = (small, big) => [...small].every((item) => big.has(item));

describe('GedcomSourcesTest', () => {
  test('test_compact_preserves_all_fields_and_scope', (t) => {
    const c = setup(t);
    for (const tree of [GED551, GED7]) {
      c.write(tree);
      for (const scope of [['--person', '@I1@'], ['--all']]) {
        const normal = c.run(...scope);
        const compact = c.run(...scope, '--compact');
        assert.equal(normal.status, 0, normal.stderr);
        assert.equal(compact.status, 0, compact.stderr);
        const data = JSON.parse(normal.stdout);
        assert.equal(normal.stdout, dumps(data, { indent: 2 }) + '\n');
        assert.deepEqual(JSON.parse(compact.stdout), data);
        assert.ok(compact.stdout.length < normal.stdout.length);
        assert.equal(compact.stdout.split('\n').length - 1, 1);
      }
    }
    assert.equal(c.run('--compact').status, 2);
    assert.equal(c.run('--person', '@I1@', '--compact', '--review').status, 2);
  });

  test('test_selected_person_and_linked_family_preserve_source_context', (t) => {
    const c = setup(t);
    c.write(GED551);
    const before = fs.readFileSync(c.tree);
    const [result, data] = c.ok('--person', '@I1@');
    assert.deepEqual(fs.readFileSync(c.tree), before);
    assert.deepEqual(fs.readdirSync(path.dirname(c.tree)), ['input.ged']);
    assert.deepEqual(data.selection.linked_families, ['@F1@']);
    sameSet(urls(data), ['https://example.test/scan?i=757&frame=2', 'https://example.test/media?x=1&i=757']);
    assert.ok(!result.stdout.includes('should-not-be-emitted'));
    const birth = data.findings.find((item) => item.kind === 'url' && item.value.includes('/scan?'));
    assert.deepEqual(birth.path.map((item) => item.tag), ['INDI', 'BIRT', 'NOTE']);
    const media = data.findings.find((item) => item.kind === 'file');
    assert.deepEqual(media.path.map((item) => item.tag), ['INDI', 'BIRT', 'SOUR', 'SOUR', 'NOTE', 'NOTE', 'OBJE', 'OBJE', 'FILE']);
    const familyCitation = data.findings.find((item) => item.kind === 'citation' && item.value === 'sheet 5');
    assert.equal(familyCitation.owner.selection, 'linked-family');
    assert.equal(familyCitation.owner.members[1].xref, '@I1@');
    sameSet(data.diagnostics.map((item) => item.kind), ['unresolved_family', 'unresolved_reference', 'reference_cycle']);
  });

  test('test_gedcom7_shared_note_and_precise_urls', (t) => {
    const c = setup(t);
    c.write(GED7);
    const [, data] = c.ok('--person', '@I1@');
    assert.equal(data.input.version, '7');
    sameSet(urls(data), ['https://example.test/ark?i=7&foo=2', 'https://example.test/notes?id=8']);
    assert.equal(data.findings.find((item) => item.kind === 'url' && item.value.includes('/notes?')).path.at(-1).xref, '@N1@');
  });

  test('test_shared_note_preserves_local_index_and_family_source', (t) => {
    const c = setup(t);
    let tree = GED7.replace('1 BIRT\n', '1 FAMC @F1@\n1 BIRT\n');
    tree = tree.replace('1 CONT See https://example.test/notes?id=8', '1 CONT Local index: sources/maternal-index.txt');
    tree = tree.replace('0 TRLR', '0 @F1@ FAM\n1 CHIL @I1@\n1 MARR\n2 SOUR @S2@\n0 @S2@ SOUR\n1 OBJE @M1@\n0 @M1@ OBJE\n1 FILE sources/marriage.txt\n0 TRLR');
    c.write(tree);
    const [, data] = c.ok('--person', '@I1@');
    const note = data.findings.find((item) => item.kind === 'note' && item.value.includes('maternal-index.txt'));
    assert.equal(note.owner.xref, '@I1@');
    assert.equal(note.path.at(-1).xref, '@N1@');
    const media = data.findings.find((item) => item.kind === 'file' && item.value === 'sources/marriage.txt');
    assert.equal(media.owner.xref, '@F1@');
  });

  test('test_conc_recovery_preserves_unicode_and_hashes_original', (t) => {
    const c = setup(t);
    const [left, right] = GED551.split('Birth register');
    const encoded = Buffer.concat([Buffer.from(left, 'utf8'), Buffer.from([0xd0]), Buffer.from('\n2 CONC '), Buffer.from([0x90]), Buffer.from(right, 'utf8')]);
    fs.writeFileSync(c.tree, encoded);
    const [, data] = c.ok('--person', '@I1@');
    assert.equal(data.input.sha256, createHash('sha256').update(encoded).digest('hex'));
    assert.ok(data.input.recovered_conc_lines);
    assert.ok(data.findings.some((item) => item.kind === 'citation' && item.value === 'А'));
    assert.deepEqual(fs.readFileSync(c.tree), encoded);
  });

  test('test_requires_explicit_scope_and_reports_ambiguous_xrefs', (t) => {
    const c = setup(t);
    c.write(GED551);
    assert.notEqual(c.run().status, 0);
    assert.notEqual(c.run('--person', '@S1@').status, 0);
    assert.notEqual(c.run('--family', '@MISSING@').status, 0);
    let [, data] = c.ok('--family', '@F1@');
    sameSet(data.findings.map((item) => item.owner.xref), ['@F1@']);
    [, data] = c.ok('--all');
    assert.ok(urls(data).includes('https://private.test/should-not-be-emitted'));
  });

  test('test_explicit_scope_cannot_be_broadened_by_all', (t) => {
    const c = setup(t);
    c.write(GED551);
    for (const [selector, xref] of [['--person', '@I1@'], ['--family', '@F1@']]) {
      const result = c.run(selector, xref, '--all');
      assert.equal(result.status, 2);
      assert.equal(result.stdout, '');
      assert.ok(result.stderr.includes('--all'));
    }
  });

  test('test_refuses_linked_input_without_exposing_the_target', (t) => {
    const c = setup(t);
    const source = path.join(path.dirname(c.tree), 'other.ged');
    fs.writeFileSync(source, GED551, 'utf8');
    try {
      fs.symlinkSync(source, c.tree);
    } catch {
      t.skip('symlinks unavailable');
      return;
    }
    const result = c.run('--all');
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.includes('regular file'));
  });

  test('test_errors_do_not_echo_private_fragments_or_emit_partial_results', (t) => {
    const c = setup(t);
    for (const contents of [GED551 + '0 @I1@ INDI\n', GED551.replace('1 CHAR UTF-8', '1 CHAR ANSEL'), GED551 + 'private confidential line\n']) {
      c.write(contents);
      const result = c.run('--person', '@I1@');
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, '');
      assert.ok(!result.stderr.includes('private confidential'));
    }
  });

  test('test_suppresses_common_secrets_in_urls_and_source_text', (t) => {
    const c = setup(t);
    let tree = GED551.replace('1 TITL Birth register', '1 TITL Фонд 2 password=unguessable https://example.test/record?access_token=secretvalue');
    tree = tree.replace('2 _URL https://example.test/media?x=1&i=757', '2 _URL https://user:pass@example.test/media');
    c.write(tree);
    const [result, data] = c.ok('--person', '@I1@');
    absent(result, ['unguessable', 'secretvalue', 'user:pass']);
    assert.ok(data.findings.some((item) => item.redacted));
    assert.ok(urls(data).includes('https://example.test/scan?i=757&frame=2'));
  });

  test('test_suppresses_secrets_in_malformed_family_pointers_and_metadata', (t) => {
    const c = setup(t);
    let tree = GED551.replace('1 FAMC @FMISSING@', '1 FAMC https://user:pass@example.test/family?token=leaksecret');
    tree = tree.replace('1 HUSB @I2@', '1 HUSB https://example.test/person?password=membersecret');
    c.write(tree);
    const [result, data] = c.ok('--person', '@I1@');
    absent(result, ['user:pass', 'leaksecret', 'membersecret']);
    assert.equal(data.diagnostics.find((item) => item.kind === 'unresolved_family').pointer, '[REDACTED_SENSITIVE_URL]');
    const member = data.findings.find((item) => item.owner.type === 'FAM').owner.members[0];
    assert.equal(member.xref, '[REDACTED_SENSITIVE_URL]');
  });

  test('test_same_document_link_keeps_each_owner_and_frame', (t) => {
    const c = setup(t);
    let tree = GED551.replace('2 SOUR @S2@', '2 SOUR @S1@\n3 PAGE other event\n2 SOUR @S2@');
    tree = tree.replace('1 TITL Birth register', '1 TITL Birth register\n1 _URL https://example.test/book?i=757\n1 _URL https://example.test/book?i=758');
    tree = tree.replace('0 TRLR', '0 @S99@ SOUR\n1 TITL unconnected\n0 TRLR');
    c.write(tree);
    const [, data] = c.ok('--person', '@I1@');
    const books = data.findings.filter((item) => item.kind === 'url' && item.value.includes('/book?'));
    assert.equal(books.length, 4);
    sameSet(books.map((item) => item.value), ['https://example.test/book?i=757', 'https://example.test/book?i=758']);
    sameSet(books.map((item) => item.owner.xref), ['@I1@', '@F1@']);
    assert.deepEqual(data.untraversed_shared_records, [{ xref: '@S99@', type: 'SOUR', line: tree.split('\n').indexOf('0 @S99@ SOUR') + 1 }]);
  });

  test('test_quoted_secrets_bearer_and_camelcase_query_parameters', (t) => {
    const c = setup(t);
    let tree = GED7.replace('1 BIRT', '1 NOTE Password="synthetic word 123" refresh_token=Foo Authorization: Bearer B4r\n1 BIRT');
    tree = tree.replace('1 _LINK https://example.test/ark?i=7&foo=2', '1 _LINK https://example.test/ark?refreshToken=RefreshValue\n'
      + '1 _LINK https://example.test/ark?authToken=AuthValue\n1 _LINK https://example.test/ark?idToken=IdValue');
    c.write(tree);
    const [result, data] = c.ok('--person', '@I1@');
    absent(result, ['synthetic', 'word 123', 'Foo', 'B4r', 'RefreshValue', 'AuthValue', 'IdValue']);
    assert.ok(count(data, 'redacted_value') > 0);
  });

  test('test_secret_parts_of_query_names_never_reach_output', (t) => {
    const c = setup(t);
    const sensitive = ['secret_key', 'access_key', 'aws_access_key_id', 'password_hash', 'refreshToken', 'authToken', 'idToken', 'map_key', 'client-code'];
    const links = sensitive.map((key, index) => `https://example.test/record?${key}=DUMMY${index}`).join(' ');
    const safe = 'https://example.test/record?i=757&frame=3';
    c.write(GED7.replace('1 BIRT', `1 NOTE ${links} ${safe}\n1 BIRT`));
    const [result, data] = c.ok('--person', '@I1@');
    absent(result, sensitive.map((_, index) => `DUMMY${index}`));
    const found = urls(data);
    assert.ok(found.includes(safe));
    assert.ok(!found.some((url) => url.includes('DUMMY')));
    assert.ok(count(data, 'redacted_value') > 0);
  });

  test('test_numeric_archive_code_preserves_full_locator_and_encoded_forms', (t) => {
    const c = setup(t);
    const safe = ['https://example.test/record?archive_code=3&i=572&view=1',
      'https://example.test/record?ARCHIVE_CODE=0003&frame=009#view=1',
      'https://example.test/record?archive%5Fcode=%33&i=007',
      'https://example.test/record?archive_code=3&archive_code=04&i=572'];
    c.write(GED7.replace('1 BIRT', safe.map((url) => '1 NOTE ' + url + '\n').join('') + '1 BIRT'));
    const [, data] = c.ok('--person', '@I1@');
    assert.ok(isSubset(safe, new Set(urls(data))));
  });

  test('test_ambiguous_codes_and_any_mixed_credentials_remain_redacted', (t) => {
    const c = setup(t);
    const blocked = ['https://example.test/r?code=CODEVAL&i=572',
      'https://example.test/r?key=KEYVAL&i=572',
      'https://example.test/r?record_code=RECORDVAL&i=572',
      'https://example.test/r?archive_code=ALPHAVAL&i=572',
      'https://example.test/r?archive_code=%D9%A3&i=572',
      'https://example.test/r?archive_code=1234567890123&i=572',
      'https://example.test/r?archive_code=3&archive_code=BADVAL&i=572',
      'https://example.test/r?archive_code=3&token=TOKENVAL&i=572',
      'https://example.test/r?archive_code=3&i=572&authCode=AUTHCODEVAL',
      'https://example.test/r?archive_code=3&i=572&accessCode=ACCESSCODEVAL',
      'https://example.test/r?archive_code=3&i=572&%2574oken=ENCODEDVAL',
      'https://example.test/r?archive_code=3&i=572&return=https%3A%2F%2Fexample.test%2F%3Ftoken%3DNESTEDVAL',
      'https://example.test/r?archive_code=3&i=572#/viewer?code=FRAGMENTVAL',
      'https://example.test/r?archive_code=3&i=572&sid=SIDVAL',
      'https://example.test/r?archive_code=3#signature=SIGVAL',
      'https://user:PASSVAL@example.test/r?archive_code=3&i=572'];
    c.write(GED7.replace('1 BIRT', blocked.map((url) => '1 NOTE ' + url + '\n').join('') + '1 BIRT'));
    const [result, data] = c.ok('--person', '@I1@');
    absent(result, ['CODEVAL', 'KEYVAL', 'RECORDVAL', 'ALPHAVAL', 'BADVAL', 'TOKENVAL', 'SIGVAL', 'PASSVAL',
      'AUTHCODEVAL', 'ACCESSCODEVAL', 'ENCODEDVAL', 'NESTEDVAL', 'FRAGMENTVAL', 'SIDVAL']);
    const found = new Set(urls(data));
    assert.ok(blocked.every((url) => !found.has(url)));
    assert.equal(count(data, 'redacted_value'), blocked.length);
  });

  test('test_quoted_query_values_never_escape_url_redaction', (t) => {
    const c = setup(t);
    const notes = ['1 NOTE https://example.test/r?archive_code=3&i=572&token="TOKENQUOTED"',
      '1 NOTE https://example.test/r?archive_code=3&i=572&sig="SIGQUOTED"',
      '1 NOTE https://example.test/r?archive_code=3&i=572&authCode="AUTHQUOTED"',
      '1 NOTE https://example.test/r?archive_code=3&i=572&unknown="UNKNOWNQUOTED"',
      '1 NOTE https://example.test/r?archive_code=3&i=572&unknown="UNCLOSEDQUOTED'];
    c.write(GED7.replace('1 BIRT', notes.join('\n') + '\n1 BIRT'));
    const [result, data] = c.ok('--person', '@I1@');
    absent(result, ['TOKENQUOTED', 'SIGQUOTED', 'AUTHQUOTED', 'UNKNOWNQUOTED', 'UNCLOSEDQUOTED']);
    assert.equal(count(data, 'redacted_value'), notes.length);
  });

  test('test_password_containing_url_and_basic_auth_do_not_reappear', (t) => {
    const c = setup(t);
    c.write(GED7.replace('1 BIRT', '1 NOTE password="https://example.test/SECRET_PATH" Authorization: Basic DUMMY\n1 BIRT'));
    const [result, data] = c.ok('--person', '@I1@');
    absent(result, ['SECRET_PATH', 'DUMMY', 'https://example.test/SECRET_PATH']);
    assert.ok(count(data, 'redacted_value') > 0);
    assert.ok(!urls(data).includes('https://example.test/SECRET_PATH'));
  });

  test('test_password_url_with_secondary_secret_never_leaks', (t) => {
    const c = setup(t);
    const notes = ['1 NOTE password=https://example.test/a?archive_code=3&i=572;sig=LEAKSEMICOLON',
      '1 NOTE password=https://example.test/a?archive_code=3&i=572,token=LEAKCOMMA'];
    c.write(GED7.replace('1 BIRT', notes.join('\n') + '\n1 BIRT'));
    const [result, data] = c.ok('--person', '@I1@');
    absent(result, ['LEAKSEMICOLON', 'LEAKCOMMA']);
    assert.ok(count(data, 'redacted_value') >= 2);
  });

  test('test_incomplete_quoted_url_and_auth_codes_do_not_leak', (t) => {
    const c = setup(t);
    const notes = ['1 NOTE https://example.test/a?archive_code=3&i=572&sig="LEAKTRAIL\\',
      '1 NOTE https://example.test/a?archive_code=3&i=572&sig ="LEAKSPACE"',
      '1 NOTE https://example.test/a?i=572&authCode=LEAKAUTH',
      '1 NOTE https://example.test/a?i=572&accessCode=LEAKACCESS'];
    c.write(GED7.replace('1 BIRT', notes.join('\n') + '\n1 BIRT'));
    const [result, data] = c.ok('--person', '@I1@');
    absent(result, ['LEAKTRAIL', 'LEAKSPACE', 'LEAKAUTH', 'LEAKACCESS']);
    assert.ok(count(data, 'redacted_value') >= 4);
    assert.ok(urls(data).includes('https://example.test/ark?i=7&foo=2'));
  });

  test('test_session_query_and_separated_secret_key_assignment', (t) => {
    const c = setup(t);
    c.write(GED7.replace('1 BIRT', '1 NOTE secret_key=TXTSECRET session_id=PLAINTEXTSESSION https://example.test/?session_id=SESSIONSECRET\n1 BIRT'));
    const [result, data] = c.ok('--person', '@I1@');
    absent(result, ['TXTSECRET', 'SESSIONSECRET']);
    assert.ok(!result.stdout.includes('PLAINTEXTSESSION'));
    assert.ok(urls(data).includes('https://example.test/ark?i=7&foo=2'));
  });

  test('test_auth_cont_and_unclosed_password_quote_never_expose_url', (t) => {
    const c = setup(t);
    c.write(GED7.replace('1 BIRT', '1 NOTE Authorization: Basic\n2 CONT DUMMY\n'
      + '1 NOTE password="abc https://example.test/SECRET_PATH def\n2 CONT MORESECRET\n1 BIRT'));
    const [result, data] = c.ok('--person', '@I1@');
    absent(result, ['DUMMY', 'SECRET_PATH', 'MORESECRET']);
    assert.ok(urls(data).includes('https://example.test/ark?i=7&foo=2'));
    assert.ok(count(data, 'redacted_value') > 0);
  });

  test('test_event_famc_and_qualifiers_without_reciprocal_child', (t) => {
    const c = setup(t);
    let tree = GED7.replace('1 BIRT\n', '1 BIRT\n2 FAMC @F2@\n3 STAT DISPROVEN\n3 PEDI ADOPTED\n');
    tree = tree.replace('0 TRLR', '0 @F2@ FAM\n1 HUSB @S1@\n1 CHIL @MISSING@\n1 SOUR @S1@\n0 TRLR');
    c.write(tree);
    const [, data] = c.ok('--person', '@I1@');
    assert.deepEqual(data.selection.linked_families, ['@F2@']);
    assert.ok(data.findings.some((item) => item.owner.xref === '@F2@' && item.value === 'Historic record'));
    sameSet(data.diagnostics.filter((item) => item.kind === 'family_link_qualifier').map((item) => `${item.qualifier}=${item.value}`),
      ['STAT=DISPROVEN', 'PEDI=ADOPTED']);
    assert.equal(count(data, 'unresolved_family_member'), 2);
  });

  test('test_archive_source_text_and_media_translation_context', (t) => {
    const c = setup(t);
    let tree = GED7.replace('1 TITL Historic record', '1 TITL Historic record\n1 AUTH Archivist\n1 PUBL 1902\n1 DATA\n2 TEXT Original description\n1 REPO @R1@\n1 OBJE @M1@');
    tree = tree.replace('0 TRLR', '0 @R1@ REPO\n1 NAME The historical archive\n0 @M1@ OBJE\n1 FILE image.jpg\n2 TRAN\n3 FILE translation.txt\n3 LANG ru\n0 TRLR');
    c.write(tree);
    const [, data] = c.ok('--person', '@I1@');
    const values = new Set(data.findings.map((item) => item.value));
    assert.ok(isSubset(['Archivist', '1902', 'Original description', 'The historical archive', 'translation.txt', 'ru'], values));
    const translation = data.findings.find((item) => item.value === 'translation.txt');
    assert.deepEqual(translation.path.map((item) => item.tag).slice(-4), ['OBJE', 'FILE', 'TRAN', 'FILE']);
    assert.ok(!data.findings.some((item) => item.path.at(-1).tag === 'NAME' && item.owner.type === 'INDI'
      && !item.path.some((part) => part.tag === 'REPO')));
  });

  test('test_other_extension_target_is_not_traversed', (t) => {
    const c = setup(t);
    let tree = GED7.replace('1 BIRT', '1 _CREATOR @U1@\n1 BIRT');
    tree = tree.replace('0 TRLR', '0 @U1@ SUBM\n1 NOTE unrelated private record\n0 TRLR');
    c.write(tree);
    const [result, data] = c.ok('--person', '@I1@');
    assert.ok(!result.stdout.includes('unrelated private record'));
    assert.ok(data.diagnostics.some((item) => item.kind === 'untraversed_pointer_target' && item.target_type === 'SUBM'));
  });

  test('test_review_round_trips_the_scoped_inventory', (t) => {
    const c = setup(t);
    for (const [tree, scope] of [[GED551, ['--person', '@I1@']], [GED7, ['--all']], [GED551, ['--family', '@F1@']],
      [GED551, ['--person', '@I1@', '--person', '@I2@']]]) {
      c.write(tree);
      const normal = c.run(...scope);
      const review = c.run('--review', ...scope);
      assert.equal(normal.status, 0, normal.stderr);
      assert.equal(review.status, 0, review.stderr);
      const expected = JSON.parse(normal.stdout);
      const rows = review.stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
      const header = rows.shift();
      assert.deepEqual(header.path_columns, ['tag', 'line', 'xref?']);
      assert.deepEqual(header.counts, Object.fromEntries(['diagnostics', 'findings', 'contexts', 'untraversed_shared_records']
        .map((key) => [key, Array.isArray(expected[key]) ? expected[key].length : Object.keys(expected[key]).length])));
      const actual = { input: header.input, selection: header.selection, limitations: rows.pop().limitations, findings: [],
        diagnostics: [], contexts: {}, untraversed_shared_records: [] };
      for (const _ of expected.diagnostics) actual.diagnostics.push(rows.shift().diagnostic);
      const seen = new Set();
      let owner = null;
      for (const row of rows) {
        if ('owner' in row) {
          owner = row.owner;
          assert.ok(!seen.has(owner.line));
          seen.add(owner.line);
        } else if ('finding' in row) {
          const item = row.finding;
          assert.equal(item.owner, owner.xref);
          item.path = item.path.map((part) => Object.fromEntries(part.map((value, index) => [['tag', 'line', 'xref'][index], value])));
          actual.findings.push({ ...item, owner });
        } else if ('context_id' in row) actual.contexts[row.context_id] = row.context;
        else actual.untraversed_shared_records.push(row.untraversed_shared_record);
      }
      // Порядок ключей не важен, как при сравнении словарей в Python.
      const canonical = (value) => JSON.parse(JSON.stringify(value, (key, item) => (item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map((name) => [name, item[name]])) : item)));
      assert.deepEqual(canonical(actual), canonical(expected), JSON.stringify(scope));
      assert.ok(review.stdout.length < normal.stdout.length);
      assert.equal(fs.readFileSync(c.tree, 'utf8'), tree);
      assert.deepEqual(fs.readdirSync(path.dirname(c.tree)), ['input.ged']);
    }
  });

  test('test_review_keeps_scope_redactions_and_qualifiers', (t) => {
    const c = setup(t);
    c.write(GED551.replace('1 FAMC @F1@', '1 FAMC @F1@\n2 PEDI adopted\n1 NOTE https://example.test/x?token=hidden-value'));
    for (const args of [[], ['--person', '@I1@', '--all'], ['--person', '@MISSING@']]) {
      const failed = c.run('--review', ...args);
      assert.notEqual(failed.status, 0);
      assert.equal(failed.stdout, '');
    }
    const result = c.run('--review', '--person', '@I1@');
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes('hidden-value'));
    assert.ok(!result.stdout.includes('private.test'));
    for (const expected of ['adopted', 'redacted_value', 'i=757&frame=2']) assert.ok(result.stdout.includes(expected), expected);
  });

  test('test_many_links_share_single_context_without_quadratic_output', (t) => {
    const c = setup(t);
    const links = Array.from({ length: 80 }, (_, index) => `https://example.test/book?i=${index}`).join(' ');
    c.write(GED7.replace('1 BIRT', '1 NOTE ' + 'x'.repeat(4000) + ' ' + links + '\n1 BIRT'));
    const [result, data] = c.ok('--person', '@I1@');
    const matches = data.findings.filter((item) => item.kind === 'url' && item.value.includes('/book?'));
    assert.equal(matches.length, 80);
    assert.equal(new Set(matches.map((item) => item.context_id)).size, 1);
    const context = data.contexts[matches[0].context_id];
    assert.ok(matches.every((item) => context.includes(item.value)));
    assert.ok(result.stdout.length < 100000);
  });

  test('test_utf8_output_and_unicode_paths_in_errors', (t) => {
    const c = setup(t);
    c.write(GED7.replace('1 BIRT', '1 NOTE Пример кириллицы\n1 BIRT'));
    const result = runScript('gedcom_sources.mjs', [c.tree, '--person', '@I1@'], { encoding: 'buffer' });
    assert.equal(result.status, 0, result.stderr.toString('utf8'));
    assert.ok(result.stdout.toString('utf8').includes('Пример кириллицы'));
    const missing = path.join(path.dirname(c.tree), 'несуществующий.ged');
    const failed = runScript('gedcom_sources.mjs', [missing, '--all'], { encoding: 'buffer' });
    assert.notEqual(failed.status, 0);
    assert.ok(failed.stderr.toString('utf8').includes('несуществующий.ged'));
  });
});
