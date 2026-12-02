// Тесты порта: то, что в Python давала стандартная библиотека. Ожидаемые значения взяты
// из документации Python и записаны вручную, а не получены запуском этого кода.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';

import { ArgumentParser, CliExit } from '../scripts/cli.mjs';
import { scanHtml } from '../scripts/html_scan.mjs';
import {
  casefold, compareStrings, dictReader, dumps, pyRepr, pyRound2, pyStrip, quote, ratio, roundHalfEven,
  splitLines, truthy, unescapeHtml, unquote, urlsplit, writeCsv,
} from '../scripts/py_compat.mjs';
import { PyRegexError, pyCompile } from '../scripts/py_regex.mjs';
import { SourceClient, SourceError, fingerprint, timestamp } from '../scripts/research_common.mjs';
import { XmlError, parseXml } from '../scripts/xml_lite.mjs';
import { ROOT, runScript, tempDir } from './helpers.mjs';

test('csv_reader_follows_python_rules', () => {
  const reader = dictReader('a,b\r\n1,"x,\n""y"""\n\n2\n3,4,5\n');
  assert.deepEqual(reader.fieldnames, ['a', 'b']);
  assert.deepEqual({ ...reader.rows[0].row }, { a: '1', b: 'x,\n"y"' });
  assert.equal(reader.rows[0].lineNum, 3); // Закавыченный перевод строки считается физической строкой.
  assert.equal(reader.rows[1].lineNum, 5); // Пустая строка пропущена, но учтена в нумерации.
  assert.equal(reader.rows[1].row.b, null);
  assert.deepEqual(reader.rows[2].extra, ['5']);
  assert.equal(dictReader('').fieldnames, null);
  assert.deepEqual({ ...dictReader('a,b\n"x"y,z"w\n').rows[0].row }, { a: 'xy', b: 'z"w' });
});

test('csv_writer_uses_crlf_and_minimal_quoting', () => {
  assert.equal(writeCsv(['a', 'b'], [{ a: 'x,y', b: 'say "hi"' }, { a: 'l1\nl2', b: ' sp ' }]),
    'a,b\r\n"x,y","say ""hi"""\r\n"l1\nl2", sp \r\n');
  assert.equal(writeCsv(['a'], [{ a: '' }]), 'a\r\n""\r\n');
});

test('json_dumps_matches_python_layout', () => {
  assert.equal(dumps({ b: [1, { c: null }], a: 'я"\n', d: {}, e: [] }, { indent: 2 }),
    '{\n  "b": [\n    1,\n    {\n      "c": null\n    }\n  ],\n  "a": "я\\"\\n",\n  "d": {},\n  "e": []\n}');
  assert.equal(dumps({ b: 1, a: [true, 'x'] }, { sortKeys: true }), '{"a": [true, "x"], "b": 1}');
  assert.equal(dumps({ b: 1, a: 2 }, { sortKeys: true, separators: [',', ':'] }), '{"a":2,"b":1}');
});

test('fingerprint_is_sha256_of_sorted_compact_utf8_json', () => {
  // Значение получено sha256sum от строки {"a":"я","b":1} в UTF-8.
  assert.equal(fingerprint({ b: 1, a: 'я' }), '823e1c77066f42738d2ca405ed22233539980595ab3fa8d2c10d3cd288713943');
});

test('string_helpers_match_python_semantics', () => {
  assert.equal(pyStrip('\x1c\x85 x\u3000'), 'x');
  assert.equal(pyStrip('\uFEFFx'), '\uFEFFx');
  assert.equal(pyStrip('||a|', '|'), 'a');
  assert.equal(casefold('STRASSE'), casefold('straße'));
  assert.equal(casefold('ΣΑΣ'), casefold('σας'));
  assert.equal(casefold('Ёлка'), 'ёлка');
  assert.equal(pyRepr('invented'), "'invented'");
  assert.equal(pyRepr("it's"), '"it\'s"');
  assert.equal(pyRepr('a\nb\\'), "'a\\nb\\\\'");
  assert.deepEqual(splitLines('a\r\nb\nc\u2028d\x0be\n'), ['a', 'b', 'c', 'd', 'e']);
  assert.ok(compareStrings('\uFFFD', '😀') < 0); // Порядок кодовых точек, а не UTF-16.
  for (const value of [0, '', [], {}, null, undefined, false]) assert.equal(truthy(value), false);
  for (const value of [1, 'x', [0], { a: 0 }, true]) assert.equal(truthy(value), true);
});

