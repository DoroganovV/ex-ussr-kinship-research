#!/usr/bin/env node
// Добавляет строки в реестры дела со следующим свободным ID и проверкой ссылок до записи.
//
// Помощник не взвешивает доказательства и не повышает статусы. Он только выдаёт следующий
// свободный ID и проверяет, что ссылки и заявленные группы независимости опираются на уже
// существующие записи. После записи запустите audit_evidence.mjs.
//
// Примеры:
//   node scripts/register_add.mjs --case-dir ~/kinship-cases/case --register artifact --json new.json
//   node scripts/register_add.mjs --case-dir ~/kinship-cases/case --register claim --json - --dry-run < claim.json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  VALID_CLAIM_STATUSES, VALID_CONFIDENCE, artifactGroups, splitIds, unbackedDeclaredGroups,
} from './audit_evidence.mjs';
import { ArgumentParser, runMain } from './cli.mjs';
import { tr } from './i18n.mjs';
import { casefold, decodeUtf8, dumps, isDict, pyRepr, pyStrip, sortedStrings } from './py_compat.mjs';
import {
  SourceError, expandUser, nextId, outsideSkill, readRegister, registerLock, saveRegister,
} from './research_common.mjs';

export const REGISTERS = {
  artifact: ['artifact-register.csv', 'artifact_id', 'A-'],
  claim: ['claims-register.csv', 'claim_id', 'C-'],
  person: ['person-register.csv', 'person_id', 'P-'],
  relationship: ['relationship-register.csv', 'relationship_id', 'R-'],
  search: ['search-log.csv', 'search_id', 'S-'],
};

// Какие поля ссылаются на какой реестр.
const REFERENCES = {
  artifact: { person_ids: 'person', related_claim_ids: 'claim' },
  claim: { subject_person_ids: 'person', artifact_ids: 'artifact', contradicting_artifact_ids: 'artifact' },
  relationship: {
    person_a_id: 'person', person_b_id: 'person', claim_ids: 'claim',
    supporting_artifact_ids: 'artifact', contradicting_artifact_ids: 'artifact',
  },
  search: { target_person_ids: 'person', artifact_ids: 'artifact' },
  person: { source_artifact_ids: 'artifact' },
};

// Ссылки, которые могут указывать вперёд: утверждение обычно создаётся после артефакта.
// Они выводятся в результате: аудит отмечает их, пока утверждения нет.
const FORWARD_OK = new Set(['artifact.related_claim_ids']);

// Поля ровно с одним ID, как их читает audit_evidence.mjs.
const SINGLE_ID = new Set(['relationship.person_a_id', 'relationship.person_b_id']);

const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
const isDirectory = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false;
const value = (row, key) => (Object.hasOwn(row, key) ? row[key] : '');

function load(kase, kind) {
  const [name, idField] = REGISTERS[kind];
  const file = path.join(kase, name);
  const [fields, rows] = readRegister(file, idField);
  return [file, fields, rows];
}

function readInput(source, stdin) {
  // Байты декодируются как у файла: кодировка консоли и BOM не должны менять JSON.
  const bytes = source === '-' ? stdin() : fs.readFileSync(expandUser(source));
  let data = JSON.parse(decodeUtf8(bytes, { sig: true }));
  if (isDict(data)) data = [data];
  if (!Array.isArray(data) || !data.every(isDict)) throw new SourceError(tr('Pass a JSON object or a list of objects with register fields.'));
  return data;
}

// Артефакты, где группа перечисляет несколько групп; аудит сообщает о них один раз, на артефакте.
function malformedGroups(groupIndex) {
  const result = new Map();
  for (const [artifactId, row] of groupIndex) {
    const group = value(row, 'independence_group');
    if (group.includes(';') || group.includes(',')) result.set(artifactId, new Set(splitIds(group).map(casefold)));
  }
  return result;
}

