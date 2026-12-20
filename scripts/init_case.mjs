#!/usr/bin/env node
// Создаёт переносимую папку дела из шаблонов навыка.
import fs from 'node:fs';
import path from 'node:path';

import { ArgumentParser, runMain } from './cli.mjs';
import { SKILL_ROOT, atomicBytes, isInside, resolvePath, timestamp } from './research_common.mjs';

const ASSET_FILES = {
  'case-intake.template.yaml': 'case-intake.yaml',
  'person-register.csv': 'person-register.csv',
  'artifact-register.csv': 'artifact-register.csv',
  'claims-register.csv': 'claims-register.csv',
  'relationship-register.csv': 'relationship-register.csv',
  'search-log.csv': 'search-log.csv',
  'final-report.template.md': 'final-report.md',
  'research-state.template.md': 'research-state.md',
};
const PHOTOS_README = 'photos-readme.template.md';

const quoteYaml = (value) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', ' ') + '"';
const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

const isLink = (file) => fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

// Скопировать файлы дела перед сбросом в новую папку init-backup-<время>/.
export function backupExisting(caseDir, names) {
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
  let backupDir = path.join(caseDir, `init-backup-${stamp}`);
  for (let suffix = 2; ; suffix += 1) {
    try {
      fs.mkdirSync(backupDir, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      backupDir = path.join(caseDir, `init-backup-${stamp}-${suffix}`);
    }
  }
  for (const name of names) {
    const target = path.join(backupDir, name);
    fs.copyFileSync(path.join(caseDir, name), target);
    const source = fs.statSync(path.join(caseDir, name));
    fs.utimesSync(target, source.atime, source.mtime);
    fs.chmodSync(target, 0o600);
  }
  return backupDir;
}

// Точка подмены для тестов (аналог patch.object(init_case, "backup_existing")).
export const hooks = { backupExisting };

function fail(message, code = 2) {
  process.stderr.write(message + '\n');
  return code;
}

export async function main(argv) {
  const parser = new ArgumentParser({ description: 'Создаёт структуру дела для исследования родственных связей.' });
  parser.addArgument({ flag: '--case-dir', required: true, help: 'Директория нового дела' });
  parser.addArgument({ flag: '--research-question', required: true, help: 'Главный исследовательский вопрос' });
  parser.addArgument({ flag: '--subject-label', default: '', help: 'Краткая метка основного человека' });
  parser.addArgument({ flag: '--force', action: 'store_true', help: 'Сбросить дело к пустым шаблонам: перезаписать анкету, реестры, отчёт и план. '
      + 'Прежние версии сохраняются в init-backup-<время>/; иные файлы не трогаются' });
  const args = parser.parse(argv);
  const assets = path.join(SKILL_ROOT, 'assets');
  const caseDir = resolvePath(args.case_dir);

  if (isInside(caseDir, resolvePath(SKILL_ROOT))) {
    return fail('Ошибка: храните дело вне папки навыка, например <репозиторий>/kinship-cases/my-case.');
  }
  const missing = Object.keys(ASSET_FILES).filter((name) => !isFile(path.join(assets, name)));
  if (missing.length) return fail('Ошибка: в skill отсутствуют шаблоны: ' + missing.join(', '));
  const stat = fs.statSync(caseDir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) return fail(`Ошибка: ${caseDir} существует и не является директорией.`);

  fs.mkdirSync(caseDir, { recursive: true, mode: 0o700 });
  // Сбрасываем только обычные файлы дела и никогда не пишем через ссылки в другое место.
  for (const name of Object.values(ASSET_FILES)) {
    const file = path.join(caseDir, name);
    if (isLink(file) || (fs.existsSync(file) && !isFile(file))) {
      return fail(`Ошибка: небезопасный целевой файл: ${file}`);
    }
  }
  const photos = path.join(caseDir, 'photos');
  const photosReadme = path.join(photos, 'README.md');
  const photosStat = fs.statSync(photos, { throwIfNoEntry: false });
  if (photosStat && !photosStat.isDirectory()) return fail('Ошибка: photos существует и не является директорией.');
  if ((isLink(photos) && !isFile(photosReadme)) || (isLink(photosReadme) && !fs.existsSync(photosReadme))) {
    return fail('Ошибка: не создавайте README фотографий через символическую ссылку.');
  }
  const conflicts = Object.values(ASSET_FILES).filter((name) => fs.existsSync(path.join(caseDir, name)));
  if (conflicts.length && !args.force) {
    return fail('Ошибка: целевые файлы уже существуют: ' + conflicts.join(', ')
      + '. Продолжайте работу с существующим делом. Для намеренного сброса шаблонов есть --force '
      + '(прежние версии сохранятся в init-backup-<время>/).');
  }
  if (conflicts.length) {
    let backupDir;
    try {
      backupDir = hooks.backupExisting(caseDir, conflicts);
    } catch (error) {
      return fail(`Ошибка: резервная копия не завершена; сброс отменён (${error.message}).`);
    }
    process.stdout.write(`Прежние версии сохранены: ${backupDir}\n`);
  }
  for (const [source, destination] of Object.entries(ASSET_FILES)) {
    atomicBytes(path.join(caseDir, destination), fs.readFileSync(path.join(assets, source)));
  }

  fs.mkdirSync(photos, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(photosReadme) && isFile(path.join(assets, PHOTOS_README))) {
    atomicBytes(photosReadme, fs.readFileSync(path.join(assets, PHOTOS_README)));
  }

  const intake = path.join(caseDir, 'case-intake.yaml');
  let text = fs.readFileSync(intake, 'utf8').replace(/\r\n?/g, '\n');
  const replacements = [
    ['case_id: ""', `case_id: ${quoteYaml(path.basename(caseDir))}`],
    ['created_at: ""', `created_at: ${quoteYaml(timestamp())}`],
    ['research_question: ""', `research_question: ${quoteYaml(args.research_question)}`],
    ['subject_label: ""', `subject_label: ${quoteYaml(args.subject_label)}`],
    ['    label: ""', `    label: ${quoteYaml(args.subject_label)}`],
  ];
  for (const [before, after] of replacements) {
    if (!text.includes(before)) return fail(`Ошибка: маркер шаблона не найден: ${before}`, 3);
    text = text.replace(before, () => after);
  }
  atomicBytes(intake, Buffer.from(text, 'utf8'));

  process.stdout.write(`Дело создано: ${caseDir}\n`);
  for (const name of Object.values(ASSET_FILES)) process.stdout.write(`- ${name}\n`);
  process.stdout.write('- photos/README.md\n');
  return 0;
}

runMain(import.meta.url, main);
