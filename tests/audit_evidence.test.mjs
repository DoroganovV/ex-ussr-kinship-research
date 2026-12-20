// Тесты audit_evidence.mjs на временных делах, созданных init_case.mjs.
// Запуск: npm test
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { MAX_REPORT_BYTES, artifactGroups, auditReport, checksumTarget, hasDirectRecord, readReportHtml } from '../scripts/audit_evidence.mjs';
import { dictReader, writeCsv } from '../scripts/py_compat.mjs';
import { ROOT, initCase, runScript, tempDir } from './helpers.mjs';

const CLI_SCRIPTS = ['audit_evidence.mjs', 'build_pdf.mjs', 'check_gedcom.mjs', 'familysearch.mjs', 'gwar.mjs',
  'hash_artifact.mjs', 'htr_search.mjs', 'init_case.mjs', 'register_search.mjs', 'kinship_charts.mjs', 'table_index.mjs', 'register_add.mjs'];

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

  audit(...flags) {
    return JSON.parse(runScript('audit_evidence.mjs', ['--case-dir', this.case, '--json', ...flags]).stdout);
  }

  run(script, ...args) {
    return runScript(script, ['--case-dir', this.case, ...args]);
  }

  get tmp() {
    return path.dirname(this.case);
  }

  writeBytesRegister(name, body) {
    const file = path.join(this.case, name);
    const header = fs.readFileSync(file).toString('latin1').split(/\r?\n/)[0];
    fs.writeFileSync(file, Buffer.concat([Buffer.from(header + '\n', 'latin1'), body]));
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
  const template = fs.readFileSync(path.join(ROOT, 'assets', 'research-state.template.md'), 'utf8');
  assert.equal(fs.readFileSync(path.join(c.case, 'research-state.md'), 'utf8'), template);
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
  c.append('final-report.md', 'Surname [illegible], place [tentative: Odessa].');
  assert.deepEqual(c.audit().summary.report_markers, { неразборчиво: 2, предположительно: 2 });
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

// --- Перекрёстные ссылки, кодировки, --report, --search-log и --verify-local-files (upstream 1.80) ---

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const cp1251 = (text) => Buffer.from([...text].map((char) => {
  const code = char.codePointAt(0);
  return code >= 0x410 && code <= 0x44f ? code - 0x410 + 0xc0 : code;
}));
const rewrite = (file, transform) => {
  const reader = dictReader(fs.readFileSync(file, 'utf8'));
  const [fields, rows] = transform(reader.fieldnames, reader.rows.map((entry) => entry.row));
  fs.writeFileSync(file, writeCsv(fields, rows.map((row) => Object.fromEntries(fields.map((key) => [key, row[key] ?? ''])))), 'utf8');
};
const localFiles = (result) => result.summary.local_files;
const withArtifact = (t, changes) => {
  const c = new AuditCase(t);
  c.append('artifact-register.csv', artifact({ id: 'A-0001', group: 'G1', claims: '' }));
  if (changes) c.updateRow('artifact-register.csv', 'A-0001', changes);
  return c;
};

test('test_person_sources_and_search_targets_resolve_in_the_case', (t) => {
  const c = withArtifact(t);
  c.updateRow('person-register.csv', 'P-0001', { source_artifact_ids: 'A-0001; A-9999' });
  c.append('search-log.csv', 'S-0001,,P-0001; P-9999,,,,,,not-found,,,,');
  const result = c.audit();
  assert.deepEqual(result.errors, []);
  assert.equal(result.warnings.length, 2);
  some(result.warnings, (w) => w.includes('P-0001') && w.includes('A-9999'));
  some(result.warnings, (w) => w.includes('S-0001') && w.includes('P-9999'));
  c.updateRow('person-register.csv', 'P-0001', { source_artifact_ids: 'A-0001' });
  c.updateRow('search-log.csv', 'S-0001', { target_person_ids: 'P-0001,P-0002' });
  assert.deepEqual(c.audit().warnings, []);
});

test('test_optional_reference_columns_can_be_absent', (t) => {
  const c = new AuditCase(t);
  for (const [name, field] of [['person-register.csv', 'source_artifact_ids'], ['search-log.csv', 'target_person_ids']]) {
    rewrite(path.join(c.case, name), (fields, rows) => [fields.filter((key) => key !== field), rows]);
  }
  const result = c.audit();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
});

test('test_cp1251_register_is_reported_not_crash', (t) => {
  // Excel на русской Windows сохраняет CSV в cp1251: нужна понятная ошибка, а не трассировка.
  const c = new AuditCase(t);
  c.writeBytesRegister('person-register.csv', cp1251('P-0001,Иванов Иван,,,,,,,,,,,,,,\n'));
  const proc = c.run('audit_evidence.mjs', '--json');
  assert.ok(!proc.stderr.includes('    at '), proc.stderr);
  assert.equal(proc.status, 1);
  some(JSON.parse(proc.stdout).errors, (e) => e.includes('person-register.csv: не удалось прочитать как UTF-8') && e.includes('сохраните файл в кодировке UTF-8'));
});

test('test_nul_byte_and_csv_parse_errors_are_reported_not_crash', (t) => {
  const c = new AuditCase(t);
  for (const body of [Buffer.from('P-0001,a\0b,,,,,,,,,,,,,,\n'), Buffer.from('P-0001,' + 'x'.repeat(200_000) + ',,,,,,,,,,,,,,\n')]) {
    c.writeBytesRegister('person-register.csv', body);
    const proc = c.run('audit_evidence.mjs', '--json');
    assert.ok(!proc.stderr.includes('    at '), proc.stderr);
    assert.equal(proc.status, 1);
    some(JSON.parse(proc.stdout).errors, (e) => e.startsWith('person-register.csv: ошибка разбора CSV'));
  }
});

test('test_utf8_bom_register_is_still_read', (t) => {
  const c = new AuditCase(t);
  const file = path.join(c.case, 'person-register.csv');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fs.readFileSync(file)]));
  assert.deepEqual(c.audit().errors, []);
});

