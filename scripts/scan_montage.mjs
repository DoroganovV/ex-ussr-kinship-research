#!/usr/bin/env node
// Собирает из одинаково устроенных сканов ленты-обзоры одной графы.
//
// Из каждого кадра вырезается одна и та же область (например, графа родителей в метрической
// книге или строка домохозяина в подворной карточке), при необходимости поворачивается,
// усиливается по контрасту и подписывается номером кадра. Полосы складываются в ленты
// по N кадров, чтобы просматривать сотни кадров быстро, а кандидатов затем открывать
// в полном разрешении. Требует sharp (`npm install` в папке навыка).
import fs from 'node:fs';
import path from 'node:path';

import { ArgumentParser, runMain } from './cli.mjs';
import { compareStrings, dumps, roundHalfEven } from './py_compat.mjs';
import { expandUser } from './research_common.mjs';

const IMAGE_SUFFIXES = new Set(['.jpg', '.jpeg', '.png', '.tif', '.tiff']);
const LABEL_WIDTH = 70;

export function frameNumber(file) {
  const match = /(\d+)(?!.*\d)/.exec(path.parse(file).name);
  return match ? parseInt(match[1], 10) : null;
}

export function selectFrames(directory, first = null, last = null, skipped = null) {
  const frames = [];
  for (const name of fs.readdirSync(directory).sort(compareStrings)) {
    const file = path.join(directory, name);
    if (!fs.statSync(file).isFile() || !IMAGE_SUFFIXES.has(path.extname(name).toLowerCase())) continue;
    const number = frameNumber(file);
    if (number === null) {
      skipped?.push(file);
      continue;
    }
    if ((first !== null && number < first) || (last !== null && number > last)) continue;
    frames.push(file);
  }
  return frames.sort((a, b) => frameNumber(a) - frameNumber(b) || compareStrings(path.basename(a), path.basename(b)));
}

export function parseBox(value) {
  const parts = value.split(',').map((text) => {
    const number = text.trim() === '' ? NaN : Number(text);
    if (Number.isNaN(number)) throw new Error(`could not convert string to float: ${text}`);
    return number;
  });
  if (parts.length !== 4) throw new Error('нужно четыре доли через запятую: x0,y0,x1,y1');
  const [x0, y0, x1, y1] = parts;
  if (!(x0 >= 0 && x0 < x1 && x1 <= 1 && y0 >= 0 && y0 < y1 && y1 <= 1)) {
    throw new Error('доли должны быть в [0, 1], x0 < x1, y0 < y1');
  }
  return parts;
}

function crop(image, left, top, right, bottom) {
  const width = right - left;
  const height = bottom - top;
  const data = Buffer.alloc(width * height);
  for (let y = 0; y < height; y += 1) {
    image.data.copy(data, y * width, (top + y) * image.width + left, (top + y) * image.width + right);
  }
  return { data, width, height };
}

// Пропуски номеров в именах файлов, без выводов об архивных пропусках.
export function auditFrames(directory, first, last) {
  const unnumbered = [];
  const frames = selectFrames(directory, first, last, unnumbered);
  const byNumber = new Map();
  for (const file of frames) {
    const number = frameNumber(file);
    if (!byNumber.has(number)) byNumber.set(number, []);
    byNumber.get(number).push(path.basename(file));
  }
  const numbers = [...byNumber.keys()].sort((a, b) => a - b);
  const missing = [];
  let next = first;
  for (const number of numbers) {
    if (number > next) missing.push([next, number - 1]);
    next = number + 1;
  }
  if (next <= last) missing.push([next, last]);
  return {
    directory,
    requested_filename_numbers: [first, last],
    numbered_files: frames.length,
    missing_filename_number_ranges: missing,
    duplicate_filename_numbers: numbers.filter((number) => byNumber.get(number).length > 1)
      .map((number) => ({ number, filenames: byNumber.get(number) })),
    unnumbered_image_files: unnumbered.map((file) => path.basename(file)),
    limitation: 'Filename numbers only; no claim about archival pages, image contents or completeness.',
  };
}

