// Общие заготовки тестов: временные дела, запуск CLI и синтетические данные.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const SCRIPTS = path.join(ROOT, 'scripts');

export function tempDir(t) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kinship-test-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

export function runScript(script, args = [], options = {}) {
  return spawnSync(process.execPath, [path.join(SCRIPTS, script), ...args], { encoding: 'utf8', ...options });
}

export function initCase(directory, question = 'q') {
  const kase = path.join(directory, 'case');
  const result = runScript('init_case.mjs', ['--case-dir', kase, '--research-question', question]);
  if (result.status !== 0) throw new Error(result.stderr);
  return kase;
}

export function sampleFragment() {
  return {
    url: 'https://www.familysearch.org/en/search/record/results',
    captured_at: '2026-10-26T12:00:00Z',
    scope: { dgs: '000000001', description: 'one relevant result' },
    rows: [{
      url: 'https://www.familysearch.org/ark:/61903/1:1:TEST-ROW',
      name: 'Иван Иванов',
      text: 'Иван Иванов. Parent: Мария Петрова. Witness: Пётр Сидоров / Petr Sidorov.',
      people: [{ name: 'Иван Иванов', label: 'Primary' },
        { name: 'Мария Петрова', label: 'Parent' },
        { name: 'Пётр Сидоров / Petr Sidorov', label: 'Witness' }],
    }],
  };
}

export class FakeClient {
  constructor(handler) {
    this.handler = handler;
    this.calls = [];
  }

  async request(requestPath, body = null, asJson = true) {
    this.calls.push([requestPath, body, asJson]);
    return this.handler(requestPath, body, asJson);
  }
}

export function hit(number) {
  return {
    _index: 'gwar', _type: 'chelovek_donesenie', _id: String(number),
    _source: {
      last_name: 'Иванов', first_name: 'Пётр', birth_place: 'Условное село',
      documents_pages: { pages_id: [1000 + number] },
    },
  };
}

// Перехват вывода для main(argv, { stdout, stderr }).
export function captureIo() {
  const io = { out: '', err: '' };
  io.stdout = (text) => { io.out += text; };
  io.stderr = (text) => { io.err += text; };
  return io;
}