test('rounding_is_half_even_like_python', () => {
  assert.equal(roundHalfEven(2.5), 2);
  assert.equal(roundHalfEven(3.5), 4);
  assert.equal(pyRound2(0.125), 0.12);
  assert.equal(pyRound2(0.375), 0.38);
  assert.equal(pyRound2(0.666), 0.67);
  assert.equal(pyRound2(0.5), 0.5);
});

test('difflib_ratio_matches_documented_values', () => {
  assert.equal(ratio('abcd', 'bcde'), 0.75);
  assert.equal(ratio('', ''), 1);
  assert.equal(ratio('abc', ''), 0);
  assert.equal(ratio('abc', 'abc'), 1);
  // Правило Ратклиффа — Обершелпа: сначала самый длинный общий блок "ab", потом остаток.
  assert.equal(ratio('abxcd', 'abcd'), 8 / 9);
  // autojunk: в длинной строке частый символ не служит опорой для поиска.
  assert.ok(ratio('a'.repeat(250), 'a'.repeat(250)) === 1);
});

test('urlsplit_and_quoting_match_python', () => {
  assert.deepEqual(urlsplit('HTTPS://user@www.example.org/a/b?x=1#f'),
    { scheme: 'https', netloc: 'user@www.example.org', path: '/a/b', query: 'x=1', fragment: 'f' });
  assert.equal(urlsplit('javascript:alert(1)').scheme, 'javascript');
  assert.equal(urlsplit('photos/a.jpg').scheme, '');
  assert.equal(urlsplit('1a:b').scheme, '');
  assert.equal(urlsplit('//host/x').netloc, 'host');
  assert.equal(urlsplit('  ja\tva\nscript:x').scheme, 'javascript');
  assert.throws(() => urlsplit('//[bad/x'));
  assert.equal(quote("a b/ё!*'()~"), 'a%20b%2F%D1%91%21%2A%27%28%29~');
  assert.equal(unquote('%D1%84%20x%ZZ'), 'ф x%ZZ');
});

test('html_unescape_covers_numeric_and_ascii_named_references', () => {
  assert.equal(unescapeHtml('&lt;x&gt; &amp; &#65;&#x42; &colon;&Tab;&lpar;'), '<x> & AB :\t(');
  assert.equal(unescapeHtml('&lt &unknown; &#x110000; &#128;'), '< &unknown; \uFFFD €');
});

test('html_scanner_emits_tags_text_and_raw_content', () => {
  const events = [];
  scanHtml('<!doctype html><P CLASS=a data-x="1&amp;2" hidden>т<b>x</b><br/><style>a<b</style><ФИО> <!-- <i> --><?pi?>', {
    start: (tag, attrs, raw) => events.push(['start', tag, attrs, raw]),
    end: (tag) => events.push(['end', tag]),
    data: (text) => events.push(['data', text]),
  });
  assert.deepEqual(events, [
    ['start', 'p', [['class', 'a'], ['data-x', '1&2'], ['hidden', null]], '<P CLASS=a data-x="1&amp;2" hidden>'],
    ['data', 'т'],
    ['start', 'b', [], '<b>'], ['data', 'x'], ['end', 'b'],
    ['start', 'br', [], '<br/>'], ['end', 'br'],
    ['start', 'style', [], '<style>'], ['data', 'a<b'], ['end', 'style'],
    ['data', '<ФИО> '],
  ]);
});

test('python_regex_syntax_is_translated', () => {
  const search = (pattern, text, ignoreCase = true) => pyCompile(pattern, { ignoreCase }).search(text);
  assert.ok(search(String.raw`\bПетрова\b`, 'Мария петрова.'));
  assert.ok(!search(String.raw`\bПетрова\b`, 'Петровал'));
  assert.ok(search(String.raw`^\w+$`, 'Ёлка'));
  assert.ok(search(String.raw`[\w-]+\d`, 'а-б١'));
  assert.ok(search(String.raw`[^\W\d]`, 'я'));
  assert.ok(search(String.raw`(?P<x>а)б(?P=x)`, 'аба'));
  assert.ok(search(String.raw`\Aаб\Z`, 'аб'));
  assert.ok(!search(String.raw`\Aаб\Z`, 'аб\n'));
  assert.ok(search('аб$', 'аб\n'));
  assert.ok(!search('а.б', 'а\nб'));
  assert.ok(search('а.б', 'а\rб'));
  assert.ok(search('(?s)а.б', 'а\nб'));
  assert.ok(search('(?m)^б$', 'а\nб\nв'));
  assert.ok(search('a{', 'a{'));
  assert.ok(search('a{,2}b', 'aab'));
  assert.ok(search('x]', 'x]'));
  assert.ok(search(String.raw`\-\_\ `, '-_ '));
  assert.ok(search('[]a]', ']'));
  assert.ok(search('[a&&b]', '&'));
  assert.ok(search('Иван(ов|ова)?', 'ИВАНОВА'));
  assert.ok(!search('Иван', 'иван', false));
  assert.equal(pyCompile(String.raw`\bx`).pattern, String.raw`\bx`);
  for (const bad of ['[', '(', ')', '*', String.raw`\p{L}`, String.raw`\y`, '(?<n>a)', '(?x)a']) {
    assert.throws(() => pyCompile(bad), PyRegexError, bad);
  }
});

