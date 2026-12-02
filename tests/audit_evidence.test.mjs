// Тесты audit_evidence.mjs на временных делах, созданных init_case.mjs.
// Запуск: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { artifactGroups, hasDirectRecord, readReportHtml } from '../scripts/audit_evidence.mjs';
import { dictReader, writeCsv } from '../scripts/py_compat.mjs';
import { initCase, runScript, tempDir } from './helpers.mjs';

const CLI_SCRIPTS = ['audit_evidence.mjs', 'build_pdf.mjs', 'check_gedcom.mjs', 'familysearch.mjs', 'gwar.mjs',
  'hash_artifact.mjs', 'htr_search.mjs', 'init_case.mjs', 'register_search.mjs', 'kinship_charts.mjs', 'table_index.mjs'];

const artifact = ({ id, group, claims }) => `${id},,title,url,,,,,,,P-0001,,,,direct,image-of-original,${group},clear,,,${claims},,`;
const claim = ({ id, artifacts, groups, status }) => `${id},text,P-0001,birth,${artifacts},${groups},,${status},moderate,rationale,`;
const person = (id) => `${id},,,,,,,,,,,,,,,`;
const relation = ({ id, claims, artifacts, groups, status }) => `${id},P-0001,parent-of,P-0002,biological,${claims},${artifacts},,${groups},${status},moderate,rationale`;

class AuditCase {
  constructor(t) {
    this.case = initCase(tempDir(t));
    this.append('person-register.csv', person('P-0001'), person('P-0002'));
  }

  append(name, ...lines) {
    fs.appendFileSync(path.join(this.case, name), lines.map((line) => line + '\n').join(''), 'utf8');
  }

  audit() {
    return JSON.parse(runScript('audit_evidence.mjs', ['--case-dir', this.case, '--json']).stdout);
  }

  updateRow(name, recordId, changes) {
    const file = path.join(this.case, name);
    const reader = dictReader(fs.readFileSync(file, 'utf8'));
    const rows = reader.rows.map((entry) => entry.row);
    for (const row of rows) {
      if (row[reader.fieldnames[0]] === recordId) Object.assign(row, changes);
    }
    fs.writeFileSync(file, writeCsv(reader.fieldnames, rows), 'utf8');
  }

  twoArtifacts(secondGroup = 'G2') {
    this.append('artifact-register.csv',
      artifact({ id: 'A-0001', group: 'G1', claims: 'C-0001' }),
      artifact({ id: 'A-0002', group: secondGroup, claims: 'C-0001' }));
  }
}

const some = (items, predicate) => assert.ok(items.some(predicate), JSON.stringify(items));

test('test_row_with_extra_fields_is_reported_not_crash', (t) => {
  const c = new AuditCase(t);
  c.append('person-register.csv', person('P-0003') + ',лишнее, поле');
  const result = c.audit();
  some(result.errors, (e) => e.includes('person-register.csv: строка 4 содержит больше полей'));
  assert.equal(result.counts.persons, 3);
});

test('test_row_with_missing_fields_is_reported', (t) => {
  // Строка короче заголовка: URL попадает в captured_at и т. д.
  const c = new AuditCase(t);
  c.append('artifact-register.csv', 'A-0001,https://example.org,index,Title,2026-10-28,,index-copy,clear,G1');
  some(c.audit().errors, (e) => e.includes('artifact-register.csv: строка 2 содержит меньше полей, чем заголовок (9 из 23)'));
});

test('test_fresh_case_is_clean', (t) => {
  // Плейсхолдеры шаблона отчёта (A-...., R-0001 при пустых реестрах) не дают ошибок.
  assert.deepEqual(new AuditCase(t).audit().errors, []);
});

test('test_cyrillic_output_survives_legacy_pipe_encoding', (t) => {
  // Node всегда пишет UTF-8; проверяем это на захваченном pipe, как и исходный тест.
  const c = new AuditCase(t);
  for (const script of CLI_SCRIPTS) {
    const result = runScript(script, ['--help']);
    assert.equal(result.status, 0, result.stderr);
  }
  let result = runScript('audit_evidence.mjs', ['--case-dir', c.case]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('Проверено дело'));
  result = runScript('hash_artifact.mjs', [path.join(c.case, 'missing')]);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes('Ошибка: файл не найден'));
});

test('test_init_creates_research_state', (t) => {
  const c = new AuditCase(t);
  assert.ok(fs.readFileSync(path.join(c.case, 'research-state.md'), 'utf8').includes('## Очередь проверок'));
});

