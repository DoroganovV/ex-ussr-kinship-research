#!/usr/bin/env node
// Поиск зацепок в локальном каталоге источников. Сеть и личные данные не нужны.
import fs from 'node:fs';
import path from 'node:path';

import { ArgumentParser, runMain } from './cli.mjs';
import { casefold, pyStrip, splitLines } from './py_compat.mjs';
import { SKILL_ROOT } from './research_common.mjs';

export const REFERENCES = path.join(SKILL_ROOT, 'references');
export const REGIONS = { belarus: 'Historical Belarus', ukraine: 'Historical Ukraine' };
export const HINTS = {
  parish: ['parish', 'church book', 'метрик', 'метрич', 'приход', 'параф', 'исповед'],
  revision: ['revision', 'ревиз', 'ревіз'],
  census: ['census', 'перепис'],
  civil: ['civil registration', 'civil record', 'загс', 'рацс', 'гражданского состояния'],
};
const YEAR = /(?<!\d)([12]\d{3})(?:\s*[-–—]\s*([12]\d{3})(?!\d)|(?=\s+(?:г\.|год|р\.|рок)))/g;

export function regionalLabels(text, region) {
  const labels = new Set();
  const blocks = text.split(/(?=^## )/m);
  for (const heading of [REGIONS[region] + ':', 'Cross-regional routes']) {
    const block = blocks.find((part) => part.startsWith('## ' + heading)) ?? '';
    const names = [...block.matchAll(/^\|[^|\n]+\| *`([^`\n]+)` *\|/gm)].map((match) => match[1]);
    if (!names.length) throw new Error(`missing regional routes for ${heading}`);
    for (const name of names) labels.add(name);
  }
  return labels;
}

// str.split("|", 4): не больше четырёх разрезов.
function splitLimited(line, separator, limit) {
  const parts = line.split(separator);
  return parts.length > limit + 1 ? [...parts.slice(0, limit), parts.slice(limit).join(separator)] : parts;
}

export function* catalogue(text) {
  for (const [index, line] of splitLines(text).entries()) {
    if (!line.startsWith('|')) continue;
    const fields = splitLimited(line, '|', 4).map((part) => pyStrip(part));
    if (fields.length === 5 && fields[1].split('/').every((grade) => ['A', 'B', 'C'].includes(grade))) {
      yield { line: index + 1, grade: fields[1], label: fields[2], url: fields[3], raw: line };
    }
  }
}

// Ранжирует только текстовые подсказки. Даты публикации могут отличаться от дат записей.
export function priority(row, record, year) {
  const match = (HINTS[record] ?? []).some((word) => casefold(row.raw).includes(word));
  const dated = year !== null && (
    row.label.includes(`(${year})`)
    || [...casefold(row.label).matchAll(YEAR)].some(([, first, last]) => Number(first) <= year && year <= Number(last || first))
  );
  return [match, dated];
}

// sorted(..., key=(bool, (bool, bool)), reverse=True) — устойчивая сортировка по убыванию ключа.
const sortKey = (row, labels, record, year) => [labels.has(row.label), ...priority(row, record, year)].map(Number);

export function search(rows, terms, record = null, year = null, labels = new Set()) {
  const known = new Set(rows.map((row) => row.label));
  if (labels.size && ![...labels].every((label) => known.has(label))) {
    throw new Error('unresolved route labels. Check regional-source-routes.md and seed-sources.md');
  }
  let hits;
  if (terms.length) {
    // Сохраняем совпадения вне подобранных маршрутов, включая архивы-преемники.
    const folded = terms.map(casefold);
    hits = rows.filter((row) => folded.every((term) => casefold(row.raw).includes(term)));
  } else hits = rows.filter((row) => labels.has(row.label));
  const keyed = hits.map((row) => [sortKey(row, labels, record, year), row]);
  keyed.sort(([left], [right]) => {
    for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return right[index] - left[index];
    return 0;
  });
  return keyed.map(([, row]) => row);
}

export function lookup(args, references = REFERENCES) {
  const rows = [...catalogue(fs.readFileSync(path.join(references, 'seed-sources.md'), 'utf8'))];
  if (args.lines) {
    if (args.terms.length || args.region || args.year !== null || args.record) {
      throw new Error('use --lines alone with line numbers from the current shortlist');
    }
    const byLine = new Map(rows.map((row) => [row.line, row]));
    if (!args.lines.every((line) => byLine.has(line))) throw new Error('unavailable line. Refresh the shortlist and check labels');
    return ['Selected rows', [...new Set(args.lines)].map((line) => byLine.get(line))];
  }
  const labels = new Set();
  if (args.region) {
    const routes = fs.readFileSync(path.join(references, 'regional-source-routes.md'), 'utf8');
    for (const region of args.region) for (const label of regionalLabels(routes, region)) labels.add(label);
  }
  const scope = args.terms.length ? 'Catalogue text' : args.region.join(', ') + ' + shared routes only';
  return [scope, search(rows, args.terms, args.record, args.year, labels)];
}

const integer = (text) => {
  if (!/^\s*[-+]?\d+\s*$/.test(text)) throw new Error(`invalid int value: '${text}'`);
  return parseInt(text, 10);
};

export async function main(argv, { stdout = (text) => process.stdout.write(text), references = REFERENCES } = {}) {
  const parser = new ArgumentParser({ description: 'Find leads in the local source catalogue. No network or personal data needed.' });
  parser.addArgument({ name: 'terms', nargs: '*', help: 'literal substrings required in the same row, ignoring case' });
  parser.addArgument({ flag: '--region', choices: Object.keys(REGIONS), action: 'append', help: 'repeat to combine regional and shared routes, or prioritize them in text searches' });
  parser.addArgument({ flag: '--record', choices: Object.keys(HINTS), help: 'rank keyword matches first' });
  parser.addArgument({ flag: '--year', type: integer, help: 'prefer years in parentheses, years with a local suffix or a containing range in the title' });
  parser.addArgument({ flag: '--lines', type: integer, nargs: '+', help: 'read full rows by current shortlist line numbers' });
  parser.addArgument({ flag: '--full', action: 'store_true', help: 'include full catalogue rows with caveats and links' });
  const args = parser.parse(argv);
  if (!(args.lines || args.region || args.terms.length) || args.terms.some((term) => !pyStrip(term))) {
    parser.error('supply line numbers, a region or nonempty search terms');
  }
  if (args.year !== null && !(args.year >= 1000 && args.year <= 2999)) parser.error('expected a four-digit year from 1000 to 2999');
  let scope;
  let hits;
  try {
    [scope, hits] = lookup(args, references);
  } catch (error) {
    parser.error(error.message); // OSError и ValueError в Python.
  }
  stdout(`${scope}: ${hits.length} leads (Q excluded). Record/year affect order only. `
    + 'Check full rows, verification notes and actual coverage. A miss cannot establish absence.\n');
  for (const row of hits) {
    const value = args.full || args.lines ? row.raw : `${row.grade} | ${row.label} | ${row.url}`;
    stdout(`${row.line}: ${value}\n`);
  }
  return 0;
}

runMain(import.meta.url, main);
