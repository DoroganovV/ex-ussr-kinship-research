#!/usr/bin/env node
// Список тем охвата или выбранные чек-листы из source-strategy.md.
import fs from 'node:fs';
import path from 'node:path';

import { ArgumentParser, runMain } from './cli.mjs';
import { casefold, pyRepr, pyStrip, splitLines } from './py_compat.mjs';
import { SKILL_ROOT } from './research_common.mjs';

export const GUIDE = path.join(SKILL_ROOT, 'references', 'source-strategy.md');

// Сохраняет исходные указания, включая вложенные заголовки.
export function checklists(text) {
  const section = text.split(/(?=^## )/m).find((part) => part.startsWith('## 12. Coverage checklists'));
  if (!section) throw new Error('coverage section missing');
  const [intro, ...blocks] = section.split(/(?=^### )/m);
  if (blocks.length < 2 || !blocks[0].startsWith('### General checks\n')) {
    throw new Error('expected general checks followed by topic headings');
  }
  const topics = blocks.slice(1).map((block) => [splitLines(block)[0].slice(4), block]);
  return [intro + blocks[0], topics];
}

export function select(text, prefixes) {
  const [common, topics] = checklists(text);
  if (!prefixes.length) return topics.map(([title]) => title + '\n').join('');
  const selected = new Set();
  for (const prefix of prefixes) {
    const key = casefold(pyStrip(prefix));
    const matches = topics.filter(([title]) => key && casefold(title).startsWith(key)).map(([title]) => title);
    if (matches.length !== 1) throw new Error(`unknown or ambiguous prefix ${pyRepr(prefix)}. Run without arguments to list topics`);
    selected.add(matches[0]);
  }
  return common + topics.filter(([title]) => selected.has(title)).map(([, block]) => block).join('');
}

export async function main(argv, { stdout = (text) => process.stdout.write(text), guide = GUIDE } = {}) {
  const parser = new ArgumentParser({ description: 'List coverage topics or read selected checklists from source-strategy.md.' });
  parser.addArgument({ name: 'topics', nargs: '*', help: 'unique heading prefixes, e.g. parish revision' });
  const args = parser.parse(argv);
  let output;
  try {
    output = select(fs.readFileSync(guide, 'utf8'), args.topics);
  } catch (error) {
    parser.error(`${error.message}. Read source-strategy.md §12 directly`);
  }
  stdout(output);
  return 0;
}

runMain(import.meta.url, main);