// Возвращает [проблемы, ссылки вперёд]; правила — как в audit_evidence.mjs.
export function validate(kind, rows, fields, existing, caseIds, groupIndex, claims) {
  const [name, idField, prefix] = REGISTERS[kind];
  const problems = [];
  const forward = [];
  const knownIds = new Set(existing.map((row) => row[idField]));
  const malformed = malformedGroups(groupIndex);
  rows.forEach((row, index) => {
    const label = value(row, idField) || tr('row {number}', { number: index + 1 });
    const unknown = sortedStrings(Object.keys(row).filter((key) => !fields.includes(key)));
    if (unknown.length) problems.push(tr('{label}: unknown fields {fields} (header of {name})', { label, fields: unknown.join(', '), name }));
    if (value(row, idField)) {
      if (!row[idField].startsWith(prefix)) problems.push(tr('{label}: ID must start with {prefix}', { label, prefix }));
      if (knownIds.has(row[idField])) problems.push(tr('{label}: ID already exists in {name}', { label, name }));
      knownIds.add(row[idField]);
    }
    for (const [field, target] of Object.entries(REFERENCES[kind] ?? {})) {
      const text = value(row, field);
      if (SINGLE_ID.has(`${kind}.${field}`)) {
        if (text && !caseIds[target].has(text)) problems.push(tr('{label}: {field} refers to missing {ref}', { label, field, ref: text }));
        continue;
      }
      for (const ref of splitIds(text)) {
        if (caseIds[target].has(ref)) continue;
        if (!FORWARD_OK.has(`${kind}.${field}`)) problems.push(tr('{label}: {field} refers to missing {ref}', { label, field, ref }));
        else if (!(ref.startsWith(REGISTERS[target][2]) && /^\p{Nd}+$/u.test(ref.slice(REGISTERS[target][2].length)))) {
          problems.push(tr('{label}: {field} has a malformed ID {ref}', { label, field, ref }));
        } else forward.push(`${label}: ${field} ${ref}`);
      }
    }
    if (kind === 'artifact') {
      const group = pyStrip(value(row, 'independence_group'));
      if (group.includes(';') || group.includes(',')) problems.push(tr('{label}: independence_group must hold one group', { label }));
    }
    if (kind === 'claim' || kind === 'relationship') {
      const repr = (key) => (Object.hasOwn(row, key) ? pyRepr(row[key]) : 'None');
      if (!VALID_CLAIM_STATUSES.has(value(row, 'status'))) problems.push(tr('{label}: invalid status {value}', { label, value: repr('status') }));
      if (!VALID_CONFIDENCE.has(value(row, 'confidence'))) problems.push(tr('{label}: invalid confidence {value}', { label, value: repr('confidence') }));
      const artifactsField = kind === 'claim' ? 'artifact_ids' : 'supporting_artifact_ids';
      const groupsField = kind === 'claim' ? 'supporting_independence_groups' : 'independence_groups';
      const backing = splitIds(value(row, artifactsField));
      if (kind === 'relationship') {
        // Как в аудите, группы связи могут опираться на артефакты её утверждений.
        for (const claimId of splitIds(value(row, 'claim_ids'))) backing.push(...splitIds(claims.get(claimId)?.artifact_ids ?? ''));
      }
      const valid = artifactGroups(backing, groupIndex);
      for (const group of unbackedDeclaredGroups(value(row, groupsField), valid, backing, malformed)) {
        problems.push(tr('{label}: group {group} belongs to none of {field}', { label, group, field: artifactsField }));
      }
    }
  });
  return [problems, forward];
}