test('test_partial_report_without_claims_has_no_length_gate', (t) => {
  const c = new AuditCase(t);
  c.append('final-report.md', ...Array.from({ length: 15 }, (_, n) => `Ограничение поиска ${n}: источник недоступен.`));
  const result = c.audit();
  assert.deepEqual(result.errors, []);
  assert.ok(!result.warnings.some((w) => w.includes('реестр утверждений пуст')), JSON.stringify(result.warnings));
});

const searchRow = (status, artifacts, id = 'S-0001') => `${id},,,,q,,,,${status},${artifacts},,,`;

test('test_found_search_without_artifact_warns', (t) => {
  const c = new AuditCase(t);
  c.append('search-log.csv', searchRow('found', ''));
  const result = c.audit();
  assert.equal(result.counts.searches, 1);
  some(result.warnings, (w) => w.includes('S-0001') && w.includes('artifact_ids пуст'));
});

test('test_partial_search_unknown_artifact_warns', (t) => {
  const c = new AuditCase(t);
  c.append('search-log.csv', 'S-0001,,,,q,,,,partial,A-9999,,,');
  some(c.audit().warnings, (w) => w.includes('S-0001') && w.includes('A-9999'));
});

test('test_found_search_with_artifact_or_not_found_is_clean', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('search-log.csv', searchRow('found', 'A-0001'), searchRow('not-found', '', 'S-0002'));
  const { warnings } = c.audit();
  assert.ok(!warnings.some((w) => w.includes('artifact_ids пуст')), JSON.stringify(warnings));
});

test('test_declared_group_without_artifact_is_error', (t) => {
  const c = new AuditCase(t);
  c.append('artifact-register.csv', artifact({ id: 'A-0001', group: 'G1', claims: 'C-0001' }));
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001', groups: 'G1;G2', status: 'corroborated' }));
  const result = c.audit();
  some(result.errors, (e) => e.includes('C-0001: independence_group G2'));
  some(result.warnings, (w) => w.includes('C-0001: статус corroborated'));
});

test('test_backed_groups_corroborate', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001;A-0002', groups: 'G1;G2', status: 'corroborated' }));
  const result = c.audit();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
});

test('test_copies_share_group', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts('G1');
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001;A-0002', groups: 'G1', status: 'corroborated' }));
  some(c.audit().warnings, (w) => w.includes('найдено независимых групп: 1'));
});

test('test_group_case_and_whitespace_do_not_create_independence', (t) => {
  assert.deepEqual(
    artifactGroups(['A-0001', 'A-0002'], new Map([
      ['A-0001', { independence_group: ' G1 ' }],
      ['A-0002', { independence_group: '   ' }],
    ])),
    new Set(['g1']),
  );
  const c = new AuditCase(t);
  c.twoArtifacts('  g1  ');
  c.append('artifact-register.csv', artifact({ id: 'A-0003', group: '   ', claims: 'C-0001' }));
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001;A-0002;A-0003', groups: 'G1;g1', status: 'corroborated' }));
  c.append('relationship-register.csv', relation({ id: 'R-0001', claims: 'C-0001', artifacts: '', groups: 'g1', status: 'corroborated' }));
  const result = c.audit();
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.includes('A-0003: не указан independence_group'));
  some(result.warnings, (w) => w.includes('C-0001: статус corroborated, но найдено независимых групп: 1'));
  some(result.warnings, (w) => w.includes('R-0001: статус corroborated, но указано независимых групп: 1'));
});

test('test_strong_corroboration_needs_one_direct_original_record', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.updateRow('artifact-register.csv', 'A-0001', { originality: 'derivative', provenance_level: 'documented' });
  c.updateRow('artifact-register.csv', 'A-0002', { directness: 'indirect', provenance_level: 'documented' });
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001;A-0002', groups: '', status: 'strongly-corroborated' }));
  c.append('relationship-register.csv', relation({ id: 'R-0001', claims: 'C-0001', artifacts: '', groups: '', status: 'strongly-corroborated' }));
  const { warnings } = c.audit();
  for (const id of ['C-0001', 'R-0001']) {
    some(warnings, (w) => w.startsWith(id + ': strongly-corroborated без единой прямой записи'));
  }
});

