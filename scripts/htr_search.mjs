#!/usr/bin/env node
// Нечёткий поиск имён по машинному распознаванию серии сканов.
//
// Читает построчный результат распознавания рукописи или печати (PAGE XML,
// ALTO, JSON или TXT по одному файлу на страницу) и ранжирует страницы по числу
// найденных поисковых терминов. Каждый термин может иметь варианты через «|»:
// `--term "Сидорчук|Сидорчик" --term "Марфа|Марѳа"`. Сравнение терпит ошибки
// распознавания: учитываются дореформенные буквы, украинские формы, латинские
// двойники кириллицы, перенос слова на следующую строку и окончания
// прилагательных фамилий. Термин латиницей («Wiese», «Wiśniewski») сравнивается
// с латинским видом строки (без диакритики), термин кириллицей — с кириллическим;
// чтобы найти обе записи, дайте оба написания: `--term "Визе|Wiese"`.
//
// Результат — список страниц для проверки по изображению, а не чтение записи.
// Отсутствие совпадений не доказывает отсутствия записи: машинное
// распознавание пропускает часть слов, особенно редкие фамилии.
// Скрипт использует только стандартную библиотеку Node.js.
import fs from 'node:fs';
import path from 'node:path';

import { ArgumentParser, runMain } from './cli.mjs';
import { compareStrings, decodeUtf8, dumps, isDict, pyRepr, pyStrip, splitLines } from './py_compat.mjs';
import { resolvePath } from './research_common.mjs';
import { XmlError, iterElements, parseXml } from './xml_lite.mjs';

const SUFFIXES = new Set(['.xml', '.json', '.txt']);
const HYPHENS = ['-', '‐', '—', '–', '¬', '='];
const LATIN_HOMOGLYPHS = {
  a: 'а', e: 'е', o: 'о', p: 'р', c: 'с', x: 'х', y: 'у', k: 'к', m: 'м', t: 'т', h: 'н', b: 'в', i: 'и', u: 'и', n: 'п',
};
const FOLD = [['ѣ', 'е'], ['і', 'и'], ['ї', 'и'], ['є', 'е'], ['ѳ', 'ф'], ['ё', 'е'],
  ['й', 'и'], ['ґ', 'г'], ['ы', 'и'], ['ъ', ''], ['ь', '']];
const ADJ_ENDING = /(ск|цк)(ии|ая|ого|аго|ои|ою|ую|ие|их|ими|ому|ее|еи|а|и|е|о)$/;
const LATIN_FOLD = [['ł', 'l'], ['ß', 'ss'], ['æ', 'ae'], ['ø', 'o'], ['œ', 'oe']];
const LATIN_ADJ_ENDING = /(sk|ck|dzk)(iego|iej|iemu|ich|imi|im|ie|i|a|y|o)$/;

export class ParseError extends Error {}
export class TermError extends Error {}

// Сводит написание к сравнимому виду: строчные, без ъ/ь, ѣ→е, і→и и т. п.
export function normalize(text) {
  let value = [...text.normalize('NFKC').toLowerCase()].map((char) => LATIN_HOMOGLYPHS[char] ?? char).join('');
  for (const [old, replacement] of FOLD) value = value.replaceAll(old, replacement);
  return value.replace(/[^а-я]/g, '');
}

// Латинский вид для сравнения: строчные, без диакритики (ś→s, ü→u), ł→l, ß→ss.
export function normalizeLatin(text) {
  let value = text.normalize('NFKC').toLowerCase();
  for (const [old, replacement] of LATIN_FOLD) value = value.replaceAll(old, replacement);
  value = value.normalize('NFKD').replace(/\p{Mn}/gu, '');
  // Другие буквы остаются границами: «Wie Москва se» не превращается в Wiese.
  // Неразложимые латинские буквы тоже остаются, а не исчезают.
  return [...value].filter((char) => /\p{L}/u.test(char)).join('');
}

