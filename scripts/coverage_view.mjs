#!/usr/bin/env node
// Только чтение: выбор строк существующих search-log дела для исследовательского вопроса.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { splitIds } from './audit_evidence.mjs';
import { ArgumentParser, runMain } from './cli.mjs';
import { casefold, decodeUtf8, dictReader, dumps, pyRepr, pyStrip, sortedStrings } from './py_compat.mjs';
import { PyValueError, boundedFileBytes, expandUser } from './research_common.mjs';

export const MAX_LOG_BYTES = 32 * 1024 * 1024;
const REQUIRED = ['search_id'];
const EXPECTED = ['target_person_ids', 'research_goal', 'query', 'source_or_domain', 'filters',
  'result_status', 'artifact_ids', 'blocker', 'next_step'];

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

function matchesTerms(row, terms, referencePattern) {
  if (!terms.length) return null;
  const values = Object.values(row);
  if (referencePattern) return values.some((value) => referencePattern.test(casefold(value)));
  const haystack = casefold(values.join('\n'));
  return terms.some((term) => haystack.includes(term));
}

export function buildView(paths, person = null, terms = [], separateCases = false, { exactReferences = false } = {}) {
  terms = [...terms];
  const result = {
    selection: { person, terms, separate_cases: separateCases },
    inputs: [], selected: [], context: [], unassigned: [], related: [],
    limitations: ['Selections contain only supplied search logs; inspect plans, artifacts, corrections and omitted rows.',
      'Context and related matches are leads, not established identities or relationships. Review selected-person context and unassigned rows even when filtering by terms.',
      'Matching IDs in separate cases do not establish that the people are identical.',
      'A row or status does not establish full source coverage or absence of a record.'],
  };
  const seen = new Set();
  const seenPaths = new Set();
  const personPattern = person ? new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegex(person)}(?![\\p{L}\\p{N}_-])`, 'iu') : null;
  const foldedTerms = terms.map(casefold);
  let referencePattern = null;
  if (exactReferences && foldedTerms.length) {
    result.selection.exact_references = true;
    const alternatives = foldedTerms.map(escapeRegex).join('|');
    // Прилегающие косые черты и тире продолжают шифр. Конечная точка может завершать предложение.
    const part = '[\\p{L}\\p{N}_/\\u2010-\\u2014-]';
    referencePattern = new RegExp(`(?<!${part})(?<!\\d\\.)(?:${alternatives})(?!${part}|\\.\\d)`, 'u');
  }
  for (const file of paths) {
    const resolved = path.resolve(expandUser(file));
    if (seenPaths.has(resolved)) throw new PyValueError(`${file}: same input path supplied more than once`);
    seenPaths.add(resolved);
    const raw = boundedFileBytes(file, MAX_LOG_BYTES, { label: String(file) });
    if (raw === null) throw Object.assign(new Error(`${file}: missing search log`), { code: 'ENOENT' });
    if (raw.includes(0)) throw new PyValueError(`${file}: NUL byte in CSV`);
    const reader = dictReader(decodeUtf8(raw, { sig: true }), { strict: true });
    const fields = reader.fieldnames;
    if (!fields || fields.length !== new Set(fields).size || !REQUIRED.every((name) => fields.includes(name))) {
      throw new PyValueError(`${file}: missing required or duplicate CSV columns`);
    }
    const stats = { path: String(file), sha256: createHash('sha256').update(raw).digest('hex'),
      missing_columns: sortedStrings(EXPECTED.filter((name) => !fields.includes(name))),
      rows: 0, excluded_other_person: 0, excluded_terms: 0 };
    result.inputs.push(stats);
    for (const { row: rawRow, extra, lineNum } of reader.rows) {
      if (extra || Object.values(rawRow).some((value) => value === null)) throw new PyValueError(`${file}:${lineNum}: malformed CSV row`);
      const row = { ...rawRow };
      stats.rows += 1;
      const searchId = pyStrip(row.search_id);
      const scopedId = JSON.stringify([separateCases ? resolved : null, searchId]);
      if (!searchId || seen.has(scopedId)) throw new PyValueError(`${file}:${lineNum}: missing or duplicate search_id ${pyRepr(searchId)}`);
      seen.add(scopedId);
      const ids = new Set(splitIds(row.target_person_ids ?? ''));
      const matchesTerm = matchesTerms(row, foldedTerms, referencePattern);
      const entry = { log: String(file), ending_line: lineNum, row, matches_terms: matchesTerm };
      if (person && !ids.size) result.unassigned.push(entry);
      else if (person && !ids.has(person)) {
        const nonTarget = Object.entries(row).filter(([key]) => key !== 'target_person_ids').map(([, value]) => value).join('\n');
        const mentionsPerson = personPattern.test(nonTarget);
        if (mentionsPerson || matchesTerm) {
          entry.match_reasons = [...(mentionsPerson ? ['person_id_in_text'] : []), ...(matchesTerm ? ['term'] : [])];
          result.related.push(entry);
        } else stats.excluded_other_person += 1;
      } else if (terms.length && !matchesTerm) {
        if (person) result.context.push(entry);
        else stats.excluded_terms += 1;
      } else result.selected.push(entry);
    }
  }
  return result;
}

export async function main(argv, { stdout = (text) => process.stdout.write(text), stderr = (text) => process.stderr.write(text) } = {}) {
  const parser = new ArgumentParser({ description: 'Read-only selection of existing case search-log rows for a research question.' });
  parser.addArgument({ name: 'logs', nargs: '+', help: 'existing search-log CSV files' });
  parser.addArgument({ flag: '--person', help: 'exact target_person_id' });
  parser.addArgument({ flag: '--term', action: 'append', default: [], help: 'literal case-insensitive term; repeat for alternatives' });
  parser.addArgument({ flag: '--exact-reference', action: 'append', default: [], help: 'match a complete archival reference in any field; repeat for alternatives' });
  parser.addArgument({ flag: '--separate-cases', action: 'store_true', help: 'each input log is an independent case with its own IDs' });
  const args = parser.parse(argv);
  // Взаимоисключающая группа argparse.
  if (args.term.length && args.exact_reference.length) parser.error('argument --exact-reference: not allowed with argument --term');
  const terms = args.term.length ? args.term : args.exact_reference;
  if (!args.person && !terms.length) parser.error('supply --person, --term or --exact-reference');
  if ((args.person !== null && !pyStrip(args.person)) || terms.some((term) => !pyStrip(term))) parser.error('person and terms cannot be empty');
  let data;
  try {
    data = buildView(args.logs, args.person, terms, args.separate_cases, { exactReferences: args.exact_reference.length > 0 });
  } catch (error) {
    let message = error.message;
    if (error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') message = "'utf-8' codec can't decode bytes";
    else if (!(error instanceof PyValueError || error.csvError || error.code)) throw error;
    stderr(`coverage_view: ${message}\n`);
    return 2;
  }
  stdout(dumps(data, { indent: 2 }) + '\n');
  return 0;
}

runMain(import.meta.url, main);