test('test_kinship_charts_reports_cp1251_register_not_crash', (t) => {
  const c = new AuditCase(t);
  c.writeBytesRegister('person-register.csv', cp1251('P-0001,Иванов Иван,,,,,,,,,,,,,,\n'));
  const proc = c.run('kinship_charts.mjs', '--root', 'P-0001', '--out', path.join(c.tmp, 'chart.html'));
  assert.ok(!proc.stderr.includes('    at '), proc.stderr);
  assert.notEqual(proc.status, 0);
  assert.ok(proc.stderr.includes('person-register.csv: не удалось прочитать как UTF-8'), proc.stderr);
});

test('test_intentional_id_gaps_do_not_fail_strict_audit', (t) => {
  // Удалённые или объединённые строки оставляют пропуски; перенумеровывать ID ради аудита нельзя.
  const c = new AuditCase(t);
  c.append('search-log.csv', 'S-0010,,,,,,,,not-found,,,,', 'S-0013,,,,,,,,not-found,,,,');
  const proc = c.run('audit_evidence.mjs', '--json', '--strict');
  assert.equal(proc.status, 0, proc.stderr);
  assert.deepEqual(JSON.parse(proc.stdout).warnings, []);
});

test('test_large_report_does_not_prevent_auditing_the_other_report', (t) => {
  const c = new AuditCase(t);
  fs.truncateSync(path.join(c.case, 'final-report.md'), MAX_REPORT_BYTES + 1);
  fs.writeFileSync(path.join(c.case, 'report.html'), '\ufeff<p>Source [A-0099].</p>', 'utf8');
  const { errors } = c.audit();
  some(errors, (e) => e.startsWith('final-report.md:') && e.includes(String(MAX_REPORT_BYTES)));
  some(errors, (e) => e.startsWith('report.html:') && e.includes('A-0099'));
});

test('test_report_archival_fonds_and_urls_are_not_ids', (t) => {
  // Фонды советского периода (R-…) и пути в адресах архивов совпадают с форматом ID.
  const c = new AuditCase(t);
  c.append('final-report.md', '', 'Справка: ГАРФ, ф. R-7021, оп. 148; ЦГА СПб, Ф. R-9713; fond R-1234; фонд № R-55.',
    'Опись: https://spbarchives.ru/cga/R-9713/4/65 и spbarchives.ru/cga/R-4321/1.', 'Сканы: www.example.org/A-0500/P-0600.');
  fs.writeFileSync(path.join(c.case, 'report.html'), '<html><body><p><a href="https://spbarchives.ru/cga/R-9713/4/65">ЦГА СПб, ф. R-9713</a>, '
    + 'spbarchives.ru/cga/R-4321/1</p></body></html>\n', 'utf8');
  const { errors } = c.audit();
  for (const fond of ['R-7021', 'R-9713', 'R-1234', 'R-55', 'R-4321', 'A-0500', 'P-0600']) {
    assert.ok(!errors.some((e) => e.includes(fond)), fond + JSON.stringify(errors));
  }
});