test('test_strong_corroboration_checks_provenance_and_locator', (t) => {
  assert.equal(hasDirectRecord(['A-0001'], new Map([['A-0001', {
    directness: 'direct', originality: 'original', provenance_level: 'documented',
    source_url_or_path: '   ', archival_reference: '   ',
  }]])), false);
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001;A-0002', groups: '', status: 'strongly-corroborated' }));
  c.append('relationship-register.csv', relation({ id: 'R-0001', claims: 'C-0001', artifacts: '', groups: '', status: 'strongly-corroborated' }));
  c.updateRow('artifact-register.csv', 'A-0002', { directness: 'indirect' });
  for (const [provenance, locator, qualifies] of [
    ['', 'url', false],
    ['unknown', 'url', false],
    ['documented', '', false],
    ['documented', '   ', false],
    ['documented', 'url', true],
  ]) {
    c.updateRow('artifact-register.csv', 'A-0001', { provenance_level: provenance, source_url_or_path: locator });
    const result = c.audit();
    assert.deepEqual(result.errors, []);
    for (const id of ['C-0001', 'R-0001']) {
      const missing = result.warnings.some((w) => w.startsWith(id + ': strongly-corroborated без единой прямой записи'));
      assert.equal(missing, !qualifies);
    }
  }
});

test('test_corroborated_conflicts_warn_for_claims_and_relationships', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('artifact-register.csv', artifact({ id: 'A-0003', group: 'G3', claims: '' }));
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001;A-0002', groups: '', status: 'corroborated' }));
  c.updateRow('claims-register.csv', 'C-0001', { contradicting_artifact_ids: 'A-0003' });
  c.append('relationship-register.csv',
    relation({ id: 'R-0001', claims: 'C-0001', artifacts: '', groups: '', status: 'corroborated' }),
    relation({ id: 'R-0002', claims: '', artifacts: 'A-0001;A-0002', groups: '', status: 'corroborated' }));
  c.updateRow('relationship-register.csv', 'R-0002', { contradicting_artifact_ids: 'A-0003' });
  const result = c.audit();
  assert.deepEqual(result.errors, []);
  for (const id of ['C-0001', 'R-0001', 'R-0002']) {
    some(result.warnings, (w) => w.startsWith(id + ': статус corroborated, но указаны противоречащие артефакты'));
  }
});

test('test_person_references_and_relationship_status_are_checked', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.updateRow('artifact-register.csv', 'A-0001', { person_ids: 'P-9999' });
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001', groups: '', status: 'single-source' }));
  c.updateRow('claims-register.csv', 'C-0001', { subject_person_ids: 'P-9998' });
  c.append('relationship-register.csv', relation({ id: 'R-0001', claims: 'C-0001', artifacts: '', groups: '', status: 'invented' }));
  c.updateRow('relationship-register.csv', 'R-0001', { person_b_id: 'P-9997' });
  const result = c.audit();
  for (const expected of ['A-0001: неизвестный person_id P-9999',
    'C-0001: неизвестный subject_person_id P-9998',
    'R-0001: неизвестный person_b_id P-9997']) {
    assert.ok(result.errors.includes(expected), expected);
  }
  assert.ok(result.warnings.includes("R-0001: неизвестный статус 'invented'"));
});

test('test_relationship_groups_come_from_claims', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001;A-0002', groups: '', status: 'corroborated' }));
  c.append('relationship-register.csv',
    relation({ id: 'R-0001', claims: 'C-0001', artifacts: '', groups: 'G1;G2', status: 'corroborated' }),
    relation({ id: 'R-0002', claims: '', artifacts: 'A-0001', groups: 'G1;G9', status: 'corroborated' }));
  const result = c.audit();
  assert.ok(!result.errors.some((e) => e.startsWith('R-0001')));
  some(result.errors, (e) => e.includes('R-0002: independence_group G9'));
});

test('test_report_unknown_ids_are_errors', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001', groups: '', status: 'single-source' }));
  c.append('final-report.md', '', 'Вывод [A-0001; A-0099], см. C-0042.');
  const { errors } = c.audit();
  some(errors, (e) => e.includes('A-0099'));
  some(errors, (e) => e.includes('C-0042'));
  assert.ok(!errors.some((e) => e.includes('A-0001')));
});

test('test_report_unknown_ids_with_empty_registers', (t) => {
  const c = new AuditCase(t);
  c.append('final-report.md', '', 'Вывод [A-0099], см. C-0042 и R-0003.');
  const { errors } = c.audit();
  for (const cited of ['A-0099', 'C-0042', 'R-0003']) some(errors, (e) => e.includes(cited));
});

