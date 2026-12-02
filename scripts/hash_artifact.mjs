#!/usr/bin/env node
// Вычисляет SHA-256 и основные сведения о локальном артефакте.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ArgumentParser, runMain } from './cli.mjs';
import { dumps } from './py_compat.mjs';
import { resolvePath, timestamp } from './research_common.mjs';

export function sha256File(file) {
  const digest = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const size = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (size === 0) return digest.digest('hex');
      digest.update(buffer.subarray(0, size));
    }
  } finally {
    fs.closeSync(fd);
  }
}

export async function main(argv) {
  const parser = new ArgumentParser({ description: 'Вычисляет SHA-256 локального артефакта.' });
  parser.addArgument({ name: 'path', help: 'Путь к файлу' });
  parser.addArgument({ flag: '--json', action: 'store_true', help: 'Вывести JSON' });
  const args = parser.parse(argv);
  const file = resolvePath(args.path);
  if (!fs.existsSync(file)) {
    process.stderr.write(`Ошибка: файл не найден: ${file}\n`);
    return 2;
  }
  const stat = fs.statSync(file);
  if (!stat.isFile()) {
    process.stderr.write(`Ошибка: путь не является файлом: ${file}\n`);
    return 2;
  }
  const result = {
    path: file,
    filename: path.basename(file),
    size_bytes: stat.size,
    modified_at_utc: timestamp(new Date(Math.floor(stat.mtimeMs / 1000) * 1000)),
    sha256: sha256File(file),
  };
  if (args.json) process.stdout.write(dumps(result, { indent: 2 }) + '\n');
  else for (const [key, value] of Object.entries(result)) process.stdout.write(`${key}: ${value}\n`);
  return 0;
}

runMain(import.meta.url, main);