// Положительный угол — против часовой стрелки, как у Image.rotate в Pillow.
function rotate(image, degrees) {
  const { data, width, height } = image;
  const turned = Math.abs(degrees) === 90;
  const result = { data: Buffer.alloc(data.length), width: turned ? height : width, height: turned ? width : height };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let target;
      if (degrees === 90) target = (width - 1 - x) * result.width + y;
      else if (degrees === -90) target = x * result.width + (height - 1 - y);
      else target = (height - 1 - y) * width + (width - 1 - x);
      result.data[target] = data[y * width + x];
    }
  }
  return result;
}

// ImageEnhance.Contrast: смешивание со средней яркостью изображения.
function enhanceContrast(image, factor) {
  let sum = 0;
  for (const value of image.data) sum += value;
  const mean = Math.floor(sum / image.data.length + 0.5);
  const data = Buffer.alloc(image.data.length);
  for (let index = 0; index < data.length; index += 1) {
    data[index] = Math.min(255, Math.max(0, Math.round(mean + factor * (image.data[index] - mean))));
  }
  return { ...image, data };
}

async function loadGrey(sharp, file) {
  const pipeline = sharp(fs.readFileSync(file), { failOn: 'error' }).rotate().removeAlpha().toColourspace('b-w');
  const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  return { data: firstChannel(data, info), width: info.width, height: info.height };
}

function firstChannel(data, info) {
  if (info.channels === 1) return data;
  const result = Buffer.alloc(info.width * info.height);
  for (let index = 0; index < result.length; index += 1) result[index] = data[index * info.channels];
  return result;
}

async function makeStrip(sharp, file, box, half, degrees, width, contrast) {
  let image = await loadGrey(sharp, file);
  if (half === 'right' || (half === 'auto' && image.width > image.height)) {
    image = crop(image, Math.floor(image.width / 2), 0, image.width, image.height);
  } else if (half === 'left') {
    image = crop(image, 0, 0, Math.floor(image.width / 2), image.height);
  }
  if (degrees) image = rotate(image, degrees);
  const [x0, y0, x1, y1] = box;
  const pixels = [Math.trunc(image.width * x0), Math.trunc(image.height * y0), Math.trunc(image.width * x1), Math.trunc(image.height * y1)];
  if (pixels[2] <= pixels[0] || pixels[3] <= pixels[1]) throw new Error(`область после округления пуста: ${path.basename(file)}`);
  let strip = crop(image, ...pixels);
  if (contrast !== 1) strip = enhanceContrast(strip, contrast);
  const height = Math.max(1, roundHalfEven((width * strip.height) / strip.width));
  const { data, info } = await sharp(strip.data, { raw: { width: strip.width, height: strip.height, channels: 1 } })
    .resize(width, height, { fit: 'fill', kernel: 'cubic' }).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
  return { data: firstChannel(data, info), width, height };
}

const DIGITS = ['01110 10001 10011 10101 11001 10001 01110', '00100 01100 00100 00100 00100 00100 01110',
  '01110 10001 00001 00010 00100 01000 11111', '11110 00001 00001 01110 00001 00001 11110',
  '00010 00110 01010 10010 11111 00010 00010', '11111 10000 11110 00001 00001 10001 01110',
  '00110 01000 10000 11110 10001 10001 01110', '11111 00001 00010 00100 01000 01000 01000',
  '01110 10001 10001 01110 10001 10001 01110', '01110 10001 10001 01111 00001 00010 01100']
  .map((glyph) => glyph.split(' '));