test('test_report_status_must_match_register', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001', groups: '', status: 'single-source' }));
  c.append('relationship-register.csv', relation({ id: 'R-0001', claims: 'C-0001', artifacts: '', groups: '', status: 'single-source' }));
  c.append('final-report.md', '', '### R-0001: P-0001 — отец — P-0002', '',
    '**Статус:** `corroborated`', '',
    '| C-0001 | текст | corroborated | A-0001 |  |  |');
  const { errors } = c.audit();
  some(errors, (e) => e.includes('R-0001 — в отчёте corroborated, в реестре single-source'));
  some(errors, (e) => e.includes('C-0001 — в отчёте corroborated, в реестре single-source'));
});

test('test_summary_counts_open_items', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001', groups: '', status: 'hypothesis' }));
  c.append('final-report.md', 'Фамилия [неразборчиво], отец [предположительно: Пётр].');
  const { summary } = c.audit();
  assert.deepEqual(summary.claims_by_status, { hypothesis: 1 });
  assert.deepEqual(summary.report_markers, { неразборчиво: 1, предположительно: 1 });
});

// --- Перенесено из 1.37–1.61.0 ---

test('test_multiple_source_groups_need_explanation_not_status_upgrade', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001;A-0002', groups: 'G1;G2', status: 'single-source' }));
  // Один документ содержит номер награды, другой дату: вся связка не подтверждена дважды.
  for (const [rationale, shouldWarn] of [
    ['Номер награды виден на предмете; приказ подтверждает дату, но не номер.', false], ['', true], ['   ', true],
  ]) {
    c.updateRow('claims-register.csv', 'C-0001', { rationale });
    const result = c.audit();
    assert.deepEqual(result.errors, []);
    assert.equal(result.warnings.some((w) => w.startsWith('C-0001:')), shouldWarn, rationale);
  }
});

test('test_direct_record_accepts_split_locator_columns', () => {
  const base = { directness: 'direct', originality: 'original', provenance_level: 'documented' };
  const one = (row) => hasDirectRecord(['A-0001'], new Map([['A-0001', { ...base, ...row }]]));
  assert.equal(one({ source_url: 'https://example.org' }), true);
  assert.equal(one({ local_path: 'sources/scan.jpg' }), true);
  assert.equal(one({ source_url: ' ', local_path: '\t' }), false);
});

test('test_inline_status_and_confidence_drift_warns', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001', groups: '', status: 'single-source' }));
  c.append('final-report.md', '',
    'Вывод (C-0001, `corroborated`, moderate).',
    'Ещё раз: C-0001 · single-source, high.',
    'Верно: C-0001 · single-source, moderate.',
    'История: C-0001; тогда hypothesis, теперь иначе.',
    'Переход: (C-0001, `hypothesis` → `single-source`).');
  const result = c.audit();
  assert.deepEqual(result.errors, []);
  const warnings = result.warnings.filter((w) => w.startsWith('final-report.md:'));
  assert.equal(warnings.length, 2, JSON.stringify(warnings));
  assert.ok(warnings[0].includes('статус corroborated, в реестре single-source'));
  assert.ok(warnings[1].includes('уверенность high, в реестре moderate'));
});

test('test_html_report_ids_and_inline_statuses_are_checked', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001', groups: '', status: 'hypothesis' }));
  fs.writeFileSync(path.join(c.case, 'report.html'),
    "<html><head><style>.x::after { content: 'A-0099'; }</style></head><body>\n"
    + '<p>Вывод <span class="tag ok">подтверждено</span> <code>C-0001 · corroborated, moderate</code></p>\n'
    + '<p>См. [A-0077] и (C-0001, <code>hypothesis</code>, moderate).</p>\n'
    + '<table><tr><td><code>P-0001</code></td><td>26</td></tr></table>\n'
    + '<!-- черновик: C-0099 -->\n'
    + '<a\n href="#x">многострочный тег</a>\n'
    + '<table><tr><td>C-0001</td><td>текст</td>\n<td class="t"><span>corroborated (high)</span></td></tr></table>\n'
    + '<p>Переход: C-0001, hypothesis → corroborated; (C-0001, <code>hypothesis</code> → corroborated).</p>\n'
    + '</body></html>\n', 'utf8');
  const { errors, warnings } = c.audit();
  some(errors, (e) => e.includes('report.html: ссылка на A-0077'));
  const diagnostics = [...errors, ...warnings];
  for (const value of ['A-0099', 'P-000126', 'C-0099']) assert.ok(!diagnostics.some((e) => e.includes(value)), JSON.stringify(diagnostics));
  some(warnings, (e) => e.startsWith('report.html:2: C-0001'));
  some(warnings, (e) => e.startsWith('report.html:8: C-0001'));
  assert.ok(!warnings.some((e) => e.startsWith('report.html:3:') || e.startsWith('report.html:10:')), JSON.stringify(warnings));
});

