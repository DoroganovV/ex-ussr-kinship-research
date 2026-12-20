#!/usr/bin/env node
// Собирает частный снимок SQLite из CSV-реестров одного или нескольких дел.
// Нужен встроенный модуль node:sqlite (Node.js 22.13 и новее; обновление снимка — 22.16+).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { splitIds } from './audit_evidence.mjs';
import { ArgumentParser, runMain } from './cli.mjs';
import { tr } from './i18n.mjs';
import { casefold, csvRecords, decodeUtf8, pyStrip } from './py_compat.mjs';
import {
  PyValueError, SourceError, checkPrivateOutput, expandUser, isLinkStat, outsideSkill, stateLock,
} from './research_common.mjs';

process.removeAllListeners('warning'); // ExperimentalWarning node:sqlite не нужен пользователю.
const sqlite = await import('node:sqlite');

export const ASSETS = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'assets');
export const APPLICATION_ID = 0x4B524442; // "KRDB": отмечает снимки, которые можно пересобрать.
// Точки подмены для тестов (аналог patch.object(export, ...) в Python).
export const hooks = { publishTimeout: 5.0, link: (source, target) => fs.linkSync(source, target), beforePublish: () => {} };
export const REGISTERS = {
  persons: ['person-register.csv', 'person_id'],
  artifacts: ['artifact-register.csv', 'artifact_id'],
  claims: ['claims-register.csv', 'claim_id'],
  relationships: ['relationship-register.csv', 'relationship_id'],
  searches: ['search-log.csv', 'search_id'],
};
const HISTORY = ['claim_id', 'seq', 'date', 'moved', 'text'];
// Каждый мост записывает только то, что объявляет исходная строка.
const BRIDGES = {
  claim_artifacts: ['claims', 'artifacts', { artifact_ids: 'support', contradicting_artifact_ids: 'contra' }],
  claim_persons: ['claims', 'persons', { subject_person_ids: 'subject' }],
  artifact_persons: ['artifacts', 'persons', { person_ids: 'mention' }],
  artifact_claims: ['artifacts', 'claims', { related_claim_ids: 'related' }],
  person_artifacts: ['persons', 'artifacts', { source_artifact_ids: 'source' }],
  search_persons: ['searches', 'persons', { target_person_ids: 'target' }],
  search_artifacts: ['searches', 'artifacts', { artifact_ids: 'result' }],
  relationship_persons: ['relationships', 'persons', { person_a_id: 'a', person_b_id: 'b' }],
  relationship_claims: ['relationships', 'claims', { claim_ids: 'claim' }],
  relationship_artifacts: ['relationships', 'artifacts', { supporting_artifact_ids: 'support', contradicting_artifact_ids: 'contra' }],
};

// Колонка CSV как один идентификатор SQL, включая кавычки внутри.
const quote = (name) => '"' + name.replaceAll('"', '""') + '"';

function readCsvText(file) {
  return decodeUtf8(fs.readFileSync(file), { sig: true });
}

function createRegisters(db) {
  const columns = {};
  for (const [table, [filename, key]] of Object.entries(REGISTERS)) {
    const fields = csvRecords(readCsvText(path.join(ASSETS, filename)))[0].fields;
    const definitions = fields.map((field) => quote(field) + ' TEXT').join(', ');
    db.exec(`CREATE TABLE ${table} (case_id TEXT NOT NULL, ${definitions}, PRIMARY KEY (case_id, ${key}))`);
    columns[table] = new Set(fields);
  }
  db.exec(`CREATE TABLE claim_history (case_id TEXT NOT NULL, claim_id TEXT NOT NULL,
           seq INTEGER NOT NULL, date TEXT, moved TEXT, text TEXT, PRIMARY KEY (case_id, claim_id, seq))`);
  columns.claim_history = new Set(HISTORY);
  return columns;
}