test('test_report_unknown_ids_next_to_fonds_are_still_errors', (t) => {
  const c = new AuditCase(t);
  c.append('final-report.md', '', 'ГАРФ, ф. R-7021 — см. R-0003 и [A-0012/A-0013]; файл R-0004.', 'Шифр (fond R-1) не мешает C-0042.');
  const { errors } = c.audit();
  for (const cited of ['R-0003', 'R-0004', 'A-0012', 'A-0013', 'C-0042']) some(errors, (e) => e.includes(cited));
  assert.ok(!errors.some((e) => e.includes('R-7021') || e.includes('R-1,')), JSON.stringify(errors));
});

test('test_report_url_markup_does_not_hide_adjacent_registry_ids', () => {
  const text = '[описание](https://example.org/(R-7021))C-9999 и ф. `R-7021`; [ART-0001/ART-9999] https://[::1]/R-7021';
  const [errors] = auditReport(text, new Map([['C-', new Set()], ['R-', new Set()], ['ART-', new Set(['ART-0001'])]]), new Map());
  some(errors, (e) => e.includes('C-9999'));
  some(errors, (e) => e.includes('ART-9999'));
  assert.ok(!errors.some((e) => e.includes('R-7021')), JSON.stringify(errors));
});

test('test_adjacent_markdown_links_mask_each_url_but_keep_visible_ids', () => {
  const ids = () => new Map([['C-', new Set()], ['R-', new Set()]]);
  const text = '[one](https://example.org/R-7021)[two](https://example.org/?ref=C-9999)';
  assert.deepEqual(auditReport(text, ids(), new Map())[0], []);
  const [errors] = auditReport(text + '[C-8888](https://example.org/?ref=C-7777)', ids(), new Map());
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes('C-8888'));
});

test('test_selected_reports_are_audited_under_their_own_names', (t) => {
  const c = new AuditCase(t);
  c.twoArtifacts();
  const reports = path.join(c.case, 'reports');
  fs.mkdirSync(reports);
  fs.writeFileSync(path.join(reports, 'branch-a.html'), '<p>Источник [A-0001].</p>', 'utf8');
  fs.writeFileSync(path.join(reports, 'branch-b.html'), '<p>Источник [A-0077].</p>', 'utf8');
  fs.writeFileSync(path.join(reports, 'notes.md'), 'См. C-0042.\n', 'utf8');
  fs.writeFileSync(path.join(c.case, 'report.html'), '<p>Источник [A-0055].</p>', 'utf8');
  const { errors } = c.audit('--report', 'reports/branch-a.html', '--report', 'reports/branch-b.html', '--report', path.join(reports, 'notes.md'));
  some(errors, (e) => e.startsWith('reports/branch-b.html: ссылка на A-0077'));
  some(errors, (e) => e.startsWith('reports/notes.md: ссылка на C-0042'));
  assert.ok(!errors.some((e) => e.includes('branch-a.html') || e.includes('A-0055')), JSON.stringify(errors));
  // Без --report проверяются только корневые отчёты, как раньше.
  assert.deepEqual(c.audit().errors.filter((e) => e.includes('ссылка')), ['report.html: ссылка на A-0055, которого нет в реестрах']);
});

test('test_explicit_report_outside_the_case_and_missing_report', (t) => {
  const c = new AuditCase(t);
  const outside = path.join(c.tmp, 'site', 'branch.html');
  fs.mkdirSync(path.dirname(outside));
  fs.writeFileSync(outside, '<p>Источник [A-0099].</p>', 'utf8');
  const { errors } = c.audit('--report', outside, '--report', 'reports/absent.html');
  some(errors, (e) => e.startsWith(`${outside}: ссылка на A-0099`));
  assert.ok(errors.includes('reports/absent.html: отчёт не найден'), JSON.stringify(errors));
  some(c.audit('--report', 'notes.txt').errors, (e) => e.includes('неизвестный вид отчёта'));
  assert.deepEqual(c.audit().errors, []);
});

