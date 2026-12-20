#!/usr/bin/env node
// Перечень наводок на источники у выбранных записей GEDCOM, только для чтения.
//
// Без сети и без записи файлов. Вывод содержит частные данные древа: держите его локально.
import { createHash } from 'node:crypto';

import * as ged from './check_gedcom.mjs';
import { ArgumentParser, CliExit, runMain } from './cli.mjs';
import { casefold, decodeUtf8, dumps, sortedStrings, unquote, urlsplit } from './py_compat.mjs';
import { PyValueError, boundedFileBytes } from './research_common.mjs';

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_VISITS = 200000;
const MAX_REFERENCE_DEPTH = 32;
const REFERENCE_TAGS = new Set(['SOUR', 'NOTE', 'SNOTE', 'OBJE', 'REPO']);
const CITATION_TAGS = new Set(['SOUR', 'PAGE', 'TITL', 'CALN', 'REPO', '_ARCHIVE', '_FOND', '_OPIS', '_DELO']);
const W = '\\p{L}\\p{N}_';
const ARCHIVE_WORDS = new RegExp(`(?:(?<![${W}])(?:fond|fonds|opis|folio|archive|фонд|опись|справа|архив)(?![${W}])|(?:^|\\s)(?:ф|оп|д|л)\\.[ \\t]*\\d)`, 'iu');
const URL = /https?:\/\/[^\s<>"']+/giu;
const POINTER = /^@[^@\s]+@$/u;
const SECRET_KEY_PART = /(?:^|[_-])(?:token|secret|password|passwd|pass|credential|signature|sig|authorization|auth|session|api[_-]?key|key|code)(?:$|[_-])/i;
const QUOTED = `"(?:\\\\.|\\\\(?=$)|[^"\\\\])*(?:"|$)|'(?:\\\\.|\\\\(?=$)|[^'\\\\])*(?:'|$)`;
const SECRET_ASSIGNMENT = new RegExp(`(?<![${W}-])(password|passwd|пароль|(?:access|refresh|id|auth)[_-]?token|token|`
  + 'api[_-]?key|(?:client[_-]?)?secret(?:[_-]?key)?|session[_-]?id|(?:auth|access)[_-]?code|sig|authorization)\\s*[:=]\\s*'
  + `(?:(?:bearer|basic)[ \\t\\r\\n]+[^\\s,;]+|${QUOTED}|[^\\s,;]+)`, 'giu');
// Кавычки обрывают URL ниже. Значение параметра запроса или фрагмента в кавычках
// скрывается заранее, даже с неизвестным именем, чтобы хвост не ушёл вместе с адресом.
const QUOTED_URL_PARAMETER = new RegExp(`([?&#;][^\\s"'=]{1,256}\\s*=)\\s*(${QUOTED})`, 'gu');
const PUBLIC_ARCHIVE_KEYS = new Set(['archive_code', 'i', 'frame', 'view', 'page']);

// Распознаёт распространённые параметры запроса в snake_case, через дефис и camelCase.
function secretKey(key) {
  if (SECRET_KEY_PART.test(key)) return true;
  const compact = casefold(key).replace(/[^a-z0-9]/g, '');
  return ['password', 'passwd', 'pass', 'token', 'key', 'code', 'auth', 'sig', 'authorization'].includes(compact)
    || ['token', 'secret', 'password', 'passwd', 'credential', 'signature', 'apikey', 'accesskey', 'privatekey',
      'authorization', 'sessionid', 'authcode', 'accesscode'].some((part) => compact.includes(part));
}

// urllib.parse.parse_qsl(keep_blank_values=True).
function parseQsl(text) {
  const decode = (value) => unquote(value.replaceAll('+', ' '));
  return text.split('&').filter(Boolean).map((pair) => {
    const equals = pair.indexOf('=');
    return equals < 0 ? [decode(pair), ''] : [decode(pair.slice(0, equals)), decode(pair.slice(equals + 1))];
  });
}

function privateUrl(url) {
  try {
    const parts = urlsplit(url);
    if (parts.netloc.includes('@')) {
      const userinfo = parts.netloc.slice(0, parts.netloc.lastIndexOf('@'));
      if (userinfo) return true;
    }
    const fields = [...parseQsl(parts.query.replaceAll(';', '&')), ...parseQsl(parts.fragment.replaceAll(';', '&'))];
    // Неоднозначный archive_code допускается, только если все параметры адреса — короткие
    // числовые локаторы. Эта эвристика не доказывает, что значения публичны.
    if (fields.some(([key]) => casefold(key) === 'archive_code')) {
      return !fields.every(([key, value]) => PUBLIC_ARCHIVE_KEYS.has(casefold(key)) && /^[0-9]{1,12}$/.test(value));
    }
    return fields.some(([key]) => secretKey(key));
  } catch {
    return true;
  }
}

// Скрывает распространённые секреты; это не полный фильтр персональных данных.
export function clean(value) {
  let cleaned = value.replace(QUOTED_URL_PARAMETER, (match, name) => name + '[REDACTED]');
  cleaned = cleaned.replace(URL, (match) => (privateUrl(match) ? '[REDACTED_SENSITIVE_URL]' : match));
  return cleaned.replace(SECRET_ASSIGNMENT, (match, name) => name + '=[REDACTED]');
}

// Та же осторожная правка для диагностики и сведений о владельце.
function cleanOutput(value) {
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value)) return value.map(cleanOutput);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleanOutput(item)]));
  return value;
}