test('xml_parser_accepts_documents_and_rejects_fragments', () => {
  const root = parseXml('<?xml version="1.0"?><!-- c --><a x="1 &amp; 2"><b>т&#1103;<![CDATA[<c>]]></b><s y=\'2\'/></a>');
  assert.equal(root.tag, 'a');
  assert.deepEqual(root.attrs, { x: '1 & 2' });
  assert.equal(root.children[0].text, 'тя<c>');
  for (const bad of ['', '<a>', '<a></b>', '<a/><b/>', 'x<a/>', '<a x=1/>', '<a x="1" x="2"/>', '<a>&nope;</a>', '<a x="<"/>']) {
    assert.throws(() => parseXml(bad), XmlError, bad);
  }
});

test('argument_parser_follows_argparse_rules', () => {
  const build = (options = {}) => {
    const parser = new ArgumentParser({ description: 'Описание', ...options });
    parser.addArgument({ name: 'files', nargs: '+' });
    parser.addArgument({ flag: '--surnames', nargs: '+', default: [] });
    parser.addArgument({ flag: '--case-dir', required: true });
    parser.addArgument({ flag: '--rotate', type: Number, choices: [0, 90, -90] });
    parser.addArgument({ flag: '--json', action: 'store_true' });
    return parser;
  };
  assert.deepEqual(build().parse(['a', 'b', '--surnames', 'x', 'y', '--case', 'c', '--rotate', '-90', '--json']),
    { files: ['a', 'b'], surnames: ['x', 'y'], case_dir: 'c', rotate: -90, json: true });
  assert.equal(build().parse(['a', '--case-dir=c=d']).case_dir, 'c=d');
  assert.equal(build().parse(['a', '--case-dir', '-с пробелом']).case_dir, '-с пробелом');
  assert.equal(build().parse(['a', '--case-dir=с пробелом']).case_dir, 'с пробелом');
  const exits = (argv, parser = build()) => assert.throws(() => parser.parse(argv), (error) => error instanceof CliExit && error.code === 2);
  exits(['a']);
  exits(['--case-dir', 'c']);
  exits(['a', '--case-dir', 'c', '--rotate', '45']);
  exits(['a', '--case-dir', 'c', '--unknown']);
  exits(['a', '--case', 'c'], build({ allowAbbrev: false }));
  assert.throws(() => build().parse(['--help']), (error) => error instanceof CliExit && error.code === 0 && error.message.includes('Описание'));
});