// Растровые цифры вместо шрифта: подпись кадра не зависит от установленных шрифтов.
function drawNumber(row, rowWidth, rowHeight, number) {
  let left = 4;
  for (const char of String(number)) {
    DIGITS[Number(char)].forEach((line, y) => {
      [...line].forEach((bit, x) => {
        if (bit !== '1') return;
        for (let dy = 0; dy < 2; dy += 1) {
          for (let dx = 0; dx < 2; dx += 1) {
            const px = left + x * 2 + dx;
            const py = 4 + y * 2 + dy;
            if (px < LABEL_WIDTH && py < rowHeight) row[py * rowWidth + px] = 0;
          }
        }
      });
    });
    left += 12;
  }
}

function defaultOpenSheet(target) {
  const fd = fs.openSync(target, 'wx');
  return { write: (data) => fs.writeFileSync(fd, data), close: () => fs.closeSync(fd) };
}

class MontageFailure extends Error {
  constructor(cause, nextFrame, failedSource) {
    super(cause.message);
    this.nextFrame = nextFrame;
    this.failedSource = failedSource;
  }
}

async function buildSheets(sharp, frames, options, outDir, onSheet, openSheet) {
  const { box, half, rotate: degrees, width, contrast, per_sheet: perSheet, prefix } = options;
  if (prefix.includes('/') || prefix.includes('\\')) throw new Error('--prefix должен быть префиксом имени, а не путём');
  const numbers = frames.map(frameNumber);
  if (new Set(numbers).size !== numbers.length) throw new Error('номера кадров повторяются; выберите серию с однозначными номерами');
  const chunks = [];
  for (let start = 0; start < frames.length; start += perSheet) chunks.push(frames.slice(start, start + perSheet));
  const pad = (file) => String(frameNumber(file)).padStart(4, '0');
  const targets = chunks.map((chunk) => path.join(outDir, `${prefix}${pad(chunk[0])}-${pad(chunk.at(-1))}.jpg`));
  for (const target of targets) {
    if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error(`файл уже существует, перезапись запрещена: ${target}`);
  }

  const sheetWidth = LABEL_WIDTH + width;
  const written = [];
  for (const [index, chunk] of chunks.entries()) {
    const target = targets[index];
    let current = null;
    try {
      const rows = [];
      for (current of chunk) {
        const strip = await makeStrip(sharp, current, box, half, degrees, width, contrast);
        // Место для цифр номера, даже если вырезка высотой в несколько пикселей.
        const rowHeight = Math.max(20, strip.height + 4);
        const row = Buffer.alloc(sheetWidth * rowHeight, 255);
        for (let y = 0; y < strip.height; y += 1) {
          strip.data.copy(row, y * sheetWidth + LABEL_WIDTH, y * width, (y + 1) * width);
        }
        drawNumber(row, sheetWidth, rowHeight, frameNumber(current));
        rows.push(row);
      }
      current = null;
      const sheet = Buffer.concat(rows);
      const jpeg = await sharp(sheet, { raw: { width: sheetWidth, height: sheet.length / sheetWidth, channels: 1 } })
        .jpeg({ quality: 82 }).toBuffer();
      const output = openSheet(target);
      try {
        try {
          output.write(jpeg);
        } finally {
          output.close();
        }
      } catch (error) {
        fs.rmSync(target, { force: true });
        throw error;
      }
    } catch (error) {
      throw new MontageFailure(error, frameNumber(chunk[0]), current);
    }
    written.push(target);
    onSheet(target);
  }
  return written;
}