function finding(kind, owner, nodePath, value, extra = {}) {
  const safe = clean(value);
  const item = { kind, owner, path: nodePath, value: safe };
  if (safe !== value) item.redacted = true;
  return Object.assign(item, extra);
}

// Текст с продолжениями без изменения пробелов и URI.
function joined(node) {
  let result = node.value ?? '';
  for (const child of node.children) {
    if (child.tag === 'CONC') result += child.value ?? '';
    else if (child.tag === 'CONT') result += '\n' + (child.value ?? '');
  }
  return result;
}

function part(node) {
  const result = { tag: node.tag, line: node.line };
  if (node.xref) result.xref = node.xref;
  return result;
}

function readTree(file) {
  const raw = boundedFileBytes(file, MAX_BYTES, { label: 'GEDCOM input' });
  if (raw === null) throw Object.assign(new Error(`GEDCOM input does not exist: ${file}`), { code: 'ENOENT' });
  if (raw.includes(0)) throw new PyValueError('input contains NUL bytes or uses an unsupported encoding');
  let recovered = [];
  let text;
  try {
    text = decodeUtf8(raw, { sig: true });
  } catch {
    let repaired;
    [repaired, recovered] = ged.joinConcSplitCharacters(raw);
    if (!recovered.length) throw new PyValueError('input is not UTF-8');
    try {
      text = decodeUtf8(repaired, { sig: true });
    } catch {
      throw new PyValueError('input remains invalid UTF-8 after CONC recovery');
    }
  }
  const errors = [];
  const records = ged.parse(text, errors, []);
  // Диагностика разбора может содержать частный фрагмент; не повторять её.
  if (errors.length) throw new PyValueError('malformed GEDCOM structure; inspect input locally with check_gedcom.mjs');
  const version = ged.detectVersion(records);
  if (!['5.5.1', '7'].includes(version)) throw new PyValueError('unsupported or missing GEDCOM version (expected 5.5.1 or 7)');
  const head = records.length ? records[0] : null;
  const char = head ? head.first('CHAR') : null;
  if (version === '5.5.1' && (!char || char.value !== 'UTF-8')) throw new PyValueError('GEDCOM 5.5.1 input must declare CHAR UTF-8');
  const byId = new Map();
  for (const record of records) {
    if (!record.xref) continue;
    if (byId.has(record.xref)) throw new PyValueError('duplicate record XREF; inspect input locally');
    byId.set(record.xref, record);
  }
  return [raw, records, byId, version, recovered];
}

