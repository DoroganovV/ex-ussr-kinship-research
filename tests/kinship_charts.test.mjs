// Схемы родства: нейтральный порядок родителей, приватность и корректность SVG.
// Запуск: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { CliExit } from '../scripts/cli.mjs';
import {
  CHARTS, ChartExit, ancestorSlots, cleanLabel, spouseNote, wrapLines, descendantTree, loadFamily, main, parseArgs, yearSpan,
} from '../scripts/kinship_charts.mjs';
import { ROOT, captureIo, tempDir } from './helpers.mjs';
import { iterElements, parseXml } from '../scripts/xml_lite.mjs';
import { PyValueError, checkedDirectory, privateBytes } from '../scripts/research_common.mjs';

const PEOPLE = [
  ['P-1', 'Тестов Иван Петрович (пользователь)', 'living', '', ''],
  ['P-2', 'Тестов Пётр Сидорович', 'deceased', '12.03.1950 (по свидетельству)', '2001'],
  ['P-3', 'Тестова Анна Ивановна', 'deceased', '1952', ''],
  ['P-4', 'Тестов Сидор Лукич — кандидат', 'deceased-presumed', '~1920', ''],
  ['P-5', 'Мария <Пример>', 'deceased', '', '1990'],
  ['P-6', 'Тестова Ольга Петровна', 'living', '1975', ''],
  ['P-7', 'Тестов Лука', 'deceased', '', ''],
];
const RELATIONS = [
  ['R-1', 'P-3', 'parent-of', 'P-1', 'single-source'], // мать указана первой
  ['R-2', 'P-2', 'parent-of', 'P-1', 'corroborated'],
  ['R-3', 'P-2', 'spouse-of', 'P-3', 'single-source'],
  ['R-4', 'P-4', 'parent-of', 'P-2', 'hypothesis'],
  ['R-5', 'P-5', 'parent-of', 'P-2', 'contradicted'], // не рисуется
  ['R-6', 'P-2', 'parent-of', 'P-6', 'single-source'],
  ['R-7', 'P-7', 'parent-of', 'P-4', 'hypothesis'],
];