function parseOptions(argv) {
  const parser = new ArgumentParser({ description: 'Собирает ленты-обзоры одной графы из серии сканов.' });
  const integer = (text) => {
    if (!/^\s*[+-]?\d+\s*$/.test(text)) throw new Error(`invalid int value: ${text}`);
    return parseInt(text, 10);
  };
  parser.addArgument({ name: 'directory', help: 'Папка с кадрами; номер кадра — последнее число в имени файла' });
  parser.addArgument({ flag: '--out', help: 'Папка для лент (создаётся при необходимости)' });
  parser.addArgument({ flag: '--box', type: parseBox, help: 'Область графы долями кадра после поворота: x0,y0,x1,y1' });
  parser.addArgument({ flag: '--audit-only', action: 'store_true', help: 'Audit filename numbers within explicit bounds without creating montage sheets' });
  parser.addArgument({ flag: '--first', type: integer, help: 'Первый номер кадра' });
  parser.addArgument({ flag: '--last', type: integer, help: 'Последний номер кадра' });
  parser.addArgument({ flag: '--half', choices: ['none', 'left', 'right', 'auto'], default: 'none', help: 'Половина разворота; auto берёт правую половину у альбомных кадров' });
  parser.addArgument({ flag: '--rotate', type: integer, choices: [0, 90, -90, 180], default: 0, help: 'Поворот перед вырезкой, градусы' });
  parser.addArgument({ flag: '--per-sheet', type: integer, default: 12, help: 'Кадров на ленту (по умолчанию 12)' });
  parser.addArgument({ flag: '--width', type: integer, default: 1000, help: 'Ширина полосы в пикселях' });
  parser.addArgument({ flag: '--contrast', type: Number, default: 1, help: 'Усиление контраста (1.0 — без изменений)' });
  parser.addArgument({ flag: '--prefix', default: 'strip-', help: 'Префикс имён лент' });
  return parser.parse(argv);
}

export async function main(argv, deps = {}) {
  const stdout = deps.stdout ?? ((text) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text) => process.stderr.write(text));
  const args = parseOptions(argv);
  const directory = expandUser(args.directory);
  if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    stderr(`Ошибка: папка не найдена: ${directory}\n`);
    return 2;
  }
  if (args.audit_only) {
    if (args.first == null || args.last == null || args.first < 0 || args.last < args.first) {
      stderr('Error: --audit-only requires nonnegative --first and --last in ascending order\n');
      return 2;
    }
    if (args.out != null || args.box != null) {
      stderr('Error: --out and --box cannot be used with --audit-only\n');
      return 2;
    }
    try {
      stdout(dumps(auditFrames(directory, args.first, args.last), { indent: 2 }) + '\n');
    } catch (error) {
      if (!error.code) throw error;
      stderr(`Ошибка: ${error.message}\n`);
      return 2;
    }
    return 0;
  }
  if (args.out == null || args.box == null) {
    stderr('Error: creating montage sheets requires --out and --box\n');
    return 2;
  }
  const sharp = (await import('sharp').catch(() => null))?.default;
  if (!sharp) {
    stderr('Ошибка: нужен sharp (npm install в папке навыка)\n');
    return 2;
  }
  sharp.cache(false);
  if (args.per_sheet < 1 || args.width < 50) {
    stderr('Ошибка: --per-sheet должно быть ≥ 1, --width ≥ 50\n');
    return 2;
  }
  const outDir = expandUser(args.out);
  let frames;
  let written;
  try {
    const skipped = [];
    frames = selectFrames(directory, args.first, args.last, skipped);
    for (const file of skipped) stderr(`Пропущено изображение без номера кадра: ${file}\n`);
    if (!frames.length) {
      stderr('Ошибка: в заданном диапазоне нет кадров\n');
      return 1;
    }
    fs.mkdirSync(outDir, { recursive: true });
    written = await buildSheets(sharp, frames, args, outDir, (target) => stdout(target + '\n'), deps.openSheet ?? defaultOpenSheet);
  } catch (error) {
    if (error instanceof MontageFailure) {
      const failed = error.failedSource ? `; исходный файл: ${error.failedSource}` : '';
      stderr(`Ошибка: ${error.message}${failed}. После устранения причины продолжите с --first ${error.nextFrame}\n`);
    } else stderr(`Ошибка: ${error.message}\n`);
    return 2;
  }
  stderr(`Кадров: ${frames.length}; лент: ${written.length}\n`);
  return 0;
}

runMain(import.meta.url, main);
