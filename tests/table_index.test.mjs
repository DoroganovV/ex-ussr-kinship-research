// Тесты table_index.mjs: CSV и встроенный читатель XLSX.
// Запуск: npm test
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';

import { LIMITS, analyze, readPayload, writeNewResult } from '../scripts/table_index.mjs';
import { SourceError } from '../scripts/research_common.mjs';
import { SCRIPTS, runScript, tempDir } from './helpers.mjs';

const sha = (content) => createHash('sha256').update(content).digest('hex');
const csvCell = (value) => (/[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
const writeCsv = (file, rows) => fs.writeFileSync(file, '﻿' + rows.map((row) => row.map(csvCell).join(',') + '\r\n').join(''), 'utf8');

function withLimit(name, value, action) {
  const previous = LIMITS[name];
  LIMITS[name] = value;
  try {
    return action();
  } finally {
    LIMITS[name] = previous;
  }
}

// Минимальный ZIP без сжатия: достаточно для синтетических книг XLSX.
function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(header, nameBytes, data);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const letter = (index) => String.fromCharCode(65 + index);

// sheets: { имя: [[значение, ...], ...] }; строки с «=» становятся формулами, строки — общими строками.
function xlsx(sheets, { edit = (rows) => rows, dimension = null } = {}) {
  const shared = [];
  const sharedIndex = (value) => {
    if (!shared.includes(value)) shared.push(value);
    return shared.indexOf(value);
  };
  const files = {};
  const entries = Object.entries(sheets);
  entries.forEach(([, rows], sheetIndex) => {
    let cellsByRow = rows.map((row, rowIndex) => row.map((value, column) => {
      const ref = `${letter(column)}${rowIndex + 1}`;
      if (typeof value === 'string' && value.startsWith('=')) return { r: ref, xml: `<f>${value.slice(1)}</f><v>2</v>` };
      if (typeof value === 'number') return { r: ref, xml: `<v>${value}</v>` };
      if (value?.num) return { r: ref, xml: `<v>${value.num}</v>` };
      return { r: ref, t: 's', xml: `<v>${sharedIndex(value)}</v>` };
    }));
    cellsByRow = edit(cellsByRow);
    const body = cellsByRow.map((cells, rowIndex) => `<row r="${cells.rowNumber ?? rowIndex + 1}">${cells.map((cell) => `<c r="${cell.r}"${cell.t ? ` t="${cell.t}"` : ''}>${cell.xml}</c>`).join('')}</row>`).join('');
    const size = dimension ?? `A1:${letter(Math.max(0, ...rows.map((row) => row.length)) - 1)}${rows.length}`;
    files[`xl/worksheets/sheet${sheetIndex + 1}.xml`] = `<?xml version="1.0" encoding="UTF-8"?><worksheet ${NS}><dimension ref="${size}"/><sheetData>${body}</sheetData></worksheet>`;
  });
  files['xl/workbook.xml'] = `<?xml version="1.0" encoding="UTF-8"?><workbook ${NS}><sheets>${entries.map(([name], index) => `<sheet name="${name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')}</sheets></workbook>`;
  files['xl/_rels/workbook.xml.rels'] = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('')}</Relationships>`;
  files['xl/sharedStrings.xml'] = `<?xml version="1.0" encoding="UTF-8"?><sst ${NS}>${shared.map((value) => `<si><t>${value}</t></si>`).join('')}</sst>`;
  files['[Content_Types].xml'] = '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>';
  return zip(files);
}

function setup(t) {
  const directory = tempDir(t);
  return { directory, file: path.join(directory, 'index.csv'), book: path.join(directory, 'index.xlsx') };
}

test('test_search_variants_groups_and_missing_keys', (t) => {
  const { file } = setup(t);
  writeCsv(file, [['имя', 'отец', 'мать', 'запись'], ['Петров', 'Иван', 'Анна', '10'], ['ПЕТРОВА', 'ИВАН', 'Анна', '11'],
    ['Другая', 'Иван', 'Анна', '12'], ['Петров', 'Иван', '', '13'], ['Петровский', 'Фёдор', 'Мария', '14']]);
  const r = analyze(file, null, ['имя'], ['петров', 'петрова'], ['отец', 'мать']);
  assert.equal(r.rows_examined, 5);
  assert.deepEqual(r.groups[0].rows.map((row) => row.row), [2, 3, 4]);
  assert.deepEqual(r.groups[0].rows[2].matched_variants, []);
  assert.equal(r.ungrouped_matches[0].row, 5);
  assert.ok(!JSON.stringify(r).includes('Петровский'));
  assert.equal(r.source.sha256, sha(fs.readFileSync(file)));
});

test('test_contains_and_multiline_csv_row_locator', (t) => {
  const { file } = setup(t);
  writeCsv(file, [['имя', 'пометка'], ['Другая', 'первая\nвторая'], ['Петровский', '']]);
  const r = analyze(file, null, ['имя'], ['петров'], [], true);
  assert.equal(r.ungrouped_matches[0].row, 4);
});

test('test_bad_input_fails_without_partial_output', (t) => {
  const { file } = setup(t);
  writeCsv(file, [['имя', 'имя'], ['А', 'Б']]);
  const proc = runScript('table_index.mjs', [file, '--name-column', 'имя', '--variant', 'А']);
  assert.equal(proc.status, 2);
  assert.equal(proc.stdout, '');
  assert.ok(proc.stderr.includes('уникальными'));
});

test('test_missing_field_and_empty_variant_rejected', (t) => {
  const { file } = setup(t);
  writeCsv(file, [['имя'], ['Анна']]);
  assert.throws(() => analyze(file, null, ['нет'], ['Анна'], []), /нет столбцов/);
  assert.throws(() => analyze(file, null, ['имя'], ['  '], []), /непустые варианты/);
});

test('test_output_never_overwrites_existing_file_or_source', (t) => {
  const { file } = setup(t);
  writeCsv(file, [['имя'], ['Анна']]);
  const original = fs.readFileSync(file);
  const command = [file, '--name-column', 'имя', '--variant', 'Анна', '--out'];
  assert.equal(runScript('table_index.mjs', [...command, file]).status, 2);
  assert.deepEqual(fs.readFileSync(file), original);
  const output = file.replace(/\.csv$/, '.json');
  assert.equal(runScript('table_index.mjs', [...command, output]).status, 0);
  const saved = fs.readFileSync(output);
  assert.equal(runScript('table_index.mjs', [...command, output]).status, 2);
  assert.deepEqual(fs.readFileSync(output), saved);
});

test('test_private_output_and_existing_symlinks', (t) => {
  const { directory, file } = setup(t);
  const output = file.replace(/\.csv$/, '.json');
  writeNewResult(output, Buffer.from('{"ok":true}\n'));
  // В Windows права POSIX не применяются.
  if (process.platform !== 'win32') assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  const leftovers = () => fs.readdirSync(directory).filter((name) => name.startsWith('.table-'));
  assert.deepEqual(leftovers(), []);
  const dangling = path.join(directory, 'dangling.json');
  const target = path.join(directory, 'absent.json');
  try {
    fs.symlinkSync(target, dangling);
  } catch (error) {
    if (error.code === 'EPERM') return; // Символические ссылки в Windows требуют режима разработчика.
    throw error;
  }
  assert.throws(() => writeNewResult(dangling, Buffer.from('{}')), (error) => error.code === 'EEXIST');
  assert.ok(!fs.existsSync(target));
  assert.ok(fs.lstatSync(dangling).isSymbolicLink());
  assert.deepEqual(leftovers(), []);
});

test('test_output_inside_skill_rejected_before_creation', () => {
  const destination = path.join(SCRIPTS, 'table-result.json');
  assert.throws(() => writeNewResult(destination, Buffer.from('{}')), SourceError);
  assert.ok(!fs.existsSync(destination));
});

test('test_input_budget_and_table_width_fail_without_output', (t) => {
  const { file } = setup(t);
  writeCsv(file, [['имя', 'поле'], ['Анна', '=1+1']]);
  withLimit('MAX_INPUT_BYTES', 2, () => assert.throws(() => analyze(file, null, ['имя'], ['Анна'], []), /файл превышает/));
  withLimit('MAX_COLUMNS', 1, () => assert.throws(() => analyze(file, null, ['имя'], ['Анна'], []), /столбцов/));
  const result = analyze(file, null, ['имя'], ['Анна'], []);
  assert.equal(result.ungrouped_matches[0].values['поле'], '=1+1');
});

test('test_source_symlink_and_non_regular_file', (t) => {
  const { directory, file } = setup(t);
  writeCsv(file, [['имя'], ['Анна']]);
  const link = path.join(directory, 'linked.csv');
  let linked = true;
  try {
    fs.symlinkSync(file, link);
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    linked = false;
  }
  if (linked) assert.equal(analyze(link, null, ['имя'], ['Анна'], []).source.sha256, sha(fs.readFileSync(file)));
  assert.throws(() => readPayload(directory));
});

test('test_sparse_csv_rows_budget_the_padded_width', (t) => {
  const { file } = setup(t);
  writeCsv(file, [['имя', 'поле', 'другое'], ['Анна'], ['Мария']]);
  withLimit('MAX_CELLS', 6, () => assert.throws(() => analyze(file, null, ['имя'], ['Анна'], []), /ячеек/));
});

test('test_logical_text_budget_counts_repeated_headers_and_values', (t) => {
  const { file } = setup(t);
  for (const [rows, limit] of [
    [[['long_header_name_here'], ['Ann'], ['Other']], 60],
    [[['name'], ['RepeatedLongText'], ['RepeatedLongText'], ['RepeatedLongText']], 40],
  ]) {
    writeCsv(file, rows);
    withLimit('MAX_LOGICAL_TEXT', limit, () => assert.throws(() => analyze(file, null, [rows[0][0]], [rows[1][0]], []), /логического текста/));
  }
});

test('test_xlsx_logical_text_budget_counts_each_decoded_occurrence', (t) => {
  const { book } = setup(t);
  fs.writeFileSync(book, xlsx({ Sheet: [['name'], ['RepeatedLongText'], ['RepeatedLongText'], ['RepeatedLongText']] }));
  withLimit('MAX_LOGICAL_TEXT', 40, () => assert.throws(() => analyze(book, null, ['name'], ['RepeatedLongText'], []), /логического текста/));
});

test('test_xlsx_sheet_selection_rows_and_formula', (t) => {
  const { book } = setup(t);
  const births = [['имя', 'родитель'], ['Анна', 'Иван'], ['Мария', 'Иван']];
  fs.writeFileSync(book, xlsx({ Другой: [], Рождения: births }));
  assert.throws(() => analyze(book, null, ['имя'], ['Анна'], ['родитель']), /укажите --sheet/);
  const r = analyze(book, 'Рождения', ['имя'], ['анна'], ['родитель']);
  assert.deepEqual(r.groups[0].rows.map((row) => row.row), [2, 3]);
  assert.equal(r.source.sheet, 'Рождения');
  fs.writeFileSync(book, xlsx({ Другой: [], Рождения: [births[0], births[1], ['=1+1', 'Иван']] }));
  assert.throws(() => analyze(book, 'Рождения', ['имя'], ['анна'], ['родитель']), /формула в строке 3/);
});

test('test_xlsx_formula_header', (t) => {
  const { book } = setup(t);
  fs.writeFileSync(book, xlsx({ Sheet: [['=1+1'], ['Анна']] }));
  assert.throws(() => analyze(book, null, ['=1+1'], ['Анна'], []), /формула в строке 1/);
});

test('test_xlsx_dimensions_are_not_coverage_and_resource_limits_fail', (t) => {
  const { book } = setup(t);
  for (const dimension of ['A1:A1', 'A1:XFD1048576']) {
    fs.writeFileSync(book, xlsx({ Sheet: [['имя'], ['Анна'], ['Мария']] }, { dimension }));
    const result = analyze(book, null, ['имя'], ['Мария'], []);
    assert.equal(result.rows_examined, 2);
    assert.equal(result.ungrouped_matches[0].row, 3);
  }
  withLimit('MAX_ROWS', 2, () => assert.throws(() => analyze(book, null, ['имя'], ['Анна'], []), /лимит строк/));
  withLimit('MAX_EXPANDED_BYTES', 1, () => assert.throws(() => analyze(book, null, ['имя'], ['Анна'], []), /лимит распаковки/));
});

test('test_malformed_xlsx_fails_before_output', (t) => {
  const { book } = setup(t);
  const broken = xlsx({ Sheet: [['имя']] }).toString('latin1').replace(/<workbook [^]*?<\/workbook>/, (match) => '<broken'.padEnd(match.length, ' '));
  fs.writeFileSync(book, Buffer.from(broken, 'latin1'));
  const output = book.replace(/\.xlsx$/, '.json');
  const proc = runScript('table_index.mjs', [book, '--name-column', 'имя', '--variant', 'Анна', '--out', output]);
  assert.equal(proc.status, 2, proc.stderr);
  assert.ok(!proc.stderr.includes('    at '), proc.stderr);
  assert.ok(!fs.existsSync(output));
});

test('test_sparse_xlsx_rows_budget_the_padded_width', (t) => {
  const { book } = setup(t);
  fs.writeFileSync(book, xlsx({ Sheet: [['имя', 'поле', 'другое'], ['Анна'], ['Мария']] }));
  withLimit('MAX_CELLS', 6, () => assert.throws(() => analyze(book, null, ['имя'], ['Анна'], []), /ячеек/));
});

test('test_unordered_or_duplicate_xlsx_references_cannot_silently_drop_values', (t) => {
  const { book } = setup(t);
  const edits = {
    cells: (rows) => [rows[0], Object.assign([...rows[1]].reverse(), { rowNumber: 2 })],
    rows: (rows) => [Object.assign(rows[1], { rowNumber: 2 }), Object.assign(rows[0], { rowNumber: 1 })],
    duplicate: (rows) => { rows[1][1].r = 'A2'; return rows; },
    mismatched_row: (rows) => { rows[1][1].r = 'B3'; return rows; },
  };
  for (const [problem, edit] of Object.entries(edits)) {
    fs.writeFileSync(book, xlsx({ Sheet: [['key', 'name'], ['group', 'Fictional']] }, { edit }));
    assert.throws(() => analyze(book, null, ['name'], ['Fictional'], []), /порядок|адрес/, problem);
  }
});

test('xlsx_numbers_booleans_and_dates_follow_openpyxl_strings', (t) => {
  const { book } = setup(t);
  const data = xlsx({ Sheet: [['имя', 'n'], ['Анна', 5], ['Анна', 1.5], ['Анна', { num: '3.0' }], ['Анна', { num: '1E-7' }]] });
  fs.writeFileSync(book, data);
  const values = analyze(book, null, ['имя'], ['Анна'], []).ungrouped_matches.map((row) => row.values.n);
  // «3.0» в XML — дробное число, как у openpyxl: str(3.0) == '3.0'; целое 5 остаётся «5».
  assert.deepEqual(values, ['5', '1.5', '3.0', '1e-07']);
});

// --- Индексы JSON и хвостовые пустые ячейки (upstream 1.80) ---

const jsonFile = (directory) => path.join(directory, 'index.json');

test('test_json_parent_role_locator_and_missing_fields', (t) => {
  const { directory } = setup(t);
  const file = jsonFile(directory);
  const data = { meta: { scope: 'partial' }, records: [
    { name: 'Mara', father: 'Petro  Yarem', mother: 'Olena', ark: 'example/1' },
    { name: 'Petro Yarem', father: '', mother: null, ark: 'example/2' },
    { name: 'Another', mother: 'Olena', ark: 'example/3' },
    {},
  ] };
  fs.writeFileSync(file, JSON.stringify(data), 'utf8');
  const result = analyze(file, null, ['name', 'father', 'mother'], ['petro yarem'], [], false, 'records');
  const hits = result.ungrouped_matches;
  assert.equal(result.rows_examined, 4);
  assert.equal(result.source.records_key, 'records');
  assert.equal(result.source.sha256, sha(fs.readFileSync(file)));
  assert.deepEqual(hits.map((hit) => [hit.record_index, hit.matched_columns]), [[0, ['father']], [1, ['name']]]);
  assert.equal(hits[0].values.ark, 'example/1');
  assert.deepEqual(result.empty_search_fields, { name: 1, father: 3, mother: 2 });
  assert.ok(result.notice.includes('не установленные личности или родство'));
});

test('test_json_search_later_columns_and_grouping', (t) => {
  const { directory } = setup(t);
  const file = jsonFile(directory);
  fs.writeFileSync(file, JSON.stringify([{ name: 'Pavel', father: 'Ivan', house: 'A' },
    { name: 'Kateryna', mother: 'Marya', father: 'Ivan', house: 'A' },
    { name: 'Other', father: 'Ivan', house: 'B' }]), 'utf8');
  const result = analyze(file, null, ['mother'], ['marya'], ['house']);
  assert.deepEqual(result.groups[0].rows.map((row) => row.record_index), [0, 1]);
  assert.deepEqual(result.groups[0].rows[1].matched_columns, ['mother']);
  assert.deepEqual(result.empty_search_fields, { mother: 2 });
});

test('test_json_scalars_follow_python_str', (t) => {
  const { directory } = setup(t);
  const file = jsonFile(directory);
  fs.writeFileSync(file, '[{"name": "Petro", "n": 1, "f": 1.0, "big": 1e16, "small": 0.00001, "ok": true, "no": false, "none": null}]', 'utf8');
  const [hit] = analyze(file, null, ['name'], ['petro'], []).ungrouped_matches;
  assert.deepEqual(hit.values, { name: 'Petro', n: '1', f: '1.0', big: '1e+16', small: '1e-05', ok: 'True', no: 'False', none: '' });
});

test('test_json_invalid_data_has_no_partial_output', (t) => {
  const { directory } = setup(t);
  const file = jsonFile(directory);
  for (const raw of ['{"records": [{"name": "Petro"}, {"name": {"full": "Petro"}}]}',
    '{"records": [{"name": "Petro", "name": "Other"}]}',
    '{"other": []}',
    '{"records": [{"name": "\\ud800"}]}',
    '{"records": [{"name": NaN}]}']) {
    fs.writeFileSync(file, raw, 'utf8');
    const proc = runScript('table_index.mjs', [file, '--records-key', 'records', '--name-column', 'name', '--variant', 'Petro']);
    assert.equal(proc.status, 2, raw);
    assert.equal(proc.stdout, '');
    assert.ok(proc.stderr, raw);
  }
});

test('test_json_size_bounds_and_no_overwrite', (t) => {
  const { directory } = setup(t);
  const file = jsonFile(directory);
  fs.writeFileSync(file, '[{"name":"Petro"},{"name":"Other"}]', 'utf8');
  const original = fs.readFileSync(file);
  withLimit('MAX_ROWS', 1, () => assert.throws(() => analyze(file, null, ['name'], ['Petro'], []), /лимит записей/));
  withLimit('MAX_INPUT_BYTES', 2, () => assert.throws(() => analyze(file, null, ['name'], ['Petro'], []), /превышает лимит/));
  const proc = runScript('table_index.mjs', [file, '--name-column', 'name', '--variant', 'Petro', '--out', file]);
  assert.equal(proc.status, 2);
  assert.deepEqual(fs.readFileSync(file), original);
});

test('test_json_cli_creates_result_with_source_location', (t) => {
  const { directory } = setup(t);
  const file = jsonFile(directory);
  fs.writeFileSync(file, '{"registry":[{"name":"Child","father":"Petro","link":"https://example.org/entry/1"}]}', 'utf8');
  const out = path.join(directory, 'result.json');
  const proc = runScript('table_index.mjs', [file, '--records-key', 'registry', '--name-column', 'name', '--name-column', 'father',
    '--variant', 'Petro', '--out', out]);
  assert.equal(proc.status, 0, proc.stderr);
  const [hit] = JSON.parse(fs.readFileSync(out, 'utf8')).ungrouped_matches;
  assert.deepEqual([hit.record_index, hit.matched_columns], [0, ['father']]);
  assert.equal(hit.values.link, 'https://example.org/entry/1');
});

test('test_trailing_empty_csv_cells_are_not_columns', (t) => {
  const { file } = setup(t);
  fs.writeFileSync(file, 'имя,запись,\nПетров,10,\nИванов,11, \n', 'utf8');
  assert.deepEqual(analyze(file, null, ['имя'], ['петров'], []).ungrouped_matches[0].values, { имя: 'Петров', запись: '10' });
  fs.writeFileSync(file, 'имя,запись\nПетров,10,,\n', 'utf8');
  assert.equal(analyze(file, null, ['имя'], ['петров'], []).ungrouped_matches[0].row, 2);
  fs.writeFileSync(file, 'имя,запись,\nПетров,10,лишнее\n', 'utf8');
  assert.throws(() => analyze(file, null, ['имя'], ['петров'], []), /строка 2: полей больше/);
  fs.writeFileSync(file, 'имя,,запись\nПетров,,10\n', 'utf8');
  assert.throws(() => analyze(file, null, ['имя'], ['петров'], []), /непустыми/);
});

test('test_trailing_formatted_empty_xlsx_cells_are_not_columns', (t) => {
  const { book } = setup(t);
  // Оформленная пустая ячейка C1/C2 и пробелы в D2 — не столбцы.
  const formatted = (extra) => (rows) => {
    rows[0].push({ r: 'C1', xml: '' });
    rows[1].push({ r: 'C2', xml: '' }, { r: 'D2', t: 'inlineStr', xml: '<is><t>  </t></is>' }, ...extra);
    return rows;
  };
  fs.writeFileSync(book, xlsx({ Лист: [['имя', 'запись'], ['Петров', '10']] }, { edit: formatted([]) }));
  assert.deepEqual(analyze(book, null, ['имя'], ['петров'], []).ungrouped_matches[0].values, { имя: 'Петров', запись: '10' });
  fs.writeFileSync(book, xlsx({ Лист: [['имя', 'запись'], ['Петров', '10']] },
    { edit: formatted([{ r: 'E2', t: 'inlineStr', xml: '<is><t>лишнее</t></is>' }]) }));
  assert.throws(() => analyze(book, null, ['имя'], ['петров'], []), /строка 2: полей больше/);
});
