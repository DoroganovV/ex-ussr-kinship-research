// Перенос test_coverage_checklist.py, test_find_sources.py и test_regional_source_routes.py.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import * as checklist from '../scripts/coverage_checklist.mjs';
import * as finder from '../scripts/find_sources.mjs';
import { ROOT, runScript, tempDir } from './helpers.mjs';

const REFERENCES = path.join(ROOT, 'references');
const read = (name) => fs.readFileSync(path.join(REFERENCES, name), 'utf8');
const sameMembers = (actual, expected) => assert.deepEqual([...actual].sort(), [...expected].sort());

describe('ChecklistTest', () => {
  test('test_selecting_every_topic_reconstructs_section', () => {
    const text = fs.readFileSync(checklist.GUIDE, 'utf8');
    const section = text.slice(text.indexOf('## 12. Coverage checklists')).split('\n## ')[0].trimEnd();
    const names = checklist.select(text, []).split('\n').filter(Boolean);
    assert.equal(names.length, section.split('\n### ').length - 2);
    assert.equal(checklist.select(text, names).trimEnd(), section);
  });

  test('test_union_is_ordered_deduplicated_and_bounded', () => {
    const common = '## 12. Coverage checklists\nScope\n### General checks\nLimits\n';
    const parish = '### Parish registers\nA\n#### Details\nB\n';
    const revision = '### Revision lists\nC\n';
    const guide = '## 11. Earlier\n' + common + parish + '### Civil records\nD\n' + revision + '## 13. Later\n### Other\nE\n';
    assert.equal(checklist.select(guide, ['REV', 'par', 'parish']), common + parish + revision);
  });

  test('test_miss_ambiguity_and_missing_safeguards_are_errors', () => {
    const text = fs.readFileSync(checklist.GUIDE, 'utf8');
    for (const args of [['parish', 'absent'], ['  '], ['p']]) assert.throws(() => checklist.select(text, args), Error, String(args));
    assert.throws(() => checklist.select(text.replace('### General checks', '### Other'), ['parish']));
  });

  test('test_from_case_directory', (t) => {
    const kase = tempDir(t);
    let result = runScript('coverage_checklist.mjs', ['Parish'], { cwd: kase });
    assert.equal(result.status, 0, result.stderr);
    const selected = result.stdout.replaceAll('\r\n', '\n');
    assert.ok(selected.includes('### General checks'));
    assert.ok(selected.includes('### Parish registers'));
    assert.equal(selected.split('\n### ').length - 1, 2);
    result = runScript('coverage_checklist.mjs', ['Parish', 'missing-topic'], { cwd: kase });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
  });
});

