#!/usr/bin/env node
// Поиск имён в сохранённых фрагментах свидетельств FamilySearch.
import { ArgumentParser, runMain } from './cli.mjs';
import fs from 'node:fs';

import { browserImport, loadJson } from './familysearch_browser.mjs';
import { gedcomxImport } from './familysearch_gedcomx.mjs';
import { tr } from './i18n.mjs';
import { get, isDict, pyStrip, truthy } from './py_compat.mjs';
import { PyRegexError, pyCompile } from './py_regex.mjs';
import { SourceError, outputJson, outsideSkill, resolvePath, samePath, strerror } from './research_common.mjs';

export { browserImport, gedcomxImport };

export function compilePatterns(rawConfig = null, surnames = [], beacons = []) {
  const config = truthy(rawConfig) ? rawConfig : {};
  if (!isDict(config) || Object.keys(config).some((key) => !['_comment', 'surnames', 'beacons'].includes(key))) {
    throw new SourceError(tr('unknown search configuration fields; allowed: _comment, surnames, beacons'));
  }
  const definitions = [];
  for (const [layer, extra] of [['surnames', surnames], ['beacons', beacons]]) {
    const values = get(config, layer, {});
    if (!isDict(values)) throw new SourceError(tr('{layer}: an object of label → expression is expected', { layer }));
    for (const [label, pattern] of Object.entries(values)) definitions.push([layer, label, pattern]);
    for (const pattern of extra) definitions.push([layer, pattern, pattern]);
  }
  const result = [];
  const labels = new Set();
  for (const [layer, label, pattern] of definitions) {
    if (typeof label !== 'string' || !pyStrip(label) || labels.has(label) || typeof pattern !== 'string' || !pattern) {
      throw new SourceError(tr('empty or repeated label, or invalid expression: {label}', { label }));
    }
    labels.add(label);
    try {
      result.push([layer, label, pyCompile(pattern, { ignoreCase: true })]);
    } catch (error) {
      if (!(error instanceof PyRegexError)) throw error;
      throw new SourceError(tr('invalid Python regex for label {label}: {reason}', { label, reason: error.message }));
    }
  }
  return result;
}

function parser() {
  const root = new ArgumentParser({ allowAbbrev: false, description: tr('FamilySearch: local search of names and text in saved index fragments.') });
  root.addSubparsers({ dest: 'command' });
  for (const [name, text] of [['browser-import', tr('analyze saved targeted index fragments')],
    ['gedcomx-import', tr('analyze records saved as GedcomX JSON, e.g. read through an MCP tool')]]) {
    const command = root.addParser(name, { allowAbbrev: false, help: text });
    command.addArgument({ name: 'files', nargs: '+' });
    command.addArgument({ flag: '--surnames', nargs: '+', default: [] });
    command.addArgument({ flag: '--beacons', nargs: '+', default: [] });
    command.addArgument({ flag: '--config' });
    command.addArgument({ flag: '--out', help: tr('JSON outside the skill folder; stdout by default') });
    if (name === 'gedcomx-import') command.addArgument({ flag: '--captured-at', help: tr('when the records were read, ISO 8601; empty by default') });
  }
  return root;
}

function run(args) {
  const target = args.out ? outsideSkill(args.out) : null;
  if (target !== null) {
    const inputs = [...args.files, ...(args.config ? [args.config] : [])];
    const targetExists = fs.existsSync(target);
    for (const value of inputs) {
      const source = resolvePath(value);
      const same = () => {
        const left = fs.statSync(target);
        const right = fs.statSync(source);
        return left.ino === right.ino && left.dev === right.dev;
      };
      if (samePath(target, source) || (targetExists && fs.existsSync(source) && same())) {
        throw new SourceError(tr('output must not replace a saved input or configuration file'));
      }
    }
  }
  const config = args.config ? loadJson(args.config)[1] : {};
  const patterns = compilePatterns(config, args.surnames, args.beacons);
  const result = args.command === 'gedcomx-import'
    ? gedcomxImport(args.files, patterns, args.captured_at)
    : browserImport(args.files, patterns);
  outputJson(result, target);
  return 0;
}

export async function main(argv) {
  const args = parser().parse(argv);
  try {
    return run(args);
  } catch (error) {
    if (error instanceof SourceError) process.stderr.write(tr('Error: {message}', { message: error.message }) + '\n');
    else if (error?.code && typeof error.code === 'string' && error.syscall) {
      // Запись --out; ошибки входных файлов приходят как SourceError.
      process.stderr.write(tr('Error: {file}: {reason}', { file: error.path ?? args.out, reason: strerror(error) }) + '\n');
    } else throw error;
    return 1;
  }
}

runMain(import.meta.url, main);