test('timestamp_has_python_isoformat_shape', () => {
  assert.match(timestamp(), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
});

test('hash_artifact_reports_size_and_sha256', (t) => {
  const file = path.join(tempDir(t), 'a.txt');
  fs.writeFileSync(file, 'abc');
  const data = JSON.parse(runScript('hash_artifact.mjs', [file, '--json']).stdout);
  assert.equal(data.sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(data.size_bytes, 3);
  assert.equal(data.filename, 'a.txt');
  assert.match(data.modified_at_utc, /\+00:00$/);
  assert.equal(runScript('hash_artifact.mjs', [path.dirname(file)]).status, 2);
});

test('init_case_quotes_yaml_keeps_dollars_and_refuses_overwrite', (t) => {
  const directory = tempDir(t);
  const kase = path.join(directory, 'моё дело');
  const question = 'Кто "родители" $& C:\\x?\nвторая строка';
  const created = runScript('init_case.mjs', ['--case-dir', kase, '--research-question', question, '--subject-label', 'Мария']);
  assert.equal(created.status, 0, created.stderr);
  const intake = fs.readFileSync(path.join(kase, 'case-intake.yaml'), 'utf8');
  assert.ok(intake.includes('research_question: "Кто \\"родители\\" $& C:\\\\x? вторая строка"'));
  assert.ok(intake.includes('subject_label: "Мария"'));
  assert.ok(intake.includes('case_id: "моё дело"'));
  assert.ok(fs.existsSync(path.join(kase, 'photos', 'README.md')));
  const again = runScript('init_case.mjs', ['--case-dir', kase, '--research-question', 'q']);
  assert.equal(again.status, 2);
  assert.ok(again.stderr.includes('целевые файлы уже существуют'));
});

test('init_case_refuses_skill_folder_but_accepts_repository_level_cases', (t) => {
  const inside = runScript('init_case.mjs', ['--case-dir', path.join(ROOT, 'cases', 'x'), '--research-question', 'q', '--force']);
  assert.equal(inside.status, 2);
  assert.ok(inside.stderr.includes('вне папки навыка'));
  assert.ok(!fs.existsSync(path.join(ROOT, 'cases')));
  const repository = path.dirname(path.dirname(path.dirname(ROOT)));
  const kase = path.join(repository, 'kinship-cases', '.test-' + process.pid);
  t.after(() => {
    fs.rmSync(kase, { recursive: true, force: true });
    try { fs.rmdirSync(path.dirname(kase)); } catch { /* в папке есть настоящие дела */ }
  });
  assert.equal(runScript('init_case.mjs', ['--case-dir', kase, '--research-question', 'q']).status, 0);
});

// Настоящий HTTP на локальном сервере: то, что подмена opener не проверяет.
async function server(t, handler) {
  const instance = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => handler(request, response, Buffer.concat(chunks)));
  });
  await new Promise((resolve) => instance.listen(0, '127.0.0.1', resolve));
  t.after(() => instance.close());
  return `http://127.0.0.1:${instance.address().port}`;
}

test('http_client_posts_utf8_json_and_keeps_cookies_on_same_origin_redirect', async (t) => {
  const seen = [];
  const base = await server(t, (request, response, body) => {
    seen.push({ url: request.url, method: request.method, cookie: request.headers.cookie, body: body.toString('utf8'), headers: request.headers });
    if (request.url === '/start') {
      response.writeHead(302, { Location: '/next', 'Set-Cookie': 'session=abc; Path=/; HttpOnly' });
      response.end();
    } else if (request.url === '/next') {
      response.end('<html>страница</html>');
    } else {
      response.setHeader('Content-Type', 'application/json');
      response.end('{"ok":true}');
    }
  });
  const client = new SourceClient(base, { interval: 0 });
  assert.equal(await client.request('/start', null, false), '<html>страница</html>');
  assert.deepEqual(await client.request('/data', { name: 'Иванов' }), { ok: true });
  assert.equal(seen[1].cookie, 'session=abc');
  const post = seen[2];
  assert.equal(post.method, 'POST');
  assert.equal(post.cookie, 'session=abc');
  assert.equal(post.body, '{"name":"Иванов"}');
  assert.equal(post.headers['content-type'], 'application/json');
  assert.equal(post.headers.origin, base);
  assert.equal(post.headers.referer, base + '/');
  assert.equal(post.headers['user-agent'], 'ex-ussr-kinship-research/1.6 (source research)');
});

test('http_client_stops_on_cross_origin_redirect_and_post_redirect', async (t) => {
  const base = await server(t, (request, response) => {
    response.writeHead(302, { Location: request.url === '/away' ? 'http://other.invalid/x' : '/elsewhere' });
    response.end();
  });
  const client = new SourceClient(base, { interval: 0 });
  await assert.rejects(client.request('/away', null, false), (error) => error instanceof SourceError && error.status === 302);
  await assert.rejects(client.request('/post', { a: 1 }), (error) => error instanceof SourceError && error.message.includes('перенаправляет запрос'));
});

test('http_client_retries_server_errors_but_honours_retry_after', async (t) => {
  let calls = 0;
  const base = await server(t, (request, response) => {
    calls += 1;
    if (request.url === '/later') {
      response.writeHead(503, { 'Retry-After': '60' });
      response.end();
    } else if (calls === 1) {
      response.writeHead(503);
      response.end();
    } else {
      response.end('{"ok":1}');
    }
  });
  const client = new SourceClient(base, { interval: 0 });
  assert.deepEqual(await client.request('/retry'), { ok: 1 });
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(client.request('/later'), (error) => error.status === 503 && error.message.includes('повторить запрос позже'));
  assert.equal(calls, 1);
});

test('http_client_reports_non_json_and_network_failure', async (t) => {
  const base = await server(t, (request, response) => response.end(request.url === '/html' ? '  <html></html>' : 'not json'));
  const client = new SourceClient(base, { interval: 0 });
  await assert.rejects(client.request('/html'), (error) => error.status === 403);
  await assert.rejects(client.request('/text'), /не JSON/);
});