// Термин записан латиницей: латинских букв больше, чем кириллических.
// Смешанное кириллическое чтение только с известными латинскими двойниками
// остаётся на кириллическом пути; чисто латинский термин (Wiese) идёт латинским.
export function isLatinTerm(text) {
  const value = text.normalize('NFKC').toLowerCase();
  const latinLetters = [];
  let latin = 0;
  let cyrillic = 0;
  for (const char of value) {
    if (!/\p{L}/u.test(char)) continue;
    if (/\p{Script=Latin}/u.test(char)) {
      latin += 1;
      latinLetters.push(char);
    } else if (/\p{Script=Cyrillic}/u.test(char)) cyrillic += 1;
  }
  if (cyrillic && latinLetters.every((char) => Object.hasOwn(LATIN_HOMOGLYPHS, char))) return false;
  return latin > cyrillic;
}

// Отбрасывает польское окончание прилагательной фамилии (-ski/-ska/-skiego…).
export const stemLatin = (normalized) => normalized.replace(LATIN_ADJ_ENDING, '$1');

// Отбрасывает окончание прилагательной фамилии или одну конечную гласную.
export function stem(normalized) {
  let stemmed = normalized.replace(ADJ_ENDING, '$1');
  if (stemmed === normalized && normalized.length >= 6) stemmed = normalized.replace(/[аеиоуя]$/, '');
  return stemmed;
}

// Допуск правок: четырёхбуквенная основа — точно, длиннее — примерно 1 на 4 буквы.
export const defaultEdits = (pattern) => (pattern.length <= 4 ? 0 : Math.floor(pattern.length / 4));

// Наименьшее редакционное расстояние от pattern до любого фрагмента text.
export function substringDistance(pattern, text) {
  if (!pattern) return 0;
  let previous = new Array(text.length + 1).fill(0);
  for (let i = 1; i <= pattern.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= text.length; j += 1) {
      current[j] = Math.min(previous[j - 1] + (pattern[i - 1] !== text[j - 1] ? 1 : 0), previous[j] + 1, current[j - 1] + 1);
    }
    previous = current;
  }
  return Math.min(...previous);
}

const local = (tag) => tag.slice(tag.indexOf(':') + 1);
const unique = (values) => [...new Set(values)];

function checkText(value) {
  if (!value.isWellFormed()) throw new TermError("'utf-8' codec can't encode character: surrogates not allowed");
}

// Кодировку XML определяет метка порядка байтов, как у expat; иначе UTF-8.
function decodeXml(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  return decodeUtf8(bytes, { sig: true });
}