test('test_search_log_parts_are_combined_and_ids_must_be_unique', (t) => {
  const c = new AuditCase(t);
  const header = fs.readFileSync(path.join(c.case, 'search-log.csv'), 'utf8').split(/\r?\n/)[0];
  const parts = path.join(c.case, 'search-log');
  fs.mkdirSync(parts);
  fs.writeFileSync(path.join(parts, '2026-11.csv'), header + '\nS-0001,,,,,,,,not-found,,,,\n', 'utf8');
  fs.writeFileSync(path.join(parts, '2026-12.csv'), header + '\nS-0002,,P-9999,,,,,,not-found,,,,\n', 'utf8');
  const flags = ['--search-log', 'search-log/2026-11.csv', '--search-log', 'search-log/2026-12.csv'];
  const result = c.audit(...flags);
  assert.deepEqual(result.errors, []);
  assert.equal(result.counts.searches, 2);
  some(result.warnings, (w) => w.includes('S-0002') && w.includes('P-9999'));
  fs.appendFileSync(path.join(parts, '2026-12.csv'), 'S-0001,,,,,,,,not-found,,,,\n', 'utf8');
  const { errors } = c.audit(...flags);
  assert.ok(errors.includes('Дублирующийся ID поиска S-0001: search-log/2026-11.csv, search-log/2026-12.csv'), JSON.stringify(errors));
});

test('test_optional_search_log_may_be_absent_but_must_be_readable_if_present', (t) => {
  const c = new AuditCase(t);
  const file = path.join(c.case, 'search-log.csv');
  c.writeBytesRegister('search-log.csv', Buffer.from('S-0001,,,,\xff,,,,not-found,,,,\n', 'latin1'));
  const proc = c.run('audit_evidence.mjs', '--json');
  assert.equal(proc.status, 1);
  const result = JSON.parse(proc.stdout);
  some(result.errors, (e) => e.includes('search-log.csv: не удалось прочитать как UTF-8'));
  assert.ok(!('artifacts_without_search_rows' in result.summary));
  fs.unlinkSync(file);
  assert.equal(c.run('audit_evidence.mjs', '--json').status, 0);
  fs.mkdirSync(file);
  assert.equal(c.run('audit_evidence.mjs', '--json').status, 1);
});

test('test_partial_log_selection_checks_readable_rows_without_claiming_missing_links', (t) => {
  const c = withArtifact(t);
  c.append('search-log.csv', 'S-0001,,,,q,,,,not-found,,,,');
  fs.writeFileSync(path.join(c.case, 'bad.csv'), Buffer.from('search_id,result_status,artifact_ids\nS-0002,found,\xff\n', 'latin1'));
  for (const part of ['bad.csv', 'missing.csv', '../outside.csv']) {
    const proc = c.run('audit_evidence.mjs', '--json', '--search-log', 'search-log.csv', '--search-log', part);
    assert.equal(proc.status, 1, part);
    const result = JSON.parse(proc.stdout);
    some(result.errors, (e) => e.includes(part));
    assert.equal(result.counts.searches, 1);
    assert.deepEqual(result.warnings, []);
    assert.ok(!('artifacts_without_search_rows' in result.summary));
  }
});

test('test_external_relative_report_is_relative_to_the_case', (t) => {
  const c = new AuditCase(t);
  const report = path.join(path.dirname(c.case), 'branch.html');
  fs.writeFileSync(report, '<p>Source [A-0099].</p>', 'utf8');
  const { errors } = c.audit('--report', '../branch.html');
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.ok(errors[0].includes(fs.realpathSync(report)), errors[0]);
  assert.ok(errors[0].includes('A-0099'));
});