export function inventory(file, people, families, allRecords = false) {
  let selectedPeople = new Set(people);
  let selectedFamilies = new Set(families);
  if (allRecords && (selectedPeople.size || selectedFamilies.size)) throw new PyValueError('--all cannot be combined with --person or --family');
  const [raw, records, byId, version, recovered] = readTree(file);
  for (const xref of sortedStrings(selectedPeople)) {
    if (!byId.has(xref) || byId.get(xref).tag !== 'INDI') throw new PyValueError('selected person XREF is missing or is not INDI');
  }
  for (const xref of sortedStrings(selectedFamilies)) {
    if (!byId.has(xref) || byId.get(xref).tag !== 'FAM') throw new PyValueError('selected family XREF is missing or is not FAM');
  }
  if (allRecords) {
    selectedPeople = new Set(records.filter((r) => r.tag === 'INDI' && r.xref).map((r) => r.xref));
    selectedFamilies = new Set(records.filter((r) => r.tag === 'FAM' && r.xref).map((r) => r.xref));
  }
  const linkedFamilies = new Set();
  const diagnostics = [];
  if (allRecords) {
    for (const r of records) if (['INDI', 'FAM'].includes(r.tag) && !r.xref) diagnostics.push({ kind: 'unidentified_record', type: r.tag, line: r.line });
  }
  for (const xref of sortedStrings(selectedPeople)) {
    const person = byId.get(xref);
    for (const node of ged.walk([person])) {
      if (node.tag === 'FAMC' || (node.tag === 'FAMS' && node.parent === person)) {
        for (const status of node.children.filter((child) => ['STAT', 'PEDI'].includes(child.tag) && child.value)) {
          diagnostics.push({ kind: 'family_link_qualifier', owner: xref, line: node.line, pointer: node.value, qualifier: status.tag, value: joined(status) });
        }
        const family = byId.get(node.value);
        if (family && family.tag === 'FAM') linkedFamilies.add(node.value);
        else diagnostics.push({ kind: 'unresolved_family', owner: xref, line: node.line, pointer: node.value });
      }
    }
  }
  // Одностороннее членство в FAM тоже включается, без утверждения связи.
  for (const record of records) {
    if (record.tag === 'FAM' && record.xref && record.children.some((c) => ['HUSB', 'WIFE', 'CHIL'].includes(c.tag) && selectedPeople.has(c.value))) {
      linkedFamilies.add(record.xref);
    }
  }
  const roots = records.filter((r) => r.xref && (selectedPeople.has(r.xref) || selectedFamilies.has(r.xref) || linkedFamilies.has(r.xref)));
  const findings = [];
  const contexts = {};
  const visitedShared = new Set();
  let visits = 0;
  for (const root of roots) {
    const owner = {
      xref: root.xref, type: root.tag, line: root.line,
      selection: selectedPeople.has(root.xref) || selectedFamilies.has(root.xref) ? 'explicit' : 'linked-family',
    };
    if (root.tag === 'FAM') {
      owner.members = root.children.filter((c) => ['HUSB', 'WIFE', 'CHIL'].includes(c.tag) && c.value).map((c) => ({ role: c.tag, xref: c.value, line: c.line }));
      for (const member of root.children.filter((c) => ['HUSB', 'WIFE', 'CHIL'].includes(c.tag))) {
        const target = byId.get(member.value);
        if (!target || target.tag !== 'INDI') {
          diagnostics.push({ kind: 'unresolved_family_member', owner: root.xref, line: member.line, pointer: member.value, role: member.tag });
        }
      }
    }
    const stack = [[root, [part(root)], new Set([root.xref]), 0]];
    while (stack.length) {
      const [node, pathParts, active, depth] = stack.pop();
      visits += 1;
      if (visits > MAX_VISITS) throw new PyValueError('reference traversal limit exceeded; narrow selection');
      if (pathParts.length > 512) {
        diagnostics.push({ kind: 'nesting_limit', owner: root.xref, line: node.line });
        continue;
      }
      const value = joined(node);
      if (!['CONC', 'CONT'].includes(node.tag) && value) {
        const safeValue = clean(value);
        if (safeValue !== value) diagnostics.push({ kind: 'redacted_value', owner: root.xref, line: node.line, path: pathParts });
        const pointer = POINTER.test(value);
        const isRef = REFERENCE_TAGS.has(node.tag) || node.tag.startsWith('_');
        const within = (tag) => pathParts.some((p) => p.tag === tag);
        if (pointer && isRef) {
          // Указатель сохраняется, даже если его не удаётся разрешить.
          findings.push(finding('reference', owner, pathParts, value));
          const target = byId.get(value);
          const expected = ged.POINTER_TARGETS[node.tag] ?? null;
          if (value === '@VOID@' && version === '7') diagnostics.push({ kind: 'void_reference', owner: root.xref, line: node.line });
          else if (!target || (expected && target.tag !== expected)) {
            diagnostics.push({ kind: 'unresolved_reference', owner: root.xref, line: node.line, pointer: value, expected });
          } else if (REFERENCE_TAGS.has(target.tag)) {
            if (active.has(value)) diagnostics.push({ kind: 'reference_cycle', owner: root.xref, line: node.line, pointer: value });
            else if (depth >= MAX_REFERENCE_DEPTH) diagnostics.push({ kind: 'reference_depth_limit', owner: root.xref, line: node.line, pointer: value });
            else {
              visitedShared.add(value);
              stack.push([target, [...pathParts, part(target)], new Set([...active, value]), depth + 1]);
            }
          } else {
            diagnostics.push({ kind: 'untraversed_pointer_target', owner: root.xref, line: node.line, pointer: value, target_type: target.tag });
          }
        } else if (CITATION_TAGS.has(node.tag)) findings.push(finding('citation', owner, pathParts, value));
        else if ((['AUTH', 'PUBL', 'TEXT'].includes(node.tag) && within('SOUR'))
          || (node.tag === 'NAME' && within('REPO'))
          || (['TRAN', 'LANG'].includes(node.tag) && within('OBJE') && within('FILE'))) {
          findings.push(finding('source_context', owner, pathParts, value));
        } else if (['NOTE', 'SNOTE'].includes(node.tag)) findings.push(finding('note', owner, pathParts, value));
        else if (node.tag === 'FILE') findings.push(finding('file', owner, pathParts, value));
        else if (ARCHIVE_WORDS.test(value)) findings.push(finding('archive_text', owner, pathParts, value));
        // URL, скрытый внутри пароля или другого скрытого значения, не ищется в исходном тексте.
        const matches = [...safeValue.matchAll(URL)];
        if (matches.length) {
          const contextId = `CTX-${Object.keys(contexts).length + 1}`;
          contexts[contextId] = safeValue;
          for (const match of matches) findings.push(finding('url', owner, pathParts, match[0], { context_id: contextId }));
        }
      }
      for (const child of [...node.children].reverse()) {
        if (!['CONT', 'CONC'].includes(child.tag)) stack.push([child, [...pathParts, part(child)], active, depth]);
      }
    }
  }
  const result = {
    input: { path: String(file), sha256: createHash('sha256').update(raw).digest('hex'), version, recovered_conc_lines: recovered },
    selection: {
      people: sortedStrings(selectedPeople), families: sortedStrings(selectedFamilies),
      linked_families: sortedStrings([...linkedFamilies].filter((xref) => !selectedFamilies.has(xref))),
    },
    findings, contexts, diagnostics,
    untraversed_shared_records: records.filter((r) => r.xref && REFERENCE_TAGS.has(r.tag) && !visitedShared.has(r.xref))
      .map((r) => ({ xref: r.xref, type: r.tag, line: r.line })),
    limitations: ['Local inventory only; URLs are unverified and may include punctuation. Inspect the original context.',
      'Tree membership is not proof of identity, ancestry, biological parentage or source independence.',
      'Unknown tags and formats may contain additional references; inspect originals and diagnostics.',
      'Family link qualifiers are reported as written; family membership is not validated or established.',
      'Untraversed shared records may be unlinked or belong to an unselected person; they were not read as leads.',
      'Common URL credentials and secret assignments are redacted; other sensitive data may remain.',
      'This output can contain private information. Do not send it to an external service by default.'],
  };
  return cleanOutput(result);
}

