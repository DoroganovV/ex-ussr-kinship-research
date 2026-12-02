#!/usr/bin/env node
// Поиск имён в сохранённых фрагментах свидетельств FamilySearch.
import { ArgumentParser, runMain } from './cli.mjs';
import { browserImport } from './familysearch_browser.mjs';
import { get, isDict, pyStrip, truthy } from './py_compat.mjs';
import { PyRegexError, pyCompile } from './py_regex.mjs';
import { SourceError, outputJson, outsideSkill, readJson } from './research_common.mjs';

export { browserImport };

export function compilePatterns(rawConfig = null, surnames = [], beacons = []) {
  const config = truthy(rawConfig) ? rawConfig : {};
  if (!isDict(config) || Object.keys(config).some((key) => !['_comment', 'surnames', 'beacons'].includes(key))) {
    throw new SourceError('Неизвестные поля конфигурации поиска.');
  }
  const definitions = [];
  for (const [layer, extra] of [['surnames', surnames], ['beacons', beacons]]) {
    const values = get(config, layer, {});
    if (!isDict(values)) throw new SourceError(`${layer}: ожидается объект метка → выражение.`);
    for (const [label, pattern] of Object.entries(values)) definitions.push([layer, label, pattern]);
    for (const pattern of extra) definitions.push([layer, pattern, pattern]);
  }
  const result = [];
  const labels = new Set();
  for (const [layer, label, pattern] of definitions) {
    if (typeof label !== 'string' || !pyStrip(label) || labels.has(label) || typeof pattern !== 'string' || !pattern) {
      throw new SourceError('Пустая/повторная метка или некорректное выражение.');
    }
    labels.add(label);
    try {
      result.push([layer, label, pyCompile(pattern, { ignoreCase: true })]);
    } catch (error) {
      if (!(error instanceof PyRegexError)) throw error;
      throw new SourceError(`Некорректное регулярное выражение (синтаксис Python re) для метки ${label}.`);
    }
  }
  return result;
}

function parser() {
  const root = new ArgumentParser({ allowAbbrev: false, description: 'FamilySearch: локальный поиск по именам и тексту сохранённых фрагментов индекса.' });
  root.addSubparsers({ dest: 'command' });
  const browser = root.addParser('browser-import', { allowAbbrev: false, help: 'Разобрать сохранённые точечные фрагменты индекса' });
  browser.addArgument({ name: 'files', nargs: '+' });
  browser.addArgument({ flag: '--surnames', nargs: '+', default: [] });
  browser.addArgument({ flag: '--beacons', nargs: '+', default: [] });
  browser.addArgument({ flag: '--config' });
  browser.addArgument({ flag: '--out', help: 'JSON вне папки навыка; по умолчанию stdout' });
  return root;
}

export async function main(argv) {
  const args = parser().parse(argv);
  try {
    if (args.out) outsideSkill(args.out);
    const config = args.config ? readJson(args.config) : {};
    const patterns = compilePatterns(config, args.surnames, args.beacons);
    outputJson(browserImport(args.files, patterns), args.out);
    return 0;
  } catch (error) {
    const message = error instanceof SourceError ? error.message : 'Некорректный входной файл или ошибка локального чтения/записи.';
    process.stderr.write('Ошибка: ' + message + '\n');
    return 1;
  }
}

runMain(import.meta.url, main);