// Нестроковые значения сообщаются до любой строковой операции над ними.
function stringProblems(kind, rows) {
  const [, idField] = REGISTERS[kind];
  const problems = [];
  rows.forEach((row, index) => {
    const label = typeof row[idField] === 'string' && row[idField] ? row[idField] : tr('row {number}', { number: index + 1 });
    for (const [field, item] of Object.entries(row)) {
      if (typeof item !== 'string') problems.push(tr('{label}: value of {field} must be a string', { label, field }));
      else if (item.includes('\0')) problems.push(tr('{label}: value of {field} contains a NUL byte', { label, field }));
    }
  });
  return problems;
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

export async function main(argv, { stdout = (text) => process.stdout.write(text), stderr = (text) => process.stderr.write(text), stdin = () => fs.readFileSync(0) } = {}) {
  const parser = new ArgumentParser({ description: 'Append rows to case registers with the next free ID and reference checks before writing.' });
  parser.addArgument({ flag: '--case-dir', required: true });
  parser.addArgument({ flag: '--register', required: true, choices: sortedStrings(Object.keys(REGISTERS)) });
  parser.addArgument({ flag: '--json', required: true, help: tr("JSON file (object or list) or '-' for stdin") });
  parser.addArgument({ flag: '--dry-run', action: 'store_true', help: tr('Only check and show IDs; do not write') });
  const args = parser.parse(argv);
  const print = (data) => stdout(dumps(data, { indent: 2 }) + '\n');
  try {
    const kase = outsideSkill(args.case_dir);
    const [name, idField, prefix] = REGISTERS[args.register];
    // Проверка до lock-файла: опечатка в пути дела не должна создавать папку.
    if (!isDirectory(kase) || !isFile(path.join(kase, name))) throw new SourceError(tr('No register {name} in case {case}.', { name, case: kase }));
    const newRows = readInput(args.json, stdin);
    let problems = stringProblems(args.register, newRows);
    if (problems.length) {
      print({ written: false, problems });
      return 1;
    }
    let forward = [];
    let assigned = [];
    const outcome = await registerLock(kase, async () => {
      const needed = new Set([args.register]);
      for (const [field, target] of Object.entries(REFERENCES[args.register])) {
        if (newRows.some((row) => pyStrip(value(row, field)))) needed.add(target);
      }
      const loaded = {};
      for (const kind of needed) if (isFile(path.join(kase, REGISTERS[kind][0]))) loaded[kind] = load(kase, kind);
      if (args.register === 'relationship' && loaded.claim && !loaded.artifact) {
        const selected = new Set(newRows.flatMap((row) => splitIds(value(row, 'claim_ids'))));
        if (loaded.claim[2].some((row) => selected.has(row.claim_id) && pyStrip(value(row, 'artifact_ids')))
          && isFile(path.join(kase, REGISTERS.artifact[0]))) loaded.artifact = load(kase, 'artifact');
      }
      if (!loaded[args.register]) throw new SourceError(tr('No register {name} in case {case}.', { name, case: kase }));
      const [file, fields, existing] = loaded[args.register];
      const prepared = [];
      const pool = [...existing];
      for (const original of newRows) {
        const row = Object.fromEntries(Object.entries(original).map(([key, item]) => [key, pyStrip(item)]));
        if (args.register === 'artifact') {
          for (const [field, fallback] of [['originality', 'unknown'], ['directness', 'lead-only'], ['status', 'lead-only']]) {
            if (fields.includes(field) && !Object.hasOwn(row, field)) row[field] = fallback;
          }
        }
        if (!value(row, idField)) row[idField] = nextId(pool, idField, prefix);
        pool.push({ [idField]: row[idField] });
        prepared.push(row);
        assigned.push(row[idField]);
      }
      const caseIds = Object.fromEntries(Object.keys(REGISTERS).map((kind) => [kind,
        new Set(loaded[kind] ? loaded[kind][2].map((row) => row[REGISTERS[kind][1]]) : [])]));
      for (const id of assigned) caseIds[args.register].add(id);
      const groupIndex = new Map(loaded.artifact ? loaded.artifact[2].map((row) => [row.artifact_id, row]) : []);
      if (args.register === 'artifact') for (const row of prepared) groupIndex.set(row.artifact_id, row);
      const claims = new Map(loaded.claim ? loaded.claim[2].map((row) => [row.claim_id, row]) : []);
      if (args.register === 'claim') for (const row of prepared) claims.set(row.claim_id, row);
      [problems, forward] = validate(args.register, prepared, fields, existing, caseIds, groupIndex, claims);
      if (problems.length) return false;
      if (!args.dry_run) {
        const complete = prepared.map((row) => Object.fromEntries(fields.map((field) => [field, value(row, field)])));
        saveRegister(file, fields, [...existing, ...complete]);
      }
      return true;
    });
    if (!outcome) {
      print({ written: false, problems });
      return 1;
    }
    const result = {
      written: !args.dry_run, register: name, assigned_ids: assigned,
      next_step: `node "${path.join(SCRIPT_DIR, 'audit_evidence.mjs')}" --case-dir "${kase}"`,
    };
    if (forward.length) {
      result.pending_references = forward;
      result.note = tr('These claims do not exist yet; the audit reports them until they are added.');
    }
    print(result);
    return 0;
  } catch (error) {
    // Как ValueError в Python: ошибки JSON и UTF-8.
    if (error instanceof SourceError || error instanceof SyntaxError || error?.code || error?.name === 'ValueError') {
      stderr(tr('Error: {message}', { message: error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? "'utf-8' codec can't decode bytes" : error.message }) + '\n');
      return 2;
    }
    throw error;
  }
}

runMain(import.meta.url, main);
