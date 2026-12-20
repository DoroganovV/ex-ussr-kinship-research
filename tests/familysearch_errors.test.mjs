// Перенос test_familysearch_errors.py и test_familysearch_principal.py.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { browserImport, fsUrl } from '../scripts/familysearch_browser.mjs';
import { SourceError } from '../scripts/research_common.mjs';
import { runScript, tempDir } from './helpers.mjs';

process.env.KINSHIP_LANG = 'en'; // Проверки цитируют английские сообщения.
const PAGE = 'https://www.familysearch.org/en/search/record/results';
const ARK = 'https://www.familysearch.org/ark:/61903/';
const envFor = (lang) => ({ KINSHIP_LANG: lang, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) });

const fragment = (...rows) => ({ url: PAGE, captured_at: '2026-12-05T10:00:00Z', scope: { description: 'test' }, index_state: 'indexed', rows });
const row = (url, name = 'Anna Example', extra = {}) => ({ url, name, text: name, ...extra });
const cp1251 = (text) => Buffer.from([...text].map((char) => {
  const code = char.codePointAt(0);
  return code >= 0x410 && code <= 0x44f ? code - 0x410 + 0xc0 : code;
}));

function setup(t) {
  const folder = tempDir(t);
  const write = (name, content) => {
    const file = path.join(folder, name);
    fs.writeFileSync(file, Buffer.isBuffer(content) ? content : JSON.stringify(content), Buffer.isBuffer(content) ? undefined : 'utf8');
    return file;
  };
  const runCli = (...files) => {
    const result = runScript('familysearch.mjs', ['browser-import', ...files], { env: envFor('en') });
    assert.equal(result.status, 1, result.stdout);
    assert.ok(!result.stderr.includes('    at '), result.stderr);
    return result.stderr;
  };
  return { folder, write, runCli };
}

const messageOf = (action) => {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof SourceError, String(error));
    return error.message;
  }
  throw new assert.AssertionError({ message: 'SourceError expected' });
};