test('test_repeated_report_and_log_aliases_are_read_once', (t) => {
  const c = new AuditCase(t);
  const report = path.join(c.case, 'report.html');
  fs.writeFileSync(report, '<p>[illegible] Source [A-0099].</p>', 'utf8');
  c.append('search-log.csv', 'S-0001,,,,,,,,not-found,,,,');
  const result = c.audit('--report', 'report.html', '--report', report, '--search-log', 'search-log.csv', '--search-log', path.join(c.case, 'search-log.csv'));
  assert.equal(result.errors.length, 1, JSON.stringify(result.errors));
  assert.equal(result.counts.searches, 1);
  assert.equal(result.summary.report_markers['неразборчиво'], 1);
});

test('test_search_log_part_must_exist_and_stay_in_the_case', (t) => {
  const c = new AuditCase(t);
  const outside = path.join(c.tmp, 'other.csv');
  fs.copyFileSync(path.join(c.case, 'search-log.csv'), outside);
  const { errors } = c.audit('--search-log', 'search-log/absent.csv', '--search-log', '../other.csv', '--search-log', outside);
  for (const expected of ['search-log/absent.csv: журнал поиска не найден', '--search-log ../other.csv: путь вне папки дела',
    `--search-log ${outside}: путь вне папки дела`]) assert.ok(errors.includes(expected), `${expected}\n${JSON.stringify(errors)}`);
});

test('test_duplicate_search_id_in_the_default_log_and_linked_part', (t) => {
  const c = new AuditCase(t);
  c.append('search-log.csv', 'S-0001,,,,,,,,not-found,,,,', 'S-0001,,,,,,,,not-found,,,,');
  assert.ok(c.audit().errors.includes('Дублирующийся ID поиска S-0001: search-log.csv'));
  const outside = path.join(c.tmp, 'other.csv');
  fs.writeFileSync(outside, 'search_id,result_status,artifact_ids\n', 'utf8');
  try {
    fs.symlinkSync(outside, path.join(c.case, 'linked.csv'));
  } catch (error) {
    t.skip(`symbolic links unavailable: ${error.code}`);
    return;
  }
  assert.ok(c.audit('--search-log', 'linked.csv').errors.includes('linked.csv: журнал поиска ведёт за пределы папки дела'));
});

test('test_verify_local_files_detects_changes_and_missing_files_only_on_request', (t) => {
  const c = withArtifact(t);
  const file = path.join(c.case, 'scan with spaces.bin');
  fs.writeFileSync(file, 'first version');
  c.updateRow('artifact-register.csv', 'A-0001', { sha256: sha('first version').toUpperCase(), source_url_or_path: 'https://example.invalid/folio ; scan with spaces.bin' });
  assert.equal(localFiles(c.audit('--verify-local-files')).matched, 1);
  fs.writeFileSync(file, 'second version');
  const normal = c.audit();
  assert.ok(!normal.errors.length && !normal.warnings.length, JSON.stringify(normal));
  assert.ok(!('local_files' in normal.summary));
  const changed = c.audit('--verify-local-files');
  assert.equal(localFiles(changed).mismatched, 1);
  assert.ok(changed.errors[0].includes('A-0001'));
  fs.unlinkSync(file);
  const missing = c.audit('--verify-local-files');
  assert.equal(localFiles(missing).unavailable, 1);
  assert.ok(missing.warnings[0].includes('A-0001'));
});

test('test_local_checks_honor_snapshot_provenance_and_split_locators', (t) => {
  const c = new AuditCase(t);
  fs.writeFileSync(path.join(c.case, 'snapshot.json'), 'index entry');
  const digest = sha('index entry');
  const copy = path.join(c.case, 'original.bin');
  fs.writeFileSync(copy, 'original');
  const copyDigest = sha('original');
  const register = path.join(c.case, 'artifact-register.csv');
  const fields = fs.readFileSync(register, 'utf8').replace('source_url_or_path', 'source_url,local_path').trim().split(',');
  const note = 'source_key=synthetic; snapshot=snapshot.json';
  const rows = [
    [copy, note, digest], // прежний снимок register_search
    [copy, note + '; sha256_of=snapshot; reviewed', digest],
    [copy, note + `; sha256_of=${copy}`, copyDigest],
    [copy, note + '; local_copy_hash=unavailable', copyDigest],
    ['', '', digest], // только удалённый адрес, сверять нечего
    [copy, '', ''], // нет эталонной суммы
  ].map(([local, notes, hash], index) => ({ artifact_id: `A-${String(index + 1).padStart(4, '0')}`, independence_group: `G${index + 1}`,
    sha256: hash, local_path: local, source_url: 'https://example.invalid/item', access_notes: notes }));
  fs.writeFileSync(register, writeCsv(fields, rows.map((row) => Object.fromEntries(fields.map((key) => [key, row[key] ?? ''])))), 'utf8');
  const checked = c.audit('--verify-local-files');
  assert.ok(!checked.warnings.length && !checked.errors.length, JSON.stringify(checked));
  assert.equal(localFiles(checked).matched, 4);
  assert.equal(localFiles(checked).skipped, 2);
});