test('test_historical_inline_status_does_not_fail_default_audit', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001;A-0002', groups: '', status: 'corroborated' }));
  c.append('final-report.md', 'История: ранее было (C-0001, hypothesis, moderate).');
  const proc = runScript('audit_evidence.mjs', ['--case-dir', c.case, '--json']);
  assert.equal(proc.status, 0, proc.stderr);
  const result = JSON.parse(proc.stdout);
  assert.deepEqual(result.errors, []);
  some(result.warnings, (w) => w.includes('возможное расхождение'));
});

test('test_markdown_like_html_prose_is_not_a_hard_status_gate', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001', groups: '', status: 'single-source' }));
  fs.writeFileSync(path.join(c.case, 'report.html'), '<p>Историческая цитата:</p><pre>| C-0001 | corroborated |</pre>', 'utf8');
  assert.deepEqual(c.audit().errors, []);
});

test('test_html_attributes_and_entities_preserve_real_text_and_source_lines', () => {
  const raw = '<p title="> C-0099">A-0001&#10; shown</p>\n'
    + '<script>const secret = "C-0088";</script><!-- A-0077 -->\n'
    + '<table><tr><td>C-0001</td><td title="> R-0099">HYPOTHESIS (HIGH)</td></tr></table>';
  const parsed = readReportHtml(raw);
  assert.equal(parsed.text.split('\n').length - 1, 2);
  assert.ok(parsed.text.includes('A-0001'));
  assert.ok(!['C-0099', 'C-0088', 'A-0077', 'R-0099'].some((value) => parsed.text.includes(value)));
  assert.deepEqual(parsed.rows, [[3, ['C-0001', 'HYPOTHESIS (HIGH)']]]);
});

test('test_multiple_groups_on_one_artifact_report_the_source_of_the_error', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.updateRow('artifact-register.csv', 'A-0001', { independence_group: 'G1; G2, G3' });
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001', groups: 'g1;G2;G3;G9', status: 'corroborated' }));
  c.append('relationship-register.csv', relation({ id: 'R-0001', claims: 'C-0001', artifacts: '', groups: 'G1;G9', status: 'corroborated' }));
  const result = c.audit();
  assert.equal(result.errors.length, 3, JSON.stringify(result.errors));
  assert.ok(result.errors[0].includes('одну группу'));
  assert.ok(result.errors.slice(1).every((error) => error.includes('G9')));
  assert.equal(result.warnings.filter((warning) => warning.includes('групп: 0')).length, 2);
});

test('test_search_summary_lists_unlinked_artifacts_only_with_readable_search_log', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: 'A-0001;A-0002', groups: '', status: 'hypothesis' }));
  c.append('search-log.csv', 'S-0001,,,,q,,,,found,A-0001,,,');
  const result = c.audit();
  assert.deepEqual(result.summary.artifacts_without_search_rows, ['A-0002']);
  assert.ok(!result.errors.length && !result.warnings.length, JSON.stringify(result));
  c.append('search-log.csv', 'S-0002,malformed');
  assert.ok(!('artifacts_without_search_rows' in c.audit().summary));
  fs.unlinkSync(path.join(c.case, 'search-log.csv'));
  assert.ok(!('artifacts_without_search_rows' in c.audit().summary));
});

test('test_warns_for_unrecognised_nonempty_confidence', (t) => {
  const c = new AuditCase(t);
  c.append('claims-register.csv', claim({ id: 'C-0001', artifacts: '', groups: '', status: 'hypothesis' }));
  c.append('relationship-register.csv', relation({ id: 'R-0001', claims: 'C-0001', artifacts: '', groups: '', status: 'hypothesis' }));
  c.updateRow('claims-register.csv', 'C-0001', { confidence: 'medium-high' });
  c.updateRow('relationship-register.csv', 'R-0001', { confidence: 'very low' });
  const result = c.audit();
  assert.deepEqual(result.errors, []);
  assert.equal(result.warnings.length, 2);
  assert.ok(result.warnings[0].includes("C-0001: confidence 'medium-high'"));
  assert.ok(result.warnings[1].includes("R-0001: confidence 'very low'"));
  c.updateRow('claims-register.csv', 'C-0001', { confidence: '' });
  c.updateRow('relationship-register.csv', 'R-0001', { confidence: 'high' });
  assert.deepEqual(c.audit().warnings, []);
});
