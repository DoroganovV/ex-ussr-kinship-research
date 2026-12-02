// Ленты-обзоры: выбор кадров по номерам, вырезка графы и разбиение на ленты.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { frameNumber, main, parseBox, selectFrames } from '../scripts/scan_montage.mjs';
import { captureIo, tempDir } from './helpers.mjs';

const sharp = (await import('sharp').catch(() => null))?.default ?? null;

test('test_frame_number_is_last_number_in_name', () => {
  assert.equal(frameNumber('-archive-d1764-0007.jpg'), 7);
  assert.equal(frameNumber('00000116.jpg'), 116);
  assert.equal(frameNumber('cover.jpg'), null);
});

test('test_range_filters_and_ignores_non_images', (t) => {
  const directory = tempDir(t);
  for (const name of ['0001.jpg', '0002.jpg', '0003.png', '0004.jpg', 'SHA256SUMS', 'notes.txt']) {
    fs.writeFileSync(path.join(directory, name), '');
  }
  assert.deepEqual(selectFrames(directory, 2, 3).map((file) => path.basename(file)), ['0002.jpg', '0003.png']);
});

test('test_box_validation', () => {
  assert.deepEqual(parseBox('0.1,0.2,0.5,0.6'), [0.1, 0.2, 0.5, 0.6]);
  for (const bad of ['0.5,0.2,0.1,0.6', '0,0,1', '0,0,1.5,1']) assert.throws(() => parseBox(bad));
});

async function solid(file, width, height, value = 255) {
  const raw = Buffer.alloc(width * height, value);
  await sharp(raw, { raw: { width, height, channels: 1 } }).jpeg().toFile(file);
}

async function makeFrames(folder, count, landscape) {
  const [width, height] = landscape ? [400, 200] : [200, 400];
  for (let index = 1; index <= count; index += 1) {
    const raw = Buffer.alloc(width * height, 255);
    for (let y = 20; y <= 40; y += 1) raw.fill(0, y * width + width - 60, y * width + width - 9);
    await sharp(raw, { raw: { width, height, channels: 1 } }).jpeg()
      .toFile(path.join(folder, String(index).padStart(4, '0') + '.jpg'));
  }
}

function folders(t) {
  const directory = tempDir(t);
  const src = path.join(directory, 'src');
  fs.mkdirSync(src);
  return { directory, src, out: path.join(directory, 'out') };
}