test('test_unavailable_snapshot_does_not_fall_back_to_a_matching_copy', (t) => {
  const c = withArtifact(t, { sha256: sha('identical bytes'), source_url_or_path: 'scan.bin',
    access_notes: 'source_key=synthetic; snapshot=missing.json; sha256_of=snapshot' });
  fs.writeFileSync(path.join(c.case, 'scan.bin'), 'identical bytes');
  const checked = c.audit('--verify-local-files');
  assert.equal(localFiles(checked).unavailable, 1);
  assert.ok(checked.warnings[0].includes('missing.json'));
});

test('test_explicit_copy_hash_target_does_not_fall_back_to_another_file', (t) => {
  const c = withArtifact(t, { sha256: sha('expected bytes'), source_url_or_path: 'different.bin',
    access_notes: 'source_key=synthetic; snapshot=note.json; sha256_of=original.bin' });
  const copy = path.join(c.case, 'different.bin');
  fs.writeFileSync(copy, 'expected bytes');
  const checked = c.audit('--verify-local-files');
  assert.equal(localFiles(checked).unavailable, 1);
  assert.ok(checked.warnings[0].includes('original.bin'));
  fs.writeFileSync(path.join(c.case, 'original.bin'), 'expected bytes');
  fs.writeFileSync(copy, 'different bytes');
  assert.equal(localFiles(c.audit('--verify-local-files')).matched, 1);
});

test('test_locator_listing_several_files_matches_the_digest_of_one_of_them', (t) => {
  const c = withArtifact(t, { sha256: sha('full page'), source_url_or_path: 'crop.jpg; full.jpg; https://example.invalid/folio' });
  fs.writeFileSync(path.join(c.case, 'crop.jpg'), 'crop');
  fs.writeFileSync(path.join(c.case, 'full.jpg'), 'full page');
  const checked = c.audit('--verify-local-files');
  assert.ok(!checked.warnings.length && !checked.errors.length, JSON.stringify(checked));
  assert.equal(localFiles(checked).matched, 1);
  fs.writeFileSync(path.join(c.case, 'full.jpg'), 'edited page');
  const changed = c.audit('--verify-local-files');
  assert.deepEqual(changed.errors, []);
  assert.equal(localFiles(changed).unattributed, 1);
  assert.ok(changed.warnings[0].includes('A-0001'));
  assert.ok(changed.warnings[0].includes('2 из 2'), changed.warnings[0]);
  for (const name of ['crop.jpg', 'full.jpg']) fs.unlinkSync(path.join(c.case, name));
  assert.equal(localFiles(c.audit('--verify-local-files')).unavailable, 1);
});

test('test_single_local_entry_before_links_is_the_hash_referent', (t) => {
  const c = withArtifact(t, { sha256: sha('page'), source_url_or_path: 'page.jpg; https://example.invalid/a; https://example.invalid/b' });
  const page = path.join(c.case, 'page.jpg');
  fs.writeFileSync(page, 'page');
  assert.equal(localFiles(c.audit('--verify-local-files')).matched, 1);
  fs.writeFileSync(page, 'changed');
  const changed = c.audit('--verify-local-files');
  assert.equal(localFiles(changed).mismatched, 1);
  assert.ok(changed.errors[0].includes('page.jpg'));
});

test('test_snapshot_hash_referent_is_not_widened_to_listed_files', (t) => {
  const c = withArtifact(t, { sha256: sha('expected bytes'), source_url_or_path: 'a.bin; b.bin',
    access_notes: 'source_key=synthetic; snapshot=missing.json; sha256_of=snapshot' });
  fs.writeFileSync(path.join(c.case, 'a.bin'), 'other');
  fs.writeFileSync(path.join(c.case, 'b.bin'), 'expected bytes');
  const checked = c.audit('--verify-local-files');
  assert.equal(localFiles(checked).unavailable, 1);
  assert.equal(localFiles(checked).matched, 0);
});