// Уже очищенный перечень как фильтруемые строки JSON Lines.
export function* reviewRows(result) {
  yield {
    input: result.input, selection: result.selection, path_columns: ['tag', 'line', 'xref?'],
    counts: Object.fromEntries(['diagnostics', 'findings', 'contexts', 'untraversed_shared_records']
      .map((key) => [key, Array.isArray(result[key]) ? result[key].length : Object.keys(result[key]).length])),
  };
  for (const diagnostic of result.diagnostics) yield { diagnostic };
  // Обход даёт один непрерывный блок на корень. Состав семьи выводится один раз,
  // но владелец даже отдельной находки указан явно.
  let previous = null;
  for (const item of result.findings) {
    const { owner } = item;
    if (owner.line !== previous) {
      yield { owner };
      previous = owner.line;
    }
    const nodePath = item.path.map((p) => (Object.hasOwn(p, 'xref') ? [p.tag, p.line, p.xref] : [p.tag, p.line]));
    yield { finding: { ...item, owner: owner.xref, path: nodePath } };
  }
  for (const [key, value] of Object.entries(result.contexts)) yield { context_id: key, context: value };
  for (const record of result.untraversed_shared_records) yield { untraversed_shared_record: record };
  yield { limitations: result.limitations };
}

export async function main(argv, { stdout = (text) => process.stdout.write(text), stderr = (text) => process.stderr.write(text) } = {}) {
  const parser = new ArgumentParser({ description: 'Read-only inventory of source leads attached to selected GEDCOM records.' });
  parser.addArgument({ name: 'gedcom', help: 'local UTF-8 GEDCOM 5.5.1 or 7 file' });
  parser.addArgument({ flag: '--review', action: 'store_true', help: 'JSON Lines for one-pass review, diagnostics first, one row per finding' });
  parser.addArgument({ flag: '--person', action: 'append', default: [], help: 'exact INDI XREF; repeatable' });
  parser.addArgument({ flag: '--family', action: 'append', default: [], help: 'exact FAM XREF; repeatable' });
  parser.addArgument({ flag: '--all', action: 'store_true', help: 'include all individuals and families, including living people' });
  parser.addArgument({ flag: '--compact', action: 'store_true', help: 'omit JSON whitespace, retaining all fields' });
  const args = parser.parse(argv);
  if (args.review && args.compact) parser.error('argument --compact: not allowed with argument --review');
  if (!(args.person.length || args.family.length || args.all)) parser.error('select --person and/or --family, or explicitly select --all');
  let result;
  try {
    result = inventory(args.gedcom, args.person, args.family, args.all);
    if (args.review) {
      for (const row of reviewRows(result)) stdout(dumps(row, { separators: [',', ':'] }) + '\n');
      return 0;
    }
  } catch (error) {
    if (error instanceof CliExit) throw error;
    if (error instanceof PyValueError || error?.code || error instanceof RangeError) {
      stderr(`gedcom_sources: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
  stdout(dumps(result, args.compact ? { separators: [',', ':'] } : { indent: 2 }) + '\n');
  return 0;
}

runMain(import.meta.url, main);
