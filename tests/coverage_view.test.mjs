// Перенос test_coverage_view.py: выбор и границы на реалистичном прерванном журнале поиска.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { writeCsv } from '../scripts/py_compat.mjs';
import { ROOT, runScript, tempDir } from './helpers.mjs';

const FIELDS = ['search_id', 'target_person_ids', 'research_goal', 'query', 'source_or_domain', 'filters',
  'result_status', 'artifact_ids', 'blocker', 'next_step', 'extra'];
const ids = (items) => items.map((item) => item.row.search_id);

function setup(t) {
  const directory = tempDir(t);
  const file = path.join(directory, 'search-log.csv');
  const write = (rows, target = file, fields = FIELDS, bom = '') => fs.writeFileSync(target, bom + writeCsv(fields, rows), 'utf8');
  const run = (...args) => runScript('coverage_view.mjs', [file, ...args]);
  const view = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { directory, file, write, run, view };
}

describe('CoverageViewTest', () => {
  test('test_partial_catalog_blocked_and_unassigned_stay_distinct', (t) => {
    const c = setup(t);
    c.write([
      { search_id: 'S-1', target_person_ids: 'P-1; P-2', source_or_domain: 'archive catalog', query: '1888', result_status: 'found', next_step: 'find scans' },
      { search_id: 'S-2', target_person_ids: 'P-1', source_or_domain: 'transcription', query: '1888', filters: 'surname only; incomplete index', result_status: 'not-found' },
      { search_id: 'S-3', target_person_ids: 'P-1', source_or_domain: 'alternate copy', result_status: 'blocked', blocker: 'login', extra: '1888 page not read' },
      { search_id: 'S-4', source_or_domain: 'notes', query: '1888', next_step: 'identify target' },
      { search_id: 'S-5', target_person_ids: 'P-10', query: '1888' },
    ]);
    const before = fs.readFileSync(c.file);
    const view = c.view('--person', 'P-1');
    assert.deepEqual(ids(view.selected), ['S-1', 'S-2', 'S-3']);
    assert.equal(view.selected[1].row.filters, 'surname only; incomplete index');
    assert.equal(view.selected[2].row.extra, '1888 page not read');
    assert.equal(view.unassigned[0].row.search_id, 'S-4');
    assert.equal(view.inputs[0].excluded_other_person, 1);
    assert.deepEqual(fs.readFileSync(c.file), before);
    const narrowed = c.view('--person', 'P-1', '--term', 'alternate', '--term', 'notes');
    assert.deepEqual(ids(narrowed.selected), ['S-3']);
    assert.equal(narrowed.unassigned[0].row.search_id, 'S-4');
    assert.deepEqual(ids(narrowed.context), ['S-1', 'S-2']);
  });

  test('test_short_old_log_preserves_missing_columns_and_unknown_targets', (t) => {
    const c = setup(t);
    c.write([{ search_id: 'S-1', target_person_ids: 'P-1', query: 'old index', result_status: 'not-found' }], c.file,
      ['search_id', 'target_person_ids', 'query', 'result_status']);
    let view = c.view('--person', 'P-1');
    assert.ok(view.inputs[0].missing_columns.includes('filters'));
    assert.ok(!('filters' in view.selected[0].row));
    fs.writeFileSync(c.file, 'search_id,query\nS-1,old record\n', 'utf8');
    view = c.view('--person', 'P-1');
    assert.ok(view.inputs[0].missing_columns.includes('target_person_ids'));
    assert.deepEqual(view.selected, []);
    assert.equal(view.unassigned[0].row.search_id, 'S-1');
  });

  test('test_time_filter_retains_corrections_and_other_person_mentions', (t) => {
    const c = setup(t);
    c.write([
      { search_id: 'S-1', target_person_ids: 'P-1', query: 'catalog 1887–1889' },
      { search_id: 'S-2', target_person_ids: 'P-1', query: '1888 indexed names' },
      { search_id: 'S-3', target_person_ids: 'P-1', query: 'correction to S-2' },
      { search_id: 'S-4', target_person_ids: 'P-2', query: 'P-1 is named as parent' },
      { search_id: 'S-5', target_person_ids: 'P-2', query: 'P-10 and other family' },
      { search_id: 'S-6', target_person_ids: 'P-3', query: '1888 alternate parish' },
      { search_id: 'S-7', query: 'untargeted correction' },
    ]);
    const view = c.view('--person', 'P-1', '--term', '1888');
    assert.deepEqual(ids(view.selected), ['S-2']);
    assert.deepEqual(ids(view.context), ['S-1', 'S-3']);
    assert.deepEqual(ids(view.related), ['S-4', 'S-6']);
    assert.deepEqual(view.related[0].match_reasons, ['person_id_in_text']);
    assert.deepEqual(view.related[1].match_reasons, ['term']);
    assert.deepEqual(ids(view.unassigned), ['S-7']);
    assert.equal(view.inputs[0].excluded_other_person, 1);
  });

  test('test_separate_cases_allow_duplicate_ids_but_not_duplicate_within_a_log', (t) => {
    const c = setup(t);
    c.write([{ search_id: 'S-1', target_person_ids: 'P-1', query: 'case one' }]);
    const second = path.join(c.directory, 'other.csv');
    c.write([{ search_id: 'S-1', target_person_ids: 'P-1', query: 'case two' }], second);
    const args = [c.file, second, '--person', 'P-1'];
    assert.notEqual(runScript('coverage_view.mjs', args).status, 0);
    const result = runScript('coverage_view.mjs', [...args, '--separate-cases']);
    assert.equal(result.status, 0, result.stderr);
    const view = JSON.parse(result.stdout);
    assert.deepEqual(view.selected.map((item) => item.row.query), ['case one', 'case two']);
    assert.notEqual(view.selected[0].log, view.selected[1].log);
    c.write([{ search_id: 'S-1' }, { search_id: 'S-1' }]);
    assert.notEqual(c.run('--person', 'P-1', '--separate-cases').status, 0);
  });

  test('test_rejects_malformed_and_duplicate_rows_without_partial_output', (t) => {
    const c = setup(t);
    c.write([{ search_id: 'S-1' }, { search_id: 'S-1' }]);
    const result = c.run('--person', 'P-1');
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.includes('duplicate'));
    fs.writeFileSync(c.file, FIELDS.join(',') + '\nshort,row\n', 'utf8');
    assert.notEqual(c.run('--term', 'row').status, 0);
  });

  test('test_multiple_logs_unicode_multiline_and_search_alternatives', (t) => {
    const c = setup(t);
    c.write([{ search_id: 'S-1', target_person_ids: 'P-1', query: 'Коваленко\nЛевчук' }]);
    const second = path.join(c.directory, 'second.csv');
    c.write([{ search_id: 'S-2', target_person_ids: 'P-1, P-2', query: 'Ясное' }], second, FIELDS, '\ufeff');
    const result = runScript('coverage_view.mjs', [c.file, second, '--person', 'P-1', '--term', 'левчук', '--term', 'ясное']);
    assert.equal(result.status, 0, result.stderr);
    const view = JSON.parse(result.stdout);
    assert.deepEqual(ids(view.selected), ['S-1', 'S-2']);
    assert.equal(view.selected[0].ending_line, 3);
    assert.equal(view.inputs.length, 2);
  });

  test('test_exact_reference_distinguishes_longer_call_numbers', (t) => {
    const c = setup(t);
    c.write([
      { search_id: 'S-1', source_or_domain: 'Archive (Ф.12/3/1).' },
      { search_id: 'S-2', query: 'Ф.12/3/10, Ф.12/3/1а, Ф.12/3/1/2' },
      { search_id: 'S-3', query: 'АФ.12/3/1, Ф.12/3/1.2, Ф.12/3/1-2, Ф.12/3/1‑а, Ф.12/3/1–2' },
      { search_id: 'S-4', query: 'ф.12/3/1, reverse' },
      { search_id: 'S-5', query: 'ФX12/3/1' },
    ]);
    assert.deepEqual(ids(c.view('--term', 'Ф.12/3/1').selected), ['S-1', 'S-2', 'S-3', 'S-4']);
    const view = c.view('--exact-reference', 'Ф.12/3/1');
    assert.equal(view.selection.exact_references, true);
    assert.deepEqual(ids(view.selected), ['S-1', 'S-4']);
    assert.equal(view.inputs[0].excluded_terms, 3);
  });

  test('test_exact_reference_keeps_person_context_and_alternate_citations', (t) => {
    const c = setup(t);
    c.write([
      { search_id: 'S-1', target_person_ids: 'P-1', query: 'F-7/1/12' },
      { search_id: 'S-2', target_person_ids: 'P-1', query: 'F-7/1/1' },
      { search_id: 'S-3', target_person_ids: 'P-2', filters: 'Ф-7/1/1' },
      { search_id: 'S-4', query: 'F-7/1/1a' },
    ]);
    const view = c.view('--person', 'P-1', '--exact-reference', 'F-7/1/1', '--exact-reference', 'Ф-7/1/1');
    assert.deepEqual(ids(view.selected), ['S-2']);
    assert.deepEqual(ids(view.context), ['S-1']);
    assert.deepEqual(ids(view.related), ['S-3']);
    assert.equal(view.unassigned[0].matches_terms, false);
  });

  test('test_output_is_utf8_json', (t) => {
    const c = setup(t);
    c.write([{ search_id: 'S-1', query: 'Київ 1887–1889' }]);
    const result = runScript('coverage_view.mjs', [c.file, '--term', '1887'], { encoding: 'buffer' });
    assert.equal(result.status, 0, String(result.stderr));
    assert.equal(JSON.parse(result.stdout.toString('utf8')).selected[0].row.query, 'Київ 1887–1889');
  });

  test('test_malformed_header_or_empty_selection_rejected', (t) => {
    const c = setup(t);
    fs.writeFileSync(c.file, 'search_id,search_id\n1,2\n', 'utf8');
    const result = c.run('--person', 'P-1');
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    c.write([{ search_id: 'S-1' }]);
    assert.notEqual(c.run().status, 0);
    assert.notEqual(c.run('--term', ' ').status, 0);
    assert.notEqual(c.run('--exact-reference', ' ').status, 0);
    assert.notEqual(c.run('--term', 'x', '--exact-reference', 'y').status, 0);
    fs.appendFileSync(c.file, Buffer.from([0]));
    assert.notEqual(c.run('--person', 'P-1').status, 0);
  });

  test('test_id_separator_rules_match_case_registers', (t) => {
    const c = setup(t);
    c.write([{ search_id: 'S-1', target_person_ids: 'P-1|P-2' }, { search_id: 'S-2', target_person_ids: 'P-1; P-2' }]);
    assert.deepEqual(ids(c.view('--person', 'P-1').selected), ['S-2']);
  });

  test('test_resumption_fixture_keeps_actual_scopes_and_unassigned', () => {
    const fixture = path.join(ROOT, 'evals', 'behavior', 'coverage-resumption', 'case', 'search-log.csv');
    const result = runScript('coverage_view.mjs', [fixture, '--person', 'P-1']);
    assert.equal(result.status, 0, result.stderr);
    const view = JSON.parse(result.stdout);
    const rows = Object.fromEntries(view.selected.map((item) => [item.row.search_id, item.row]));
    assert.deepEqual(Object.keys(rows).sort(), ['S-1', 'S-2', 'S-3', 'S-4']);
    assert.equal(rows['S-1'].source_or_domain, 'archive catalog');
    assert.ok(rows['S-2'].filters.includes('incompleteness unknown'));
    assert.ok(rows['S-3'].filters.includes('frame 25 missing'));
    assert.equal(rows['S-4'].result_status, 'blocked');
    assert.deepEqual(ids(view.unassigned), ['S-5']);
  });
});