test('test_url_first_and_sparse_lists_still_check_the_local_copy', (t) => {
  const c = withArtifact(t);
  const page = path.join(c.case, 'page.bin');
  fs.writeFileSync(page, 'page');
  for (const locator of ['https://example.invalid/item; page.bin', 'https://example.invalid/item ; page.bin', '; page.bin; ; page.bin; https://example.invalid/item; ']) {
    c.updateRow('artifact-register.csv', 'A-0001', { sha256: sha('page'), source_url_or_path: locator });
    const checked = c.audit('--verify-local-files');
    assert.equal(localFiles(checked).matched, 1, locator);
    assert.ok(!checked.errors.length && !checked.warnings.length, locator);
  }
  fs.writeFileSync(page, 'changed');
  assert.equal(localFiles(c.audit('--verify-local-files')).mismatched, 1);
});

test('test_uri_semicolons_do_not_name_local_files', (t) => {
  const c = withArtifact(t, { sha256: sha('same bytes'), source_url_or_path: 'https://example.invalid/item;parameter' });
  fs.writeFileSync(path.join(c.case, 'parameter'), 'same bytes');
  const checked = c.audit('--verify-local-files');
  assert.equal(localFiles(checked).skipped, 1);
  assert.ok(!checked.errors.length && !checked.warnings.length);
});

test('test_literal_semicolon_filename_and_explicit_path_are_not_widened', (t) => {
  const c = withArtifact(t, { sha256: sha('crop'), source_url_or_path: 'full; crop.bin' });
  fs.writeFileSync(path.join(c.case, 'full; crop.bin'), 'full');
  fs.writeFileSync(path.join(c.case, 'crop.bin'), 'crop');
  let checked = c.audit('--verify-local-files');
  assert.equal(localFiles(checked).mismatched, 1);
  assert.equal(localFiles(checked).matched, 0);
  rewrite(path.join(c.case, 'artifact-register.csv'), (fields, rows) => {
    Object.assign(rows[0], { local_path: 'missing.bin', source_url_or_path: 'full; crop.bin' });
    return [[...fields, 'local_path'], rows];
  });
  checked = c.audit('--verify-local-files');
  assert.equal(localFiles(checked).unavailable, 1);
  assert.equal(localFiles(checked).matched, 0);
});

test('test_checksum_target_keeps_drive_and_colon_paths_local', () => {
  for (const locator of ['C://scans/page.bin', 'C:\\scans\\page.bin', 'scan:page.bin']) assert.equal(checksumTarget({ source_url_or_path: locator }), locator);
});

test('test_registered_snapshot_and_copy_are_verified_against_their_own_bytes', (t) => {
  const c = new AuditCase(t);
  fs.writeFileSync(path.join(c.case, 'copy.bin'), 'synthetic copy');
  const payload = { source: 'manual', source_or_domain: 'synthetic', query: 'synthetic',
    items: [{ id: 'snapshot-only', source_title: 'Synthetic note', source_url: 'https://example.invalid/item' }] };
  const input = path.join(c.case, 'input.json');
  const register = () => {
    fs.writeFileSync(input, JSON.stringify(payload), 'utf8');
    const proc = c.run('register_search.mjs', '--input', input, '--research-goal', 'synthetic');
    assert.equal(proc.status, 0, proc.stderr);
  };
  register();
  rewrite(path.join(c.case, 'artifact-register.csv'), (fields, rows) => [
    [...fields.map((key) => (key === 'source_url_or_path' ? 'source_url' : key)), 'local_path'],
    rows.map((row) => ({ ...row, source_url: row.source_url_or_path, local_path: '' })),
  ]);
  payload.items = [{ id: 'copy', source_title: 'Synthetic copy', source_url: 'https://example.invalid/item', local_path: 'copy.bin' }];
  register();
  const checked = c.audit('--verify-local-files');
  assert.equal(localFiles(checked).matched, 2, JSON.stringify(checked));
  assert.deepEqual(checked.errors, []);
});