describe('FragmentErrors', () => {
  test('test_unreadable_files_name_the_file_and_reason', (t) => {
    const c = setup(t);
    const good = c.write('good.json', fragment(row(ARK + '1:1:AAAA-BBB')));
    const broken = c.write('broken.json', Buffer.from('{"url": '));
    const legacy = c.write('legacy.json', cp1251(JSON.stringify(fragment(row(ARK + '1:1:AAAA-BBB', 'Анна')))));
    const missing = path.join(c.folder, 'missing.json');
    const stderr = c.runCli(good, broken, legacy, missing);
    for (const expected of ['problems in the fragments: 3', `${broken}: invalid JSON at line 1`, `${legacy}: not UTF-8 text`,
      `${missing}: cannot read the file`]) assert.ok(stderr.includes(expected), `${expected}\n${stderr}`);
  });

  test('test_every_bad_row_is_reported_with_its_place', (t) => {
    const c = setup(t);
    const first = c.write('first.json', fragment(row(ARK + '1:1:AAAA-BBB'), row(ARK + '1:1:CCCC-DDD', '')));
    const second = c.write('second.json', fragment(row(ARK + '1:1:EEEE-FFF', 'Anna Example', { image_url: ARK + '1:1:GGGG-HHH' })));
    const message = messageOf(() => browserImport([first, second], []));
    assert.ok(message.includes(`${first}, rows[1]: a browser row needs`), message);
    assert.ok(message.includes(`${second}, rows[0]: image_url: a FamilySearch image link (3:1:…) is expected`), message);
    assert.ok(!message.includes('rows[0]: a browser row'), message);
  });

  test('test_link_kinds_are_explained', (t) => {
    const c = setup(t);
    const cases = { '2:1:TEST-GENEALOGY': 'submitted genealogy', '4:1:TEST-PERSON': 'Family Tree person', '1:2:TEST-RECORD': 'whole record',
      '1:1:..': 'record link (1:1:…) is expected', '3:1:TEST-IMAGE': 'record link (1:1:…) is expected' };
    for (const [suffix, expected] of Object.entries(cases)) {
      const file = c.write('kind.json', fragment(row(ARK + suffix)));
      assert.ok(messageOf(() => browserImport([file], [])).includes(expected), suffix);
    }
    for (const value of [null, 42, 'http://www.familysearch.org/ark:/61903/1:1:AAAA-BBB', 'https://[::1']) {
      assert.throws(() => fsUrl(value, '1:1'), SourceError, String(value));
    }
  });

  test('test_invalid_link_diagnostics_do_not_echo_access_secrets', () => {
    for (const value of ['https://username:secret@www.familysearch.org/ark:/61903/1:1:TEST-ROW', ARK + '2:1:TEST-GENEALOGY?access_token=secret#secret']) {
      const message = messageOf(() => fsUrl(value, '1:1'));
      assert.ok(!message.includes('secret'), message);
      assert.ok(!message.includes('username'), message);
    }
  });

  test('test_decoded_input_errors_are_file_scoped_without_tracebacks', (t) => {
    const c = setup(t);
    const escaped = JSON.stringify(fragment(row(ARK + '1:1:TEST-ROW', '\ud800')));
    const surrogate = c.write('surrogate.json', Buffer.from(escaped, 'ascii'));
    const deep = c.write('deep.json', Buffer.from('['.repeat(1500) + '0' + ']'.repeat(1500), 'ascii'));
    const stderr = c.runCli(surrogate, deep);
    assert.ok(stderr.includes('problems in the fragments: 2'), stderr);
    assert.ok(stderr.includes(`${surrogate}: JSON text contains an unpaired Unicode surrogate`), stderr);
    assert.ok(['invalid JSON data', 'a browser fragment must be a JSON object'].some((reason) => stderr.includes(`${deep}: ${reason}`)), stderr);
  });

  test('test_messages_follow_the_language', (t) => {
    const c = setup(t);
    const broken = c.write('broken.json', Buffer.from('['));
    const result = runScript('familysearch.mjs', ['browser-import', broken], { env: envFor('ru') });
    assert.equal(result.status, 1);
    assert.ok(!result.stderr.includes('    at '), result.stderr);
    assert.ok(result.stderr.includes('Ошибка: проблем во фрагментах: 1'), result.stderr);
    assert.ok(result.stderr.includes('некорректный JSON'), result.stderr);
  });
});

describe('PrincipalTests', () => {
  const persons = (t, subject) => {
    const people = [{ name: 'Anna Example', ...subject }, { name: 'Mira Other', label: 'Mother' }];
    const data = { url: PAGE, scope: { description: 'test' }, captured_at: '2026-12-05T10:00:00Z', index_state: 'indexed',
      rows: [{ url: ARK + '1:1:AAAA-BBB', name: 'Anna Example', text: 'Anna Example', people }] };
    const file = path.join(tempDir(t), 'fragment.json');
    fs.writeFileSync(file, JSON.stringify(data), 'utf8');
    return browserImport([file], []).candidates[0].record.persons;
  };

  test('test_page_label_and_gedcomx_role_name_the_same_subject', (t) => {
    for (const subject of [{ label: 'Primary' }, { label: 'Principal' }, { label: ' principal ' }, { label: 'Principal', principal: true }, { principal: true }]) {
      const found = persons(t, subject);
      assert.ok(!('principal' in found), JSON.stringify(subject));
      assert.equal(found['observed-1'].ark, 'AAAA-BBB');
      assert.equal(found['observed-1'].principal, true);
    }
  });

  test('test_namesake_in_another_role_is_not_the_subject', (t) => {
    const found = persons(t, { label: 'Godparent' });
    assert.equal(found.principal.principal, true);
    assert.equal(found.principal.ark, 'AAAA-BBB');
    assert.equal(found['observed-1'].principal, false);
    assert.equal(found['observed-1'].ark, '');
  });
});