// Возвращает строки страницы; у строки может быть несколько вариантов чтения.
export function readLines(file, jsonFields) {
  const suffix = path.extname(file).toLowerCase();
  if (suffix === '.txt') {
    const text = decodeUtf8(fs.readFileSync(file), { sig: true });
    const feed = text.indexOf('\f');
    const page = feed < 0 ? text : text.slice(0, feed);
    const remainder = feed < 0 ? '' : text.slice(feed + 1);
    if (remainder.includes('\f') || pyStrip(remainder)) throw new TermError('TXT-файл должен описывать ровно одну страницу');
    return splitLines(page).filter((line) => pyStrip(line)).map((line) => [line]);
  }
  if (suffix === '.json') {
    let data = JSON.parse(decodeUtf8(fs.readFileSync(file), { sig: true }));
    if (isDict(data)) {
      if (!Object.hasOwn(data, 'lines')) throw new TermError('JSON-страница должна содержать массив lines');
      data = data.lines;
    }
    if (!Array.isArray(data)) throw new TermError('JSON-строки должны быть массивом');
    const lines = [];
    // Неспаренные суррогаты из экранированного JSON нельзя вывести как UTF-8.
    for (const item of data) {
      let variants;
      if (typeof item === 'string') {
        checkText(item);
        variants = pyStrip(item) ? [item] : [];
      } else if (isDict(item)) {
        if (!jsonFields.some((key) => Object.hasOwn(item, key))) throw new TermError('в JSON-строке нет указанных текстовых полей');
        variants = [];
        for (const key of unique(jsonFields)) {
          const value = Object.hasOwn(item, key) ? item[key] : null;
          if (value === null) continue;
          if (typeof value !== 'string') throw new TermError(`поле JSON-строки ${pyRepr(key)} должно быть текстом`);
          checkText(value);
          if (pyStrip(value)) variants.push(value);
        }
      } else throw new TermError('JSON-строка должна быть текстом или объектом');
      if (variants.length) lines.push(variants);
    }
    return lines;
  }
  if (suffix !== '.xml') throw new TermError('поддерживаются только .xml, .json и .txt');
  const text = decodeXml(fs.readFileSync(file));
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new ParseError('DOCTYPE/ENTITY в XML не поддерживаются');
  let root;
  try {
    root = parseXml(text);
  } catch (error) {
    if (error instanceof XmlError) throw new ParseError(error.message);
    throw error;
  }
  if (!['PcGts', 'alto'].includes(local(root.tag))) throw new TermError('ожидается PAGE XML или ALTO');
  const elements = iterElements(root);
  if (elements.filter((element) => local(element.tag) === 'Page').length !== 1) throw new TermError('XML-файл должен описывать ровно одну страницу');
  const lines = [];
  for (const element of elements) {
    if (local(element.tag) !== 'TextLine') continue;
    const variants = [];
    for (const child of element.children) {
      if (local(child.tag) !== 'TextEquiv') continue;
      for (const unicode of child.children) {
        if (local(unicode.tag) === 'Unicode' && unicode.text && pyStrip(unicode.text)) variants.push(unicode.text);
      }
    }
    if (!variants.length) { // ALTO: TextLine/String@CONTENT
      const words = element.children.filter((child) => ['String', 'HYP'].includes(local(child.tag))).map((child) => child.attrs.CONTENT ?? '');
      const joined = words.filter(Boolean).join(' ');
      if (pyStrip(joined)) variants.push(joined);
    }
    if (variants.length) lines.push(unique(variants));
  }
  return lines;
}

// Пары [нормализованный текст, исходная строка], включая склейку переноса.
// latin=true — латинский канал (для терминов латиницей), иначе кириллический.
export function searchable(lines, latin = false) {
  const norm = latin ? normalizeLatin : normalize;
  const out = [];
  for (const variants of lines) for (const raw of variants) if (raw) out.push([norm(raw), raw]);
  for (let index = 0; index + 1 < lines.length; index += 1) {
    for (const first of lines[index]) {
      if (!HYPHENS.some((hyphen) => pyStrip(first).endsWith(hyphen))) continue;
      for (const second of lines[index + 1]) {
        if (second) out.push([norm(first) + norm(second), `${pyStrip(first)} | ${pyStrip(second)}`]);
      }
    }
  }
  return out;
}

export function parseTerms(values) {
  const terms = [];
  const labels = new Set();
  const patternGroups = new Set();
  for (const value of values) {
    const variants = value.split('|').map((item) => pyStrip(item)).filter(Boolean);
    const cyrillicVariants = variants.filter((item) => !isLatinTerm(item));
    const latinVariants = variants.filter((item) => isLatinTerm(item));
    const patterns = [...new Set(cyrillicVariants.filter((item) => normalize(item).length >= 3).map((item) => stem(normalize(item))))].sort(compareStrings);
    const latinPatterns = [...new Set(latinVariants.filter((item) => normalizeLatin(item).length >= 3)
      .map((item) => stemLatin(normalizeLatin(item))))].sort(compareStrings);
    if (!patterns.length && !latinPatterns.length) throw new TermError(`слишком короткий термин: ${pyRepr(value)}`);
    const group = JSON.stringify([patterns, latinPatterns]);
    if (labels.has(variants[0]) || patternGroups.has(group)) throw new TermError(`повтор поискового термина: ${pyRepr(value)}`);
    labels.add(variants[0]);
    patternGroups.add(group);
    terms.push({ label: variants[0], patterns, latin_patterns: latinPatterns });
  }
  return terms;
}

