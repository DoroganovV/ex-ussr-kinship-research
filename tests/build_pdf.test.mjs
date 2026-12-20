// Предпечатная проверка принимает обычный текст и отклоняет сломанный или активный HTML.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { findChrome, inspectHtml } from '../scripts/build_pdf.mjs';
import { runScript, tempDir } from './helpers.mjs';

const PROSE = 'The hypothesis remains unresolved. The birth date is corroborated by a '
  + 'single-source extract, while another account is contradicted. '
  + 'Archive call number A-1234; citation C-0002; IG-family; artifact_id.';

test('test_english_prose_and_identifiers_are_allowed', () => {
  assert.deepEqual(inspectHtml(`<p>${PROSE}</p>`, 'report.html'), [[], []]);
});

test('test_unfilled_placeholders_are_rejected', () => {
  for (const source of ['<p><Name></p>', '<p><ФИО></p>', '<p>&lt;' + 'x'.repeat(400) + '&gt;</p>',
    '<title>&lt;Report title&gt;</title>']) {
    const [problems] = inspectHtml(source, 'report.html');
    assert.ok(problems.length, source.slice(0, 30));
  }
});

test('test_active_html_and_unavailable_images_are_rejected', () => {
  for (const source of [
    '<script>alert(1)</script>',
    '<a href="javascript:alert(1)">source</a>',
    '<img src="https://example.org/photo.jpg">',
    '<img src="missing-photo.jpg">',
  ]) {
    const [problems, missing] = inspectHtml(source, 'report.html');
    assert.ok(problems.length || missing.length, source);
  }
});

test('test_cli_accepts_report_and_legacy_flag_without_safety_bypass', (t) => {
  const report = path.join(tempDir(t), 'report.html');
  for (const extra of [[], ['--allow-service-ids']]) {
    const command = ['--html', report, '--check-only', ...extra];
    fs.writeFileSync(report, `<p>${PROSE}</p>`, 'utf8');
    assert.equal(runScript('build_pdf.mjs', command).status, 0);
    fs.writeFileSync(report, '<script>forbidden()</script>', 'utf8');
    assert.equal(runScript('build_pdf.mjs', command).status, 1);
  }
});

// Дополнительно к исходным тестам: обходы проверки, важные для порта HTML-разбора.
test('node_entity_encoded_and_obfuscated_links_are_rejected', () => {
  for (const source of [
    '<a href="java&#115;cript:alert(1)">x</a>',
    '<a href="javascript&colon;alert(1)">x</a>',
    '<a href="java&Tab;script:alert(1)">x</a>',
    '<a href=" JaVaScRiPt:alert(1)">x</a>',
    '<a href="//server/share">x</a>',
    '<p onclick="x()">x</p>',
    '<META HTTP-EQUIV="refresh" content="0">',
    '<IFRAME src="a.html"></IFRAME>',
    '<img srcset="a.jpg 1x" src="data:image/png;base64,AA==">',
  ]) {
    assert.ok(inspectHtml(source, 'report.html')[0].length, source);
  }
});

test('node_static_markup_and_local_images_are_allowed', (t) => {
  const directory = tempDir(t);
  fs.writeFileSync(path.join(directory, 'фото 1.jpg'), 'x');
  const html = path.join(directory, 'report.html');
  const source = '<!doctype html><html><head><title>Отчёт</title><style>a>b{color:red}</style></head>'
    + '<body><!-- <Name> --><a href="#x">x</a><a href="https://example.org/a?b=1&amp;c=2">y</a>'
    + '<img src="%D1%84%D0%BE%D1%82%D0%BE%201.jpg"><img src="data:image/png;base64,AA=="><br/></body></html>';
  assert.deepEqual(inspectHtml(source, html), [[], []]);
});

test('node_real_browser_prints_pdf_and_failed_preflight_keeps_existing_output', async (t) => {
  const chrome = findChrome(null);
  if (!chrome) return t.skip('нет Chrome/Chromium/Edge');
  const directory = tempDir(t);
  const html = path.join(directory, 'report.html');
  const pdf = path.join(directory, 'report.pdf');
  fs.writeFileSync(html, '<!doctype html><title>Отчёт</title><h1>Иванов Пётр</h1><p>Запись A-0001.</p>', 'utf8');
  const printed = runScript('build_pdf.mjs', ['--html', html, '--out', pdf], { timeout: 200000 });
  assert.equal(printed.status, 0, printed.stdout + printed.stderr);
  assert.equal(fs.readFileSync(pdf).subarray(0, 5).toString('latin1'), '%PDF-');
  assert.ok(printed.stdout.includes('страниц: 1'), printed.stdout);
  assert.deepEqual(fs.readdirSync(directory).filter((name) => name.startsWith('.kinship-pdf-')), []);
  const before = fs.readFileSync(pdf);
  fs.writeFileSync(html, '<script>forbidden()</script>', 'utf8');
  assert.equal(runScript('build_pdf.mjs', ['--html', html, '--out', pdf]).status, 1);
  assert.deepEqual(fs.readFileSync(pdf), before);
});

test('node_png_dir_renders_pages_when_mupdf_is_installed', async (t) => {
  const chrome = findChrome(null);
  const mupdf = await import('mupdf').catch(() => null);
  if (!chrome || !mupdf) return t.skip('нет браузера или mupdf');
  const directory = tempDir(t);
  const html = path.join(directory, 'report.html');
  const png = path.join(directory, 'png');
  fs.writeFileSync(html, '<!doctype html><title>Отчёт</title><p>Текст</p>', 'utf8');
  const result = runScript('build_pdf.mjs', ['--html', html, '--png-dir', png], { timeout: 200000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const page = fs.readFileSync(path.join(png, 'page1.png'));
  assert.equal(page.subarray(1, 4).toString('latin1'), 'PNG');
});