const csvCell = (value) => (/[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
const csvRows = (rows) => rows.map((row) => row.map(csvCell).join(',') + '\r\n').join('');
const REL_HEADER = ['relationship_id', 'person_a_id', 'relationship_type', 'person_b_id', 'status'];

function setup(t) {
  const kase = tempDir(t);
  fs.writeFileSync(path.join(kase, 'person-register.csv'),
    csvRows([['person_id', 'preferred_label', 'living_status', 'birth_estimate', 'death_estimate'], ...PEOPLE]), 'utf8');
  fs.writeFileSync(path.join(kase, 'relationship-register.csv'), csvRows([REL_HEADER, ...RELATIONS]), 'utf8');
  const runChart = (...extra) => main(['--case-dir', kase, '--root', 'P-1', ...extra], captureIo());
  const addRelation = (row) => fs.appendFileSync(path.join(kase, 'relationship-register.csv'), csvRows([row]), 'utf8');
  const chart = (name) => fs.readFileSync(path.join(kase, 'charts', `${name}.svg`), 'utf8');
  // Колонка характера связи: legal у R-2, остальные пустые, плюс дополнительные строки.
  const withNature = (extra = []) => {
    const rows = RELATIONS.map((row) => [...row, row[0] === 'R-2' ? 'legal' : '']);
    fs.writeFileSync(path.join(kase, 'relationship-register.csv'), csvRows([[...REL_HEADER, 'biological_legal_household'], ...rows, ...extra]), 'utf8');
  };
  return { kase, runChart, addRelation, chart, withNature };
}

test('test_parent_slots_are_neutral_and_contradicted_rows_are_omitted', (t) => {
  const { kase } = setup(t);
  const [family] = loadFamily(kase);
  const nodes = ancestorSlots(family, 'P-1', 5);
  assert.deepEqual(nodes.get(2), ['P-2', 'corroborated']);
  assert.deepEqual(nodes.get(3), ['P-3', 'single-source']);
  assert.ok(![...nodes.values()].some(([pid]) => pid === 'P-5'));
  assert.deepEqual([...ancestorSlots(family, 'P-1', 2).keys()].sort(), [1, 2, 3]);
  assert.ok(!('sex' in family.people.get('P-2')));
});

test('test_more_than_two_parents_omit_only_affected_expansion', async (t) => {
  const c = setup(t);
  c.addRelation(['R-8', 'P-6', 'parent-of', 'P-1', 'hypothesis']);
  const [family] = loadFamily(c.kase);
  assert.deepEqual([...ancestorSlots(family, 'P-1', 5)], [[1, ['P-1', 'root']]]);
  assert.equal(await c.runChart('--charts', 'pedigree-landscape'), 0);
  const text = c.chart('pedigree-landscape');
  assert.ok(text.includes('больше двух родителей'));
  assert.ok(!text.includes('линия отца'));
});

test('test_cycles_are_omitted_and_visibly_qualified', async (t) => {
  const c = setup(t);
  c.addRelation(['R-8', 'P-1', 'parent-of', 'P-7', 'single-source']);
  assert.equal(await c.runChart('--generations', '7', '--charts', 'pedigree-landscape'), 0);
  assert.ok(c.chart('pedigree-landscape').includes('цикл parent-of'));
});

test('test_selected_language_covers_chart_titles_and_evidence_warnings', async (t) => {
  const c = setup(t);
  c.addRelation(['R-8', 'P-2', 'parent-of', 'P-1', 'contradicted']);
  for (const [lang, title, warning] of [['en', 'Fan chart', 'records conflict'], ['ru', 'Веерная диаграмма', 'противоречащая строка']]) {
    assert.equal(await c.runChart('--charts', 'fan', '--lang', lang, '--overwrite'), 0);
    const text = c.chart('fan');
    const root = parseXml(text);
    assert.equal(root.attrs.lang, lang);
    assert.ok(text.includes(`<title>${title}</title>`), lang);
    assert.ok(text.includes(warning), lang);
  }
});

test('test_explicit_trusted_custom_output_remains_supported', async (t) => {
  const c = setup(t);
  const custom = path.join(tempDir(t), 'exports', 'nested');
  assert.equal(await c.runChart('--charts', 'fan', '--out', custom), 0);
  assert.ok(fs.statSync(path.join(custom, 'fan.svg')).isFile());
  assert.equal(await c.runChart('--charts', 'fan', '--out', custom, '--overwrite'), 0);
});

test('test_directory_link_is_rejected_before_output', (t) => {
  const c = setup(t);
  const target = tempDir(t);
  const linked = path.join(c.kase, 'charts');
  try {
    fs.symlinkSync(target, linked, 'junction');
  } catch {
    t.skip('links unavailable');
    return;
  }
  assert.throws(() => checkedDirectory(linked, { caseRoots: [c.kase], create: true }), PyValueError);
  assert.deepEqual(fs.readdirSync(target), []);
});

test('test_exclusive_create_preserves_a_file_after_a_stale_preflight', (t) => {
  const c = setup(t);
  const directory = checkedDirectory(path.join(c.kase, 'ordinary'), { caseRoots: [c.kase], create: true });
  const file = path.join(directory, 'fan.svg');
  fs.writeFileSync(file, 'preserve');
  assert.throws(() => privateBytes(file, Buffer.from('new')), (error) => error.code === 'EEXIST');
  assert.equal(fs.readFileSync(file, 'utf8'), 'preserve');
});

test('test_aliases_and_date_qualifications_are_not_silently_resolved', (t) => {
  const c = setup(t);
  assert.equal(yearSpan({ living_status: 'deceased', death_estimate: '1980 или 1984 (погребение?)' }), '† 1980 или 1984 (погребение?)');
  assert.equal(yearSpan({ living_status: 'unknown', birth_estimate: '1950' }), '');
  const [family] = loadFamily(c.kase);
  assert.ok(family.people.get('P-2').years.includes('(по свидетельству)'));
  assert.equal(family.people.get('P-1').years, '');
  assert.equal(family.people.get('P-6').years, '');
  assert.equal(cleanLabel('Иван (Иоанн) — кандидат'), 'Иван (Иоанн) — кандидат');
  assert.ok(wrapLines('ОченьДлинноеИмяБезПробелов', 8, 2)[0].endsWith('…'));
});

test('test_spouse_hypothesis_remains_labeled_and_nature_is_retained', async (t) => {
  const c = setup(t);
  c.addRelation(['R-8', 'P-1', 'spouse-of', 'P-6', 'hypothesis']);
  const [family] = loadFamily(c.kase);
  assert.ok(spouseNote(family, 'P-1', 'ru').includes('[гипотеза]'));
  c.withNature([['R-8', 'P-1', 'spouse-of', 'P-6', 'hypothesis', '']]);
  assert.equal(await c.runChart('--charts', 'pedigree-landscape,descendancy', '--descendancy-root', 'P-1'), 0);
  assert.ok(c.chart('pedigree-landscape').includes('parent-of: legal'));
  assert.ok(c.chart('descendancy').includes('[гипотеза]'));
});

test('test_contradictory_duplicate_is_not_promoted_to_strongest_edge', (t) => {
  const c = setup(t);
  c.addRelation(['R-8', 'P-2', 'parent-of', 'P-1', 'contradicted']);
  const [family] = loadFamily(c.kase);
  assert.ok(family.parents.get('P-1').some(([pid, strength]) => pid === 'P-2' && strength === 'hypothesis'));
  assert.ok(family.warnings.some((warning) => warning.includes('противоречащая')));
});

test('test_natures_do_not_cross_relationship_kinds_or_drop_alternatives', async (t) => {
  const c = setup(t);
  c.withNature([['R-8', 'P-2', 'parent-of', 'P-1', 'hypothesis', 'household'], ['R-9', 'P-2', 'spouse-of', 'P-1', 'hypothesis', 'spouse annotation']]);
  assert.equal(await c.runChart('--charts', 'pedigree-landscape'), 0);
  const text = c.chart('pedigree-landscape');
  assert.ok(text.includes('parent-of: legal; household'));
  assert.ok(!text.includes('parent-of: legal; household; spouse annotation'));
});

test('test_new_chart_outputs_are_private_without_chmod_existing_directories', { skip: process.platform === 'win32' && 'POSIX permission bits' }, async (t) => {
  const c = setup(t);
  assert.equal(await c.runChart('--charts', 'fan'), 0);
  assert.equal(fs.statSync(path.join(c.kase, 'charts')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(c.kase, 'charts', 'fan.svg')).mode & 0o777, 0o600);
  const existing = path.join(c.kase, 'existing');
  fs.mkdirSync(existing, { mode: 0o755 });
  const before = fs.statSync(existing).mode & 0o777;
  assert.equal(await c.runChart('--charts', 'fan', '--out', existing), 0);
  assert.equal(fs.statSync(existing).mode & 0o777, before);
  fs.chmodSync(path.join(existing, 'fan.svg'), 0o644);
  assert.equal(await c.runChart('--charts', 'fan', '--out', existing, '--overwrite'), 0);
  assert.equal(fs.statSync(path.join(existing, 'fan.svg')).mode & 0o777, 0o600);
});

test('test_descendants_keep_birth_order_for_known_years', (t) => {
  const c = setup(t);
  const [family] = loadFamily(c.kase);
  assert.deepEqual(descendantTree(family, 'P-4', 5).map(([, pid]) => pid), ['P-4', 'P-2', 'P-6', 'P-1']);
});

test('test_all_charts_parse_and_escape_names_and_person_links', async (t) => {
  const c = setup(t);
  const file = path.join(c.kase, 'person-register.csv');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Тестов Пётр Сидорович', 'Имя <script> & пример'), 'utf8');
  assert.equal(await c.runChart('--href-template', '#{person_id}', '--focus', 'P-2', '--descendancy-root', 'P-7'), 0);
  for (const name of CHARTS) {
    const text = c.chart(name);
    const root = parseXml(text);
    assert.ok(!iterElements(root).some((element) => element.tag === 'script'), name);
    assert.ok(text.includes('&lt;script&gt;'), name);
    assert.ok(text.includes('parent-of'), name);
  }
  assert.ok(c.chart('pedigree-landscape').includes('href="#P-2"'));
});

test('test_active_links_and_non_person_substitutions_are_rejected', (t) => {
  const { kase } = setup(t);
  for (const href of ['javascript:alert(1)', 'data:text/html,test', '#{person_id.__class__}', '#{other}', 'https://example.org/\n{person_id}']) {
    assert.throws(() => parseArgs(['--case-dir', kase, '--root', 'P-1', '--href-template', href]), CliExit, href);
  }
});

test('test_existing_output_is_preserved_without_explicit_overwrite', async (t) => {
  const c = setup(t);
  assert.equal(await c.runChart('--charts', 'fan'), 0);
  const file = path.join(c.kase, 'charts', 'fan.svg');
  const before = fs.readFileSync(file);
  assert.equal(await c.runChart('--charts', 'fan'), 1);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(await c.runChart('--charts', 'fan', '--overwrite'), 0);
});

test('test_symlink_and_skill_checkout_outputs_are_rejected', async (t) => {
  const c = setup(t);
  const out = path.join(c.kase, 'out');
  fs.mkdirSync(out);
  const target = path.join(c.kase, 'preserve.svg');
  fs.writeFileSync(target, 'preserve');
  let linked = true;
  try {
    fs.symlinkSync(target, path.join(out, 'fan.svg'));
  } catch (error) {
    if (error.code !== 'EPERM') throw error; // Символические ссылки в Windows требуют режима разработчика.
    linked = false;
  }
  if (linked) {
    assert.equal(await c.runChart('--charts', 'fan', '--out', out, '--overwrite'), 1);
    assert.equal(fs.readFileSync(target, 'utf8'), 'preserve');
  }
  assert.equal(await c.runChart('--charts', 'fan', '--out', path.join(ROOT, 'private-chart')), 1);
  assert.ok(!fs.existsSync(path.join(ROOT, 'private-chart')));
});

test('test_missing_people_warn_and_duplicate_ids_do_not_merge_identity', (t) => {
  const c = setup(t);
  c.addRelation(['R-8', 'P-MISSING', 'parent-of', 'P-1', 'single-source']);
  const [family] = loadFamily(c.kase);
  assert.ok(family.warnings.some((warning) => warning.includes('отсутствующий участник')));
  fs.appendFileSync(path.join(c.kase, 'person-register.csv'), csvRows([PEOPLE[0]]), 'utf8');
  assert.throws(() => loadFamily(c.kase), ChartExit);
});

test('test_bad_arguments_and_removed_inference_flags', (t) => {
  const { kase } = setup(t);
  for (const extra of [['--generations', '1'], ['--charts', 'tree'], ['--male', 'P-2']]) {
    assert.throws(() => parseArgs(['--case-dir', kase, '--root', 'P-1', ...extra]), CliExit, extra.join(' '));
  }
});