// Ранг страницы: больше терминов, затем меньше суммарных правок.
export const score = (result) => [Object.keys(result.terms).length, -Object.values(result.terms).reduce((total, [distance]) => total + distance, 0)];

export function searchPage(page, lines, terms, maxEdits) {
  const result = { page, source_file: '', terms: {} };
  const channels = new Map([[false, searchable(lines)]]);
  if (terms.some((term) => term.latin_patterns?.length)) channels.set(true, searchable(lines, true));
  for (const term of terms) {
    let best = null;
    const candidates = [...term.patterns.map((p) => [p, false]), ...(term.latin_patterns ?? []).map((p) => [p, true])];
    for (const [pattern, latin] of candidates) {
      const texts = channels.get(latin);
      const limit = maxEdits === null || maxEdits === undefined ? defaultEdits(pattern) : maxEdits;
      for (const [normalized, raw] of texts) {
        if (pattern.length > normalized.length + limit) continue;
        let distance;
        if (normalized.includes(pattern)) distance = 0;
        else if (limit === 0) continue;
        else distance = substringDistance(pattern, normalized);
        if (distance <= limit && (best === null || distance < best[0])) best = [distance, raw];
        if (best !== null && best[0] === 0) break;
      }
      if (best !== null && best[0] === 0) break;
    }
    if (best !== null) result.terms[term.label] = best;
  }
  return result;
}

const isDirectory = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false;
const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
const identityKey = (file) => (process.platform === 'win32' ? resolvePath(file).toLowerCase() : resolvePath(file));

export function collect(paths) {
  const files = [];
  const errors = [];
  const emptyDirs = [];
  const seen = new Set();
  for (const rawPath of paths) {
    const file = path.normalize(rawPath);
    try {
      let candidates;
      if (isDirectory(file)) {
        candidates = fs.readdirSync(file).map((name) => path.join(file, name)).sort(compareStrings)
          .filter((candidate) => isFile(candidate) && SUFFIXES.has(path.extname(candidate).toLowerCase()));
        if (!candidates.length) emptyDirs.push(file);
      } else if (isFile(file) && SUFFIXES.has(path.extname(file).toLowerCase())) candidates = [file];
      else {
        errors.push(`${file}: файл отсутствует или формат не поддерживается`);
        continue;
      }
      for (const candidate of candidates) {
        const identity = identityKey(candidate);
        if (!seen.has(identity)) {
          files.push(candidate);
          seen.add(identity);
        }
      }
    } catch (error) {
      if (!error.code) throw error;
      errors.push(`${file}: ${error.message}`);
    }
  }
  if (files.length || errors.length) errors.push(...emptyDirs.map((file) => `${file}: в папке нет файлов распознавания (.xml, .json, .txt)`));
  return [files, errors];
}

// int() в Python: пробелы по краям, знак и подчёркивания между цифрами.
function integer(value) {
  if (!/^\s*[+-]?\d+(?:_\d+)*\s*$/.test(value)) throw new Error(`invalid int value: ${pyRepr(value)}`);
  return parseInt(value.replaceAll('_', ''), 10);
}