describe('FindSourcesTest', () => {
  const catalogue = read('seed-sources.md');
  const routes = read('regional-source-routes.md');
  const rows = [...finder.catalogue(catalogue)];

  const runCli = (t, args, status = 0) => {
    const kase = tempDir(t);
    const result = runScript('find_sources.mjs', args, { cwd: kase });
    assert.equal(result.status, status, result.stderr);
    assert.deepEqual(fs.readdirSync(kase), []);
    return result.stdout.split(/\r?\n/).filter((line, index, all) => line || index < all.length - 1);
  };

  test('test_indexed_and_shared_routes_keep_all_locator_lines', (t) => {
    for (const [region, expected, other] of [
      ['belarus', ['Janka', 'Zhnivo', 'СОДД', 'Shappoff'], 'UaRoots'],
      ['ukraine', ['Duck Inspector', 'UaRoots', 'ЦДІАК', 'ДАДнО'], 'Janka'],
    ]) {
      const [, ...lines] = runCli(t, ['--region', region, '--record', 'parish', '--year', '1888']);
      const short = lines.join('\n');
      for (const label of [...expected, 'FamilySearch', 'Geneteka', 'Яндекс']) assert.ok(short.includes(label), label);
      assert.ok(!short.includes(other));
      const ids = new Set(lines.map((line) => parseInt(line.split(':')[0], 10)));
      const labels = finder.regionalLabels(routes, region);
      sameMembers(ids, rows.filter((row) => labels.has(row.label)).map((row) => row.line));
      assert.equal(lines.length, ids.size);
    }
  });

  test('test_combined_shortlist_and_selected_details', (t) => {
    const lines = runCli(t, ['--region', 'belarus', '--region', 'ukraine']).slice(1);
    const labels = new Set(Object.keys(finder.REGIONS).flatMap((region) => [...finder.regionalLabels(routes, region)]));
    sameMembers(lines.map((line) => line.split('|')[1].trim()), labels);
    const numbers = lines.filter((line) => line.includes('Janka') || line.includes('UaRoots')).map((line) => line.split(':')[0]);
    assert.equal(numbers.length, 2);
    const details = runCli(t, ['--lines', ...numbers, numbers[0]]).slice(1);
    const catalogueLines = catalogue.split(/\r?\n/);
    assert.deepEqual(details, numbers.map((n) => n + ': ' + catalogueLines[parseInt(n, 10) - 1]));
    const quarantine = catalogueLines.findIndex((line) => line.startsWith('| B/Q')) + 1;
    for (const bad of [[String(quarantine)], ['0'], ['--region', 'belarus']]) {
      assert.deepEqual(runCli(t, ['--lines', ...numbers, ...bad], 2), []);
    }
  });

  test('test_literal_search_beyond_routes_preserves_full_rows', (t) => {
    const lines = runCli(t, ['--region', 'belarus', '--full', 'ниаб', '1781']).slice(1);
    const actual = lines.map((line) => line.slice(line.indexOf(': ') + 2));
    assert.ok(actual.some((line) => line.includes('Могилёвская')));
    sameMembers(actual, rows.filter((row) => row.raw.toLowerCase().includes('ниаб') && row.raw.includes('1781')).map((row) => row.raw));
    assert.equal(runCli(t, ['no-such-source[.*]']).length, 1);
  });

  test('test_quarantine_including_mixed_classes_is_never_returned', () => {
    const text = '| A/B | ok | url | note |\n| B/Q | risk | url | note |\n| Q | risk | url | note |';
    const local = [...finder.catalogue(text)];
    assert.deepEqual(local.map((row) => row.label), ['ok']);
    assert.deepEqual(finder.search(local, ['risk']), []);
    assert.throws(() => finder.search(local, [], null, null, new Set(['ok', 'risk'])));
    assert.throws(() => finder.regionalLabels(routes.split('## Cross-regional')[0], 'ukraine'));
  });

  test('test_year_and_record_hints_only_reorder', () => {
    const text = `| A | НИАБ, ф. 1781 | url | Verified 1897 г. |
| A | Census 1897 г. | url | other |
| B | Фонд | url | Ревізії |
| B | Ревизии 1780–1782 | url | note |`;
    const local = [...finder.catalogue(text)];
    assert.deepEqual(finder.search(local, ['url'], 'revision', 1781), [local[3], local[2], local[0], local[1]]);
    assert.equal(finder.search(local, ['url'], null, 1897)[0], local[1]);
    const priority = (row, year) => finder.priority(row, null, year)[1];
    assert.equal(priority(local[0], 1781), false);
    assert.equal(priority(local[3], 1782), true);
    assert.equal(priority(local[3], 1783), false);
    const publication = { ...local[0], label: 'Справочная книга (1913)' };
    assert.equal(priority(publication, 1913), true);
    assert.equal(priority(publication, 1914), false);
  });

  test('test_bad_arguments_do_not_dump_the_catalogue', (t) => {
    for (const args of [[], [' '], ['--region', 'unknown'], ['Janka', '--year', '18']]) {
      assert.deepEqual(runCli(t, args, 2), [], String(args));
    }
  });
});

describe('RegionalSourceRoutesTest', () => {
  test('test_janka_catalogue_and_search_use_current_host', () => {
    const catalogue = read('seed-sources.md');
    const rows = catalogue.split(/\r?\n/).filter((line) => line.trimStart().startsWith('|')).map((line) => line.split('|'));
    const row = rows.find((fields) => fields.length >= 5 && fields[2].trim() === 'Янка / Janka');
    const catalogueUrl = new URL(row[3].trim());
    assert.deepEqual([catalogueUrl.protocol, catalogueUrl.hostname], ['https:', 'jankaby.com']);
    assert.ok(['', '/'].includes(catalogueUrl.pathname));
    const guide = read('source-strategy.md');
    assert.ok(guide.includes('### Янка / Janka'));
    const section = guide.split('### Янка / Janka')[1].split('\n### ')[0];
    const links = [...section.matchAll(/\[[^\]]+\]\((https:\/\/[^)]+)\)/g)].map((match) => new URL(match[1]));
    assert.ok(links.some((url) => url.protocol === 'https:' && url.hostname === catalogueUrl.hostname && url.pathname === '/poisk.html'),
      'Janka search link missing or stale');
  });

  test('test_routes_resolve_to_nonquarantined_entries', () => {
    const classes = new Map();
    for (const line of read('seed-sources.md').split(/\r?\n/)) {
      if (!line.startsWith('|')) continue;
      const [, grade, label] = line.split('|');
      if (!classes.has(label.trim())) classes.set(label.trim(), new Set());
      for (const item of grade.split('/')) classes.get(label.trim()).add(item.trim());
    }
    const rows = read('regional-source-routes.md').split(/\r?\n/).filter((line) => line.startsWith('|') && line.includes('`'));
    assert.ok(rows.length);
    for (const row of rows) {
      const label = row.split('`')[1];
      assert.ok(classes.has(label), label);
      assert.ok(!classes.get(label).has('Q'), label);
    }
  });
});