function prepareColumns(db, table, known, header, required) {
  if (!header.length || ![...required].every((name) => header.includes(name))) {
    const missing = [...required].filter((name) => !header.includes(name)).sort();
    throw new PyValueError(tr('Missing required CSV columns: {fields}', { fields: missing.join(', ') }));
  }
  const normalized = new Set(header.map(casefold));
  if (normalized.has('') || normalized.has('case_id') || normalized.size !== header.length) {
    throw new PyValueError(tr('Empty, reserved or duplicate CSV column name.'));
  }
  for (const name of header) {
    if (!known.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${quote(name)} TEXT`);
      known.add(name);
    }
  }
}

// int() Python: пробелы по краям, знак и подчёркивания между цифрами.
function pyInt(text) {
  const clean = pyStrip(text);
  if (!/^[+-]?\d+(?:_\d+)*$/.test(clean)) throw new PyValueError(`invalid literal for int() with base 10: '${text}'`);
  const number = Number(clean.replaceAll('_', ''));
  if (!Number.isSafeInteger(number)) throw new PyValueError('Python int too large to convert to SQLite INTEGER');
  return number;
}

function insertRows(db, records, kase, table, key, header, where) {
  const names = header.map(quote).join(', ');
  const slots = new Array(header.length + 1).fill('?').join(', ');
  const insert = db.prepare(`INSERT INTO ${table} (case_id, ${names}) VALUES (${slots})`);
  const keyIndex = header.indexOf(key);
  const seqIndex = table === 'claim_history' ? header.indexOf('seq') : -1;
  for (const { fields: original, line } of records) {
    where.line = line;
    if (!original.length) continue;
    const row = [...original];
    if (row.length !== header.length || row.some((cell) => cell.includes('\0'))) throw new PyValueError(tr('Invalid CSV field count or NUL byte.'));
    row[keyIndex] = pyStrip(row[keyIndex]);
    if (!row[keyIndex]) throw new PyValueError(tr('Empty register ID.'));
    if (seqIndex >= 0) row[seqIndex] = pyInt(row[seqIndex]);
    insert.run(kase, ...row);
  }
}

function openRegister(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (isLinkStat(info) || !info.isFile()) throw new PyValueError(tr('Expected a regular register file: {path}', { path: file }));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const actual = fs.fstatSync(fd);
    if (actual.ino !== info.ino || actual.dev !== info.dev) throw new PyValueError(tr('Register changed while opening: {path}', { path: file }));
    return decodeUtf8(fs.readFileSync(fd), { sig: true });
  } finally {
    fs.closeSync(fd);
  }
}

function importFile(db, file, table, key, known) {
  const text = openRegister(file);
  if (text === null) return false;
  const where = { line: 0 };
  try {
    let records;
    try {
      records = csvRecords(text, { strict: true });
    } catch (error) {
      where.line = text.split(/\r\n|\r|\n/).length;
      throw error;
    }
    const header = records.length ? records[0].fields : [];
    where.line = records.length ? records[0].line : 0;
    const required = new Set(table === 'claim_history' ? [key, 'seq', 'text'] : [key]);
    prepareColumns(db, table, known, header, required);
    insertRows(db, records.slice(1), path.basename(path.dirname(file)), table, key, header, where);
  } catch (error) {
    if (error instanceof PyValueError || error.csvError || error.code === 'ERR_SQLITE_ERROR') {
      throw new PyValueError(`${file}:${where.line}: ${error.message}`);
    }
    throw error;
  }
  return true;
}

function createBridges(db) {
  const checks = [];
  for (const [bridge, [source, target, roles]] of Object.entries(BRIDGES)) {
    const sourceKey = REGISTERS[source][1];
    const targetKey = REGISTERS[target][1];
    db.exec(`CREATE TABLE ${bridge} (case_id TEXT, src_id TEXT, ref_id TEXT, role TEXT,
             PRIMARY KEY (case_id, src_id, role, ref_id),
             FOREIGN KEY (case_id, src_id) REFERENCES ${source}(case_id, ${sourceKey})) WITHOUT ROWID`);
    db.exec(`CREATE INDEX ${bridge}_ref ON ${bridge}(case_id, ref_id)`);
    const insert = db.prepare(`INSERT INTO ${bridge} VALUES (?, ?, ?, ?)`);
    for (const [field, role] of Object.entries(roles)) {
      const rows = db.prepare(`SELECT case_id, ${sourceKey} AS src, ${field} AS value FROM ${source} WHERE ${field} IS NOT NULL`).all();
      for (const { case_id: kase, src, value } of rows) {
        const refs = bridge === 'relationship_persons' ? [pyStrip(value)] : splitIds(value);
        for (const ref of new Set(refs)) if (ref) insert.run(kase, src, ref, role);
      }
      checks.push(`SELECT b.case_id, '${source}' AS source_table, b.src_id, '${field}' AS source_column,
                   '${target}' AS target_table, b.ref_id FROM ${bridge} AS b
                   WHERE b.role = '${role}' AND NOT EXISTS
                   (SELECT 1 FROM ${target} AS t WHERE t.case_id = b.case_id AND t.${targetKey} = b.ref_id)`);
    }
  }
  checks.push(`SELECT h.case_id, 'claim_history', h.claim_id, 'claim_id', 'claims', h.claim_id
               FROM claim_history AS h WHERE NOT EXISTS
               (SELECT 1 FROM claims AS c WHERE c.case_id = h.case_id AND c.claim_id = h.claim_id)
               GROUP BY h.case_id, h.claim_id`);
  db.exec('CREATE VIEW v_dangling_refs AS ' + checks.join(' UNION ALL '));
}

// Без учёта регистра и с ё как е, чтобы шаблон в нижнем регистре находил и кириллицу.
export const fold = (text) => casefold(text).replaceAll('ё', 'е');

function createRegisterText(db) {
  // SQLite сворачивает регистр в LIKE и lower() только для ASCII, а это мимо большинства текста реестров.
  db.exec(`CREATE TABLE register_text (case_id TEXT NOT NULL, register TEXT NOT NULL, id TEXT NOT NULL,
           folded TEXT NOT NULL, PRIMARY KEY (case_id, register, id)) WITHOUT ROWID`);
  const insert = db.prepare('INSERT INTO register_text VALUES (?, ?, ?, ?)');
  for (const [table, [, key]] of Object.entries(REGISTERS)) {
    const names = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name).filter((name) => name !== 'case_id');
    const statement = db.prepare(`SELECT case_id, ${quote(key)}, ${names.map(quote).join(', ')} FROM ${table}`);
    statement.setReturnArrays?.(true);
    for (const row of statement.all()) {
      const [kase, rowId, ...cells] = Array.isArray(row) ? row : Object.values(row);
      insert.run(kase, table, rowId, fold(cells.filter(Boolean).join(' | ')));
    }
  }
}

export function populate(db, cases) {
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
  db.exec('BEGIN');
  const columns = createRegisters(db);
  for (const kase of cases) {
    const present = Object.entries(REGISTERS).map(([table, [name, key]]) => importFile(db, path.join(kase, name), table, key, columns[table]));
    if (!present.some(Boolean)) throw new PyValueError(tr('No case registers found in {path}.', { path: kase }));
    importFile(db, path.join(kase, 'claims-history.csv'), 'claim_history', 'claim_id', columns.claim_history);
  }
  createBridges(db);
  createRegisterText(db);
  db.exec(`CREATE VIEW v_claim_evidence AS
           SELECT b.case_id, b.src_id AS claim_id, b.role, b.ref_id AS artifact_id,
                  a.source_title, a.independence_group, a.provenance_level, a.originality
           FROM claim_artifacts AS b LEFT JOIN artifacts AS a
           ON a.case_id = b.case_id AND a.artifact_id = b.ref_id`);
  db.exec(`CREATE VIEW v_person_claims AS
           SELECT b.case_id, b.ref_id AS person_id, c.claim_id, c.claim_text, c.status, c.confidence
           FROM claim_persons AS b JOIN claims AS c ON c.case_id = b.case_id AND c.claim_id = b.src_id`);
  db.exec(`CREATE VIEW v_person_artifacts AS
           SELECT b.case_id, b.ref_id AS person_id, a.artifact_id, a.record_date, a.source_title
           FROM artifact_persons AS b JOIN artifacts AS a ON a.case_id = b.case_id AND a.artifact_id = b.src_id`);
  db.exec('COMMIT');
}

function checkSnapshot(db, output) {
  if (db.prepare('PRAGMA application_id').get().application_id !== APPLICATION_ID) {
    throw new PyValueError(tr('Existing file is not a register snapshot: {path}', { path: output }));
  }
}

export const sidecars = (output) => ['-wal', '-shm', '-journal'].map((suffix) => output + suffix);

function restrictExisting(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  if (isLinkStat(info) || !info.isFile() || info.nlink > 1) throw new PyValueError(tr('Expected a regular snapshot file: {path}', { path: file }));
  // В Windows действуют права частного каталога; chmod там меняет только флаг «только чтение».
  if (process.platform !== 'win32' && (info.mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
}

async function updateSnapshot(snapshot, output) {
  // Помощник ставит свой ID до первой публикации. Неизменяемое чтение проверяет основной
  // файл, не создавая служебных файлов и не восстанавливая журнал чужой базы.
  const probe = new sqlite.DatabaseSync(new URL(pathToFileURL(output).href + '?mode=ro&immutable=1'), { readOnly: true });
  try {
    checkSnapshot(probe, output);
  } finally {
    probe.close();
  }
  restrictExisting(output);
  for (const file of sidecars(output)) restrictExisting(file);
  if (typeof sqlite.backup !== 'function') {
    throw new PyValueError('node:sqlite backup() is not available; update Node.js to 22.16 or newer to rebuild a snapshot');
  }
  const deadline = performance.now() + hooks.publishTimeout * 1000;
  const source = new sqlite.DatabaseSync(snapshot);
  try {
    // SQLite публикует все страницы в одной транзакции, в том числе для читателей в режиме WAL.
    for (;;) {
      try {
        await sqlite.backup(source, output);
        return;
      } catch (error) {
        // При занятой базе backup() в node:sqlite сообщает errcode 0 («not an error»).
        if (!/busy|locked/i.test(error.message) && error.errcode !== 0) throw error;
        if (performance.now() >= deadline) throw new PyValueError(tr('Snapshot is busy; close the writer and retry: {path}', { path: output }));
        await new Promise((resolve) => { setTimeout(resolve, 100); });
      }
    }
  } finally {
    source.close();
  }
}

// Опубликовать первый снимок, не заменяя файл, который тем временем создал другой процесс.
function createExclusive(snapshot, output) {
  try {
    hooks.link(snapshot, output);
    return;
  } catch (error) {
    if (error.code === 'EEXIST') throw error;
    // Файловая система без жёстких ссылок: копия в исключительно созданный файл.
  }
  const fd = fs.openSync(output, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    fs.writeFileSync(fd, fs.readFileSync(snapshot));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* уже закрыт */ }
    fs.rmSync(output, { force: true });
    throw error;
  }
}

async function publish(snapshot, output, { rebuild }) {
  // Издатели, соблюдающие lock, идут по очереди; другие писатели обрабатываются ниже.
  await stateLock(output + '.lock', async () => {
    checkPrivateOutput(output, { overwrite: rebuild });
    if (!rebuild) for (const file of sidecars(output)) checkPrivateOutput(file); // Сохранить осиротевшие файлы и отказаться от имени.
    if (process.platform !== 'win32') fs.chmodSync(snapshot, 0o600);
    hooks.beforePublish(snapshot, output);
    if (rebuild) await updateSnapshot(snapshot, output);
    else createExclusive(snapshot, output);
  });
}

export async function build(rawCases, rawOutput) {
  const cases = rawCases.map((kase) => fs.realpathSync.native(path.resolve(expandUser(kase))));
  if (!cases.length || new Set(cases.map((kase) => path.basename(kase))).size !== cases.length) {
    throw new PyValueError(tr('Case directory names must be distinct.'));
  }
  const output = path.resolve(expandUser(rawOutput));
  outsideSkill(output);
  if (path.extname(output).toLowerCase() !== '.sqlite') throw new PyValueError(tr('The output must have a .sqlite extension.'));
  // Снимок, появившийся во время подготовки данных, принадлежит другому издателю.
  const rebuild = fs.existsSync(output);
  const folder = fs.mkdtempSync(path.join(path.dirname(output), 'tmp-'));
  try {
    const snapshot = path.join(folder, 'snapshot.sqlite');
    const db = new sqlite.DatabaseSync(snapshot);
    try {
      populate(db, cases);
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally {
      db.close();
    }
    await publish(snapshot, output, { rebuild });
  } finally {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function main(argv, { stdout = (text) => process.stdout.write(text), stderr = (text) => process.stderr.write(text) } = {}) {
  const parser = new ArgumentParser({ description: tr('Build a private SQLite snapshot of case registers.') });
  parser.addArgument({ flag: '--case-dir', action: 'append', required: true, help: tr('Case directory (repeatable).') });
  parser.addArgument({ flag: '--output', required: true, help: tr('Private output .sqlite file.') });
  const args = parser.parse(argv);
  try {
    await build(args.case_dir, args.output);
  } catch (error) {
    if (error instanceof PyValueError || error instanceof SourceError || error?.code) {
      stderr(tr('Error: {message}', { message: error.message }) + '\n');
      return 2;
    }
    throw error;
  }
  stdout(tr('Register snapshot saved to {path}.', { path: args.output }) + '\n');
  return 0;
}

runMain(import.meta.url, main);
