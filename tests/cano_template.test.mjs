// Проверка редактируемого шаблона архивного запроса без сторонних зависимостей.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';

import { iterElements, parseXml } from '../scripts/xml_lite.mjs';
import { ROOT } from './helpers.mjs';

const TEMPLATE = path.join(ROOT, 'assets', 'cano-vital-record-request.template.docx');

function readZip(file) {
  const data = fs.readFileSync(file);
  let end = data.length - 22;
  while (data.readUInt32LE(end) !== 0x06054b50) end -= 1;
  const entries = new Map();
  let offset = data.readUInt32LE(end + 16);
  for (let index = 0; index < data.readUInt16LE(end + 10); index += 1) {
    const method = data.readUInt16LE(offset + 10);
    const size = data.readUInt32LE(offset + 20);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const local = data.readUInt32LE(offset + 42);
    const name = data.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    const body = data.subarray(start, start + size);
    entries.set(name, method === 0 ? body : zlib.inflateRawSync(body));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

test('test_sections_and_filling', () => {
  const archive = readZip(TEMPLATE);
  const document = parseXml(archive.get('word/document.xml').toString('utf8'));
  assert.ok(!archive.has('word/comments.xml'));
  assert.ok(!archive.has('word/people.xml'));
  const core = archive.get('docProps/core.xml').toString('utf8');
  const nodesOf = (paragraph) => iterElements(paragraph).filter((node) => node.tag === 'w:t');
  const paragraphTexts = () => iterElements(document).filter((node) => node.tag === 'w:p')
    .map((p) => nodesOf(p).map((node) => node.text).join(''));
  const paragraphs = paragraphTexts();
  const text = paragraphs.join('\n');
  const required = ['ФИО или организация:', 'Ваш e-mail:', 'Вид акта', 'ФИО лица,', 'Место совершения акта:', 'Дата совершения акта:', 'Вероисповедание:', 'Наименование церкви:', 'Орган, зарегистрировавший акт:', 'Дата, номер регистрации акта:', 'Текст запроса:', 'Прошлые обращения:', 'Результат услуги прошу предоставить'];
  const positions = required.map((item) => text.indexOf(item));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  const methods = paragraphs.filter((p) => p.startsWith('в виде ') && p.includes('документа'));
  assert.equal(methods.length, 4);
  assert.ok(methods.some((p) => p.includes('Портала госуслуг')));
  for (const placeholder of ['[вид акта]', '[ФИО лица]', '[место события]', '[дата или диапазон]', '[вероисповедание]', '[наименование церкви]']) {
    assert.ok(text.includes(placeholder), placeholder);
  }
  const values = { '[вид акта]': 'рождение', '[ФИО лица]': 'Иванов Иван Иванович', '[место события]': 'село Примерное', '[дата или диапазон]': '1900–1902', '[вероисповедание]': 'православие', '[наименование церкви]': 'церковь села Примерного' };
  for (const node of nodesOf(document)) {
    if (Object.hasOwn(values, node.text)) node.text = values[node.text];
  }
  const filled = paragraphTexts().join('\n');
  assert.ok(Object.values(values).every((value) => filled.includes(value)));
  assert.ok(Object.keys(values).every((key) => !filled.includes(key)));
  assert.ok(methods.every((method) => filled.includes(method)));
  assert.ok(text.includes('обработку моих персональных данных'));
  assert.ok(core.includes('<dc:creator></dc:creator>'));
  assert.ok(core.includes('<cp:lastModifiedBy></cp:lastModifiedBy>'));
});