export async function main(argv, { stdout = (text) => process.stdout.write(text) } = {}) {
  const parser = new ArgumentParser({ description: 'Нечёткий поиск имён по машинному распознаванию серии сканов.' });
  parser.addArgument({ name: 'paths', nargs: '+', help: 'файлы или папки с распознанным текстом страниц' });
  parser.addArgument({ flag: '--term', action: 'append', required: true,
    help: 'поисковый термин; варианты через «|». Повторяйте для нескольких людей или слов записи' });
  parser.addArgument({ flag: '--min-terms', type: integer, default: 1, help: 'сколько разных терминов должно совпасть на странице' });
  parser.addArgument({ flag: '--max-edits', type: integer, help: 'допуск правок; по умолчанию 0 для основы до 4 букв, иначе длина // 4' });
  parser.addArgument({ flag: '--json-field', action: 'append', help: 'поле строки в JSON (можно несколько); по умолчанию text' });
  parser.addArgument({ flag: '--top', type: integer, default: 50, help: 'сколько страниц показать' });
  parser.addArgument({ flag: '--json', action: 'store_true', help: 'вывести результат в JSON' });
  const args = parser.parse(argv);
  let terms;
  try {
    terms = parseTerms(args.term);
  } catch (error) {
    if (!(error instanceof TermError)) throw error;
    parser.error(error.message);
  }
  if (args.min_terms < 1 || args.min_terms > terms.length) parser.error('--min-terms должен быть от 1 до числа разных терминов');
  if (args.max_edits !== null && args.max_edits < 0) parser.error('--max-edits должен быть неотрицательным');
  if (args.top < 0) parser.error('--top должен быть неотрицательным');
  const [files, inputErrors] = collect(args.paths);
  if (!files.length && !inputErrors.length) parser.error('не найдено файлов распознавания (.xml, .json, .txt)');
  const results = [];
  const empty = [];
  const failed = [];
  for (const file of files) {
    let lines;
    try {
      lines = readLines(file, args.json_field ?? ['text']);
    } catch (error) {
      if (error instanceof ParseError || error instanceof TermError || error instanceof SyntaxError || error instanceof TypeError || error.code) {
        failed.push(`${file}: ${error.message}`);
        continue;
      }
      throw error;
    }
    if (!lines.length) {
      empty.push(file);
      continue;
    }
    const result = searchPage(path.basename(file, path.extname(file)), lines, terms, args.max_edits);
    result.source_file = file;
    results.push(result);
  }
  const hits = results.filter((result) => Object.keys(result.terms).length >= args.min_terms);
  hits.sort((a, b) => {
    const [left, right] = [score(a), score(b)];
    return right[0] - left[0] || right[1] - left[1];
  });
  const summary = {
    pages_total: files.length, pages_with_text: results.length,
    files_with_text: results.map((result) => result.source_file), input_errors: inputErrors,
    pages_without_text: empty, pages_failed: failed, pages_matched: hits.length,
    matches_shown: Math.min(args.top, hits.length), min_terms: args.min_terms,
    terms: terms.map((term) => ({
      label: term.label, patterns: term.patterns, latin_patterns: term.latin_patterns,
      edit_limits: Object.fromEntries([...term.patterns, ...term.latin_patterns].map((pattern) => [pattern, args.max_edits === null ? defaultEdits(pattern) : args.max_edits])),
    })),
  };
  const status = failed.length || inputErrors.length ? 1 : 0;
  if (args.json) {
    summary.matches = hits.slice(0, args.top).map((result) => ({
      page: result.page, source_file: result.source_file,
      terms: Object.fromEntries(Object.entries(result.terms).map(([label, [distance, raw]]) => [label, { edits: distance, line: raw }])),
    }));
    stdout(dumps(summary, { indent: 2 }) + '\n');
    return status;
  }
  const lines = [`Страниц: ${files.length}, с текстом: ${results.length}, с совпадениями (≥${args.min_terms}): ${hits.length}`];
  if (empty.length) lines.push(`Без распознанного текста (${empty.length}): ${empty.slice(0, 20).join(', ')}${empty.length > 20 ? ' …' : ''}`);
  for (const line of [...inputErrors, ...failed]) lines.push(`Ошибка чтения: ${line}`);
  for (const result of hits.slice(0, args.top)) {
    const found = Object.entries(result.terms).map(([label, [distance, raw]]) => `${label} [${distance}] «${raw}»`).join('; ');
    lines.push(`${result.source_file}\t${Object.keys(result.terms).length}/${terms.length}\t${found}`);
  }
  lines.push('Найденные страницы проверьте по изображению. Отсутствие совпадений не доказывает отсутствия записи.');
  stdout(lines.join('\n') + '\n');
  return status;
}

runMain(import.meta.url, main);