describe('Montage', { skip: sharp ? false : 'sharp не установлен' }, () => {
  test('test_sheets_are_split_and_labelled_by_frame_range', async (t) => {
    const { src, out } = folders(t);
    await makeFrames(src, 5, true);
    const code = await main([src, '--out', out, '--box', '0,0,1,0.5', '--half', 'auto', '--per-sheet', '2', '--width', '300'], captureIo());
    assert.equal(code, 0);
    assert.deepEqual(fs.readdirSync(out).sort(), ['strip-0001-0002.jpg', 'strip-0003-0004.jpg', 'strip-0005-0005.jpg']);
    assert.equal((await sharp(path.join(out, 'strip-0001-0002.jpg')).metadata()).width, 370);
  });

  test('test_output_reports_completed_sheets_and_skipped_images', async (t) => {
    const { src, out } = folders(t);
    await makeFrames(src, 3, true);
    fs.unlinkSync(path.join(src, '0002.jpg'));
    await solid(path.join(src, 'cover.jpg'), 10, 10, 0);
    const io = captureIo();
    const code = await main([src, '--out', out, '--box', '0,0,1,0.5', '--half', 'auto', '--rotate', '90', '--per-sheet', '2'], io);
    assert.equal(code, 0);
    assert.ok(io.out.includes('strip-0001-0003.jpg'));
    assert.ok(io.err.includes('cover.jpg'));
    assert.equal(io.out.trimEnd().split('\n').length, 1);
    assert.ok(!io.err.includes('strip-0001-0003.jpg'));
    assert.ok(!io.err.includes('0001.jpg'));
  });

  test('test_failure_reports_completed_sheets_and_safe_restart', async (t) => {
    const { src, out } = folders(t);
    await makeFrames(src, 4, false);
    fs.writeFileSync(path.join(src, '0004.jpg'), 'not an image');
    const args = [src, '--out', out, '--box', '0,0,1,1', '--per-sheet', '2'];
    const io = captureIo();
    assert.equal(await main(args, io), 2);
    assert.ok(io.out.includes('strip-0001-0002.jpg'));
    assert.ok(io.err.includes('--first 3'), io.err);
    assert.ok(io.err.includes('0004.jpg'));
    assert.ok(!io.out.includes('0003.jpg'));
    await solid(path.join(src, '0004.jpg'), 200, 400, 0);
    assert.equal(await main([...args, '--first', '3'], captureIo()), 0);
    assert.ok(fs.existsSync(path.join(out, 'strip-0003-0004.jpg')));
  });

  test('test_close_failure_removes_partial_sheet_and_allows_retry', async (t) => {
    const { src, out } = folders(t);
    await makeFrames(src, 1, false);
    const openSheet = (target) => {
      const fd = fs.openSync(target, 'wx');
      return {
        write: (data) => fs.writeSync(fd, data),
        close: () => { fs.closeSync(fd); throw new Error('simulated close failure'); },
      };
    };
    const args = [src, '--out', out, '--box', '0,0,1,1'];
    const io = captureIo();
    assert.equal(await main(args, { ...io, stderr: io.stderr, stdout: io.stdout, openSheet }), 2);
    assert.ok(io.err.includes('--first 1'));
    assert.ok(!fs.existsSync(path.join(out, 'strip-0001-0001.jpg')));
    assert.equal(await main([...args, '--first', '1'], captureIo()), 0);
  });

  test('test_empty_range_is_an_error', async (t) => {
    const src = tempDir(t);
    await makeFrames(src, 2, false);
    assert.equal(await main([src, '--out', path.join(src, 'o'), '--box', '0,0,1,1', '--first', '9'], captureIo()), 1);
  });

  test('test_existing_output_prevents_all_writes', async (t) => {
    const { src, out } = folders(t);
    fs.mkdirSync(out);
    await makeFrames(src, 3, true);
    const existing = path.join(out, 'strip-0003-0003.jpg');
    fs.writeFileSync(existing, 'preserve existing output');
    assert.equal(await main([src, '--out', out, '--box', '0,0,1,1', '--per-sheet', '2'], captureIo()), 2);
    assert.deepEqual(fs.readdirSync(out), ['strip-0003-0003.jpg']);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'preserve existing output');
  });

  test('test_source_image_cannot_be_overwritten', async (t) => {
    const src = tempDir(t);
    const original = path.join(src, '0001-0001.jpg');
    await solid(original, 200, 100, 127);
    const before = fs.readFileSync(original);
    assert.equal(await main([src, '--out', src, '--box', '0,0,1,1', '--prefix', ''], captureIo()), 2);
    assert.deepEqual(fs.readFileSync(original), before);
  });

  test('test_duplicate_frame_numbers_do_not_replace_sheets', async (t) => {
    const { src, out } = folders(t);
    await makeFrames(src, 1, true);
    fs.copyFileSync(path.join(src, '0001.jpg'), path.join(src, 'copy-0001.jpg'));
    assert.equal(await main([src, '--out', out, '--box', '0,0,1,1', '--per-sheet', '1'], captureIo()), 2);
    assert.deepEqual(fs.readdirSync(out), []);
  });

  test('test_crop_rounding_to_empty_pixels_is_reported', async (t) => {
    const { src, out } = folders(t);
    await makeFrames(src, 1, true);
    const io = captureIo();
    assert.equal(await main([src, '--out', out, '--box', '0,0,0.001,0.5'], io), 2);
    assert.ok(io.err.includes('после округления пуста'));
    assert.deepEqual(fs.readdirSync(out), []);
  });

  test('test_prefix_cannot_escape_output_directory', async (t) => {
    const { directory, src, out } = folders(t);
    await makeFrames(src, 1, true);
    assert.equal(await main([src, '--out', out, '--box', '0,0,1,1', '--prefix', '../escape-'], captureIo()), 2);
    assert.ok(!fs.existsSync(path.join(directory, 'escape-0001-0001.jpg')));
  });

  // Поворот Pillow — против часовой стрелки; проверяем, что порт не перевернул графу.
  test('node_rotate_is_counterclockwise_and_box_applies_after_rotation', async (t) => {
    const { src, out } = folders(t);
    const [width, height] = [100, 200];
    const raw = Buffer.alloc(width * height, 255);
    for (let y = 0; y < 100; y += 1) raw.fill(0, y * width, (y + 1) * width);
    await sharp(raw, { raw: { width, height, channels: 1 } }).png().toFile(path.join(src, '0001.png'));
    // Чёрная верхняя половина после поворота на 90° против часовой уходит влево.
    assert.equal(await main([src, '--out', out, '--box', '0,0,0.5,1', '--rotate', '90', '--width', '100'], captureIo()), 0);
    const { data, info } = await sharp(path.join(out, 'strip-0001-0001.jpg')).greyscale().raw().toBuffer({ resolveWithObject: true });
    assert.ok(data[Math.floor(info.height / 2) * info.width + 120] < 40);
  });
});
