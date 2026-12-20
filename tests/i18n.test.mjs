// Перенос test_i18n.py: выбор языка и полнота каталогов для каждого вызова tr().
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { LOCALES, language, supported, tr } from '../scripts/i18n.mjs';
import { SCRIPTS, runScript, tempDir } from './helpers.mjs';

// Сообщения каталога, нужные только Python-версии (порт рендерит PNG через mupdf).
const PYTHON_ONLY = new Set([
  'render PDF pages to PNG for visual review (requires pypdfium2)',
  "pypdfium2 is not installed, so pages were not rendered. Review the PDF another way (the agent's built-in PDF viewer, pdftoppm, the system viewer).",
]);

const fields = (text) => new Set([...text.replace(/\{\{|\}\}/g, '').matchAll(/\{([^{}]*)\}/g)].map((match) => match[1]));

// Каждое литеральное сообщение tr() в .mjs; склейка литералов через + допускается.
function messages() {
  const found = new Map();
  const literal = /^\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/;
  for (const name of fs.readdirSync(SCRIPTS).filter((item) => item.endsWith('.mjs')).sort()) {
    if (name === 'i18n.mjs') continue;
    const source = fs.readFileSync(path.join(SCRIPTS, name), 'utf8');
    for (const match of source.matchAll(/(?<![\w.$])tr\(/g)) {
      let rest = source.slice(match.index + match[0].length);
      let text = '';
      for (;;) {
        const part = literal.exec(rest);
        if (!part) throw new assert.AssertionError({ message: `${name}: tr() needs a literal message: ${rest.slice(0, 40)}` });
        text += Function(`return ${part[1]}`)();
        rest = rest.slice(part[0].length);
        const plus = /^\s*\+/.exec(rest);
        if (!plus) break;
        rest = rest.slice(plus[0].length);
      }
      found.set(text, name);
    }
  }
  return found;
}

describe('Language', () => {
  test('test_override_then_posix_order', () => {
    const cases = [
      [{}, 'en'],
      [{ LANG: 'ru_RU.UTF-8' }, 'ru'],
      [{ LANG: 'ru_RU.UTF-8', KINSHIP_LANG: 'en' }, 'en'],
      [{ LANG: 'en_US.UTF-8', KINSHIP_LANG: 'ru' }, 'ru'],
      [{ LANG: 'en_US.UTF-8', LC_MESSAGES: 'ru_RU.UTF-8' }, 'ru'],
      [{ LANG: 'ru_RU.UTF-8', LC_ALL: 'C' }, 'en'],
      [{ LANG: 'ru_RU.UTF-8', LC_ALL: 'C.UTF-8' }, 'en'],
      [{ LANG: 'xx_YY.UTF-8' }, 'en'],
      [{ KINSHIP_LANG: '../ru' }, 'en'],
    ];
    for (const [environ, expected] of cases) assert.equal(language(environ, { system: () => null }), expected, JSON.stringify(environ));
  });

  test('test_locale_name_forms', () => {
    for (const value of ['ru', 'ru_RU', 'ru-RU', 'ru_RU.UTF-8', 'ru_RU@euro', 'ru:en']) assert.equal(supported(value), 'ru', value);
  });
});

describe('Translate', () => {
  test('test_any_field_name_is_allowed', () => {
    const before = process.env.KINSHIP_LANG;
    process.env.KINSHIP_LANG = 'en';
    try {
      assert.equal(tr('Error: {message}', { message: 'x' }), 'Error: x');
    } finally {
      if (before === undefined) delete process.env.KINSHIP_LANG;
      else process.env.KINSHIP_LANG = before;
    }
  });
});

describe('Catalogs', () => {
  test('test_every_catalog_matches_the_messages', () => {
    const used = messages();
    assert.ok(used.size);
    const codes = fs.readdirSync(LOCALES).filter((name) => /^[a-z]+\.json$/.test(name)).map((name) => name.slice(0, -5));
    assert.ok(codes.length);
    for (const code of codes) {
      // Каталог языка — канонический <код>.json вместе с дополнением порта node-<код>.json.
      const catalog = {};
      for (const name of [`${code}.json`, `node-${code}.json`]) {
        const file = path.join(LOCALES, name);
        if (fs.existsSync(file)) Object.assign(catalog, JSON.parse(fs.readFileSync(file, 'utf8')));
      }
      assert.deepEqual([...used.keys()].filter((message) => !Object.hasOwn(catalog, message)).sort(), [], `${code}: untranslated`);
      assert.deepEqual(Object.keys(catalog).filter((message) => !used.has(message) && !PYTHON_ONLY.has(message)).sort(), [], `${code}: no longer used`);
      for (const [message, translation] of Object.entries(catalog)) assert.deepEqual(fields(translation), fields(message), message);
    }
  });
});

describe('Cli', () => {
  const runCheck = (t, environ) => {
    const folder = tempDir(t);
    const report = path.join(folder, 'report.html');
    fs.writeFileSync(report, '<p>Report</p>', 'utf8');
    const env = { ...environ };
    if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const result = runScript('build_pdf.mjs', ['--html', report, '--check-only'], { env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };

  test('test_english_by_default_and_russian_from_locale', (t) => {
    assert.equal(runCheck(t, { LANG: 'C' }), 'Check passed.');
    assert.equal(runCheck(t, { LANG: 'ru_RU.UTF-8' }), 'Проверка пройдена.');
    assert.equal(runCheck(t, { LANG: 'ru_RU.UTF-8', KINSHIP_LANG: 'en' }), 'Check passed.');
  });
});
