// Локальные контрольные точки и ограниченный HTTP только для чтения для помощников поиска.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { decodeUtf8, dictReader, dumps, pyLstrip, pyStrip, urlsplit, writeCsv } from './py_compat.mjs';

export const SKILL_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Больший ответ — уже не страница поиска: остановиться, а не заполнять память.
export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
// Секунды; более долгую паузу, запрошенную источником, не ждать: состояние сохраняется.
export const MAX_RETRY_AFTER = 30;

export class SourceError extends Error {
  constructor(message, status = null, { retryable = false } = {}) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

// ValueError Python: небезопасный или слишком большой файл, ссылка вместо каталога.
export class PyValueError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValueError';
  }
}

// Имя исключения Python для ошибки Node (для сообщений вида «(PermissionError): …»).
export function pyExceptionName(error) {
  if (error instanceof PyValueError) return 'ValueError';
  if (error?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return 'UnicodeDecodeError';
  const names = { ENOENT: 'FileNotFoundError', EACCES: 'PermissionError', EPERM: 'PermissionError', ENOTDIR: 'NotADirectoryError',
    EISDIR: 'IsADirectoryError', EEXIST: 'FileExistsError', ELOOP: 'OSError' };
  if (error?.code && names[error.code]) return names[error.code];
  return error?.code ? 'OSError' : (error?.name ?? 'Error');
}

export class HttpError extends Error {
  constructor(code, message, headers = {}) {
    super(message);
    this.code = code;
    this.headers = headers;
  }
}

export class NetworkError extends Error {
  constructor(message, { certificate = false } = {}) {
    super(message);
    this.certificate = certificate;
  }
}

// Ошибки проверки сертификата: повтор не поможет, проверка TLS не отключается.
const CERTIFICATE_ERRORS = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'CERT_REJECTED',
  'CERT_SIGNATURE_FAILURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'HOSTNAME_MISMATCH', 'CERT_REVOKED', 'INVALID_CA']);
const networkError = (error) => new NetworkError(error.message, { certificate: CERTIFICATE_ERRORS.has(error.code) });

export const timestamp = (date = new Date()) => date.toISOString().replace(/\.\d{3}Z$/, '+00:00');

export function fingerprint(value) {
  const data = dumps(value, { sortKeys: true, separators: [',', ':'] });
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

export function expandUser(file) {
  const text = String(file);
  if (text === '~') return os.homedir();
  return text.startsWith('~/') || text.startsWith('~\\') ? path.join(os.homedir(), text.slice(2)) : text;
}

// Path.resolve(): символические ссылки раскрываются и у пути, которого ещё нет.
export function resolvePath(file) {
  const absolute = path.resolve(expandUser(file));
  const missing = [];
  let current = absolute;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

const pathKey = (file) => (process.platform === 'win32' ? file.toLowerCase() : file);
export const samePath = (left, right) => pathKey(left) === pathKey(right);

export function isInside(file, root) {
  const prefix = pathKey(root).endsWith(path.sep) ? pathKey(root) : pathKey(root) + path.sep;
  return samePath(file, root) || pathKey(file).startsWith(prefix);
}

// Текст ошибки ОС без кода и пути, как exc.strerror в Python.
export function strerror(error) {
  const match = /^[A-Z0-9_]+: ([^,]+)/.exec(error?.message ?? '');
  if (!match) return String(error?.message ?? error);
  const text = match[1];
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Позиция первого байта, на котором ломается разбор UTF-8 (UnicodeDecodeError.start).
export function utf8ErrorPosition(bytes) {
  let index = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (index < bytes.length) {
    const byte = bytes[index];
    let need = 0;
    let min = 0;
    if (byte < 0x80) { index += 1; continue; }
    if (byte >= 0xc2 && byte <= 0xdf) { need = 1; min = 0x80; } else if (byte >= 0xe0 && byte <= 0xef) { need = 2; min = 0x800; } else if (byte >= 0xf0 && byte <= 0xf4) { need = 3; min = 0x10000; } else return index;
    let code = byte & (0x3f >> need);
    for (let k = 1; k <= need; k += 1) {
      const next = bytes[index + k];
      if (next === undefined || (next & 0xc0) !== 0x80) return index;
      code = (code << 6) | (next & 0x3f);
    }
    if (code < min || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return index;
    index += need + 1;
  }
  return -1;
}

// Строка и столбец ошибки JSON.parse (1-based), как у json.JSONDecodeError.
export function jsonErrorPlace(error, text) {
  const lineColumn = /\(line (\d+) column (\d+)\)/.exec(error.message);
  if (lineColumn) return { line: Number(lineColumn[1]), column: Number(lineColumn[2]) };
  const position = /at position (\d+)/.exec(error.message);
  const offset = position ? Number(position[1]) : text.length;
  const before = text.slice(0, offset);
  const line = before.split('\n').length;
  return { line, column: offset - before.lastIndexOf('\n') };
}

export const jsonErrorReason = (error) => error.message.replace(/\s*(?:in JSON )?at position \d+.*$/s, '').replace(/^SyntaxError: /, '');

export const readJson = (file) => JSON.parse(decodeUtf8(fs.readFileSync(expandUser(file)), { sig: true }));

// resolve=false: путь проверен вызывающим (checkedDirectory), последний компонент не раскрывается.
export function atomicBytes(file, content, { resolve = true } = {}) {
  const target = resolve ? resolvePath(file) : path.resolve(expandUser(file));
  if (resolve) fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// В Node lstat сообщает о соединениях (junction) Windows как о символических ссылках.
export const isLinkStat = (info) => info.isSymbolicLink();

const lstatOrNull = (file) => fs.lstatSync(file, { throwIfNoEntry: false }) ?? null;

// Прочитать необязательный обычный файл (null, если его нет) или только ограниченное начало.
export function boundedFileBytes(file, maxBytes, { label = 'file', prefixOnly = false } = {}) {
  const before = lstatOrNull(file);
  if (!before) return null;
  if (isLinkStat(before) || !before.isFile()) throw new PyValueError(`${label} must be a regular file, not a link or special file`);
  if (!prefixOnly && before.size > maxBytes) throw new PyValueError(`${label} exceeds the ${maxBytes}-byte audit limit`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  let data;
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.ino !== before.ino || actual.dev !== before.dev) {
      throw new PyValueError(`${label} changed while opening; retry with a stable regular file`);
    }
    if (!prefixOnly && actual.size > maxBytes) throw new PyValueError(`${label} exceeds the ${maxBytes}-byte audit limit`);
    const limit = prefixOnly ? maxBytes : maxBytes + 1;
    const buffer = Buffer.alloc(Math.min(limit, Math.max(actual.size, 0) + 1));
    let filled = 0;
    while (filled < buffer.length) {
      const count = fs.readSync(fd, buffer, filled, buffer.length - filled, null);
      if (count === 0) break;
      filled += count;
    }
    data = buffer.subarray(0, filled);
  } finally {
    fs.closeSync(fd);
  }
  if (data.length > maxBytes) throw new PyValueError(`${label} exceeds the ${maxBytes}-byte audit limit`);
  return data;
}

export function boundedReportText(file, maxBytes) {
  const data = boundedFileBytes(file, maxBytes, { label: 'report' });
  return data === null ? null : decodeUtf8(data, { sig: true });
}

// Каталог вывода ниже дела или явно заданного родителя без ссылок и особых файлов.
// В Node нет openat: как в переносимой ветке Python, проверяются увиденные компоненты,
// но одновременная подмена родителя не блокируется — используйте доверенные папки.
export function checkedDirectory(directory, { caseRoots = [], create = false } = {}) {
  const requested = path.resolve(expandUser(directory));
  const own = lstatOrNull(requested);
  if (own && isLinkStat(own)) throw new PyValueError('output directory must not be a link or reparse point');
  let anchor = null;
  let parts = null;
  for (const root of caseRoots) {
    const relative = path.relative(path.resolve(root), requested);
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
      parts = relative ? relative.split(path.sep) : [];
      anchor = path.resolve(caseRoots.at(-1)); // Граница дела уже выбрана вызывающим.
      break;
    }
  }
  if (anchor === null) {
    anchor = path.dirname(requested);
    parts = [path.basename(requested)];
    while (!fs.existsSync(anchor)) {
      parts.unshift(path.basename(anchor));
      const parent = path.dirname(anchor);
      if (parent === anchor) break;
      anchor = parent;
    }
    anchor = resolvePath(anchor); // Явный вывод: родители выше этой границы доверенные.
  }
  const anchorInfo = lstatOrNull(anchor);
  if (!anchorInfo || isLinkStat(anchorInfo) || !anchorInfo.isDirectory()) throw new PyValueError('output parent must be an ordinary directory');
  let current = anchor;
  for (const part of parts) {
    current = path.join(current, part);
    if (create) {
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    const info = lstatOrNull(current);
    if (!info) throw Object.assign(new Error(`ENOENT: no such directory, ${current}`), { code: 'ENOENT' });
    if (isLinkStat(info) || !info.isDirectory()) throw new PyValueError('output directory components must not be links or special files');
  }
  return current;
}

export function checkPrivateOutput(file, { overwrite = false } = {}) {
  const info = lstatOrNull(file);
  if (info && (isLinkStat(info) || !info.isFile() || !overwrite)) {
    throw Object.assign(new Error(`existing output preserved: ${file}. Choose another path or explicit overwrite.`), { code: 'EEXIST' });
  }
}

// Запись в проверенном каталоге: последний компонент, возможно подменённый ссылкой, не раскрывается.
export function privateBytes(file, content, { overwrite = false } = {}) {
  checkPrivateOutput(file, { overwrite });
  if (overwrite) {
    atomicBytes(file, content, { resolve: false });
    return;
  }
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.closeSync(fd);
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* уже закрыт */ }
    fs.rmSync(file, { force: true });
    throw error;
  }
}

export function saveJson(file, value) {
  atomicBytes(file, Buffer.from(dumps(value, { indent: 2 }) + '\n', 'utf8'));
}

export function outputJson(value, file = null, write = (text) => process.stdout.write(text)) {
  if (file) saveJson(file, value);
  else write(dumps(value, { indent: 2 }) + '\n');
}

export function outsideSkill(file) {
  const resolved = resolvePath(file);
  if (isInside(resolved, resolvePath(SKILL_ROOT))) throw new SourceError('Храните результаты исследования вне папки навыка.');
  return resolved;
}

// Этот lock берут все, кто пишет реестры дела, чтобы два помощника не выдали один ID
// и не потеряли строки друг друга. Имя старше register_add и сохранено ради совместимости.
export const REGISTER_LOCK = '.register-search.lock';

export const registerLock = (kase, action) => stateLock(path.join(String(kase), REGISTER_LOCK), action);

// Исключает параллельную запись. Устаревший lock-файл удаляется только после ручной проверки.
export async function stateLock(file, action) {
  fs.mkdirSync(path.dirname(path.resolve(String(file))), { recursive: true });
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw new SourceError(`Состояние занято: ${file}. Проверьте процесс перед удалением lock-файла.`);
    throw error;
  }
  try {
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return await action();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

export function redirectRequest(request, code, newUrl) {
  const before = urlsplit(request.url);
  const after = urlsplit(newUrl);
  if (before.scheme !== after.scheme || before.netloc !== after.netloc) {
    throw new SourceError('Источник перенаправляет на другой адрес; проверьте вход в браузере.', code);
  }
  if ([301, 302, 303].includes(code) && request.method === 'POST') {
    throw new SourceError('Источник перенаправляет запрос; проверьте формат API и доступ.', code);
  }
  if (request.method !== 'GET') throw new HttpError(code, 'redirect', {});
  return { ...request, url: newUrl };
}

class DefaultOpener {
  constructor(ca) {
    this.ca = ca;
    this.cookies = new Map();
  }

  send(request) {
    return new Promise((resolve, reject) => {
      const url = new URL(request.url);
      const client = url.protocol === 'https:' ? https : http;
      const headers = { 'Accept-Encoding': 'identity', Connection: 'close', ...request.headers };
      if (this.cookies.size) headers.Cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
      if (request.data) headers['Content-Length'] = request.data.length;
      const outgoing = client.request(url, { method: request.method, headers, agent: false, ...(this.ca ? { ca: this.ca } : {}) }, (response) => {
        const chunks = [];
        let size = 0;
        const finish = () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) });
        response.on('data', (chunk) => {
          chunks.push(chunk);
          size += chunk.length;
          // Больше лимита не читать: ответ отвергается целиком.
          if (size > MAX_RESPONSE_BYTES) {
            response.removeAllListeners('end');
            finish();
            response.destroy();
          }
        });
        response.on('end', () => {
          const declared = Number(response.headers['content-length']);
          if (Number.isInteger(declared) && declared > size) reject(new NetworkError('incomplete read'));
          else finish();
        });
        response.on('aborted', () => reject(new NetworkError('incomplete read')));
        response.on('error', (error) => reject(networkError(error)));
      });
      outgoing.setTimeout(45000, () => outgoing.destroy(new Error('timeout')));
      outgoing.on('error', (error) => reject(networkError(error)));
      outgoing.end(request.data ?? undefined);
    });
  }

  remember(headers) {
    for (const line of headers['set-cookie'] ?? []) {
      const [pair, ...attributes] = line.split(';');
      const equals = pair.indexOf('=');
      if (equals < 1) continue;
      const name = pair.slice(0, equals).trim();
      const expired = attributes.some((item) => /^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(item));
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, pair.slice(equals + 1).trim());
    }
  }

  async open(first) {
    let request = first;
    for (let redirects = 0; ; redirects += 1) {
      const response = await this.send(request);
      this.remember(response.headers);
      if (response.status >= 200 && response.status < 300) return { status: response.status, read: () => response.body };
      const location = response.headers.location;
      if (![301, 302, 303, 307, 308].includes(response.status) || !location || redirects >= 10) {
        throw new HttpError(response.status, `HTTP ${response.status}`, response.headers);
      }
      const target = new URL(location, request.url).href;
      request = redirectRequest(request, response.status, target);
    }
  }
}

// Паузы клиента подменяются в тестах (как patch.object(common.time, 'sleep') в Python).
export const clientHooks = { sleep: (seconds) => new Promise((resolve) => { setTimeout(resolve, seconds * 1000); }) };
const sleep = (seconds) => clientHooks.sleep(seconds);
const CAPTCHA = /<(?:iframe|div|form)[^>]*(?:smartcaptcha|g-recaptcha|captcha-container)/i;

// Запросы остаются на одном источнике. Отказ в доступе и лимиты не повторяются.
export class SourceClient {
  constructor(base, { ca = null, interval = 0.4, referer = null } = {}) {
    this.base = base.replace(/\/+$/, '');
    this.referer = referer ?? this.base + '/';
    this.interval = interval;
    this.lastRequest = 0;
    this.opener = new DefaultOpener(ca);
  }

  async request(requestPath, body = null, asJson = true) {
    const url = this.base + requestPath;
    // Единственные POST в этих помощниках — поисковые запросы, а не изменение деревьев.
    const data = body === null ? null : Buffer.from(dumps(body, { separators: [',', ':'] }), 'utf8');
    const headers = {
      'User-Agent': 'ex-ussr-kinship-research/1.6 (source research)',
      Accept: asJson ? 'application/json' : 'text/html',
    };
    if (body !== null) Object.assign(headers, { 'Content-Type': 'application/json', Referer: this.referer, Origin: this.base });
    let waitedRetry = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const waited = (performance.now() - this.lastRequest) / 1000;
      await sleep(Math.max(0, this.interval - waited));
      this.lastRequest = performance.now();
      let raw;
      let responseStatus;
      try {
        const response = await this.opener.open({ url, data, headers, method: data ? 'POST' : 'GET' });
        responseStatus = response.status ?? 200;
        raw = response.read();
      } catch (error) {
        if (error instanceof HttpError) {
          if ([401, 403, 429].includes(error.code)) throw new SourceError(`HTTP ${error.code}: запросы остановлены; проверьте доступ или лимит.`, error.code);
          if (![500, 502, 503, 504].includes(error.code) || attempt === 2) throw new SourceError(`HTTP ${error.code}: источник недоступен.`, error.code);
          const retryAfter = pyStrip(String(error.headers?.['retry-after'] ?? ''));
          if (retryAfter) {
            const digits = retryAfter.replace(/^0+/, '') || '0';
            let delay = MAX_RETRY_AFTER + 1;
            if (/^[0-9]+$/.test(digits) && digits.length <= String(MAX_RETRY_AFTER).length) delay = Number(digits);
            if (waitedRetry || delay > MAX_RETRY_AFTER) throw new SourceError('Источник просит повторить запрос позже; состояние сохранено.', error.code);
            waitedRetry = true;
            await sleep(delay);
            continue;
          }
        } else if (error instanceof NetworkError) {
          if (error.certificate) throw new SourceError('Сертификат TLS источника не прошёл проверку; повтор не поможет, проверка TLS не отключается.');
          if (attempt === 2) throw new SourceError('Сетевая ошибка или ошибка TLS; проверьте доступ к источнику.');
        } else throw error;
        await sleep(2 ** attempt);
        continue;
      }
      try {
        return SourceClient.parse(raw, asJson);
      } catch (error) {
        if (!(error instanceof SourceError) || !error.retryable || responseStatus !== 200 || attempt === 2) throw error;
      }
      await sleep(2 ** attempt);
    }
    throw new SourceError('Источник недоступен.');
  }

  static parse(raw, asJson) {
    if (raw.length > MAX_RESPONSE_BYTES) {
      throw new SourceError(`Ответ источника больше ${MAX_RESPONSE_BYTES / (1024 * 1024)} МБ; запросы остановлены, проверьте формат API.`);
    }
    let content;
    try {
      content = decodeUtf8(raw);
    } catch {
      throw new SourceError('Ответ источника не в UTF-8; проверьте формат API.');
    }
    if (CAPTCHA.test(content)) throw new SourceError('Источник показывает CAPTCHA; проверку проходит пользователь.', 403);
    if (!asJson) return content;
    if (!pyStrip(content)) throw new SourceError('Источник вернул пустой ответ; проверьте доступ к источнику.', null, { retryable: true });
    if (pyLstrip(content).startsWith('<')) throw new SourceError('Вместо данных получена веб-страница; проверьте вход или CAPTCHA в браузере.', 403);
    try {
      return JSON.parse(content);
    } catch {
      throw new SourceError('Источник вернул не JSON: возможен вход, CAPTCHA или изменение API.');
    }
  }
}

export function readRegister(file, idField) {
  const name = path.basename(file);
  const info = lstatOrNull(file);
  if (!info || !info.isFile() || isLinkStat(info)) throw new SourceError(`Реестр ${name} должен быть обычным файлом в папке дела.`);
  let reader;
  try {
    reader = dictReader(decodeUtf8(fs.readFileSync(file), { sig: true }), { strict: true });
  } catch (error) {
    if (error.csvError) throw new SourceError(`Повреждена строка CSV: ${name}.`);
    throw error;
  }
  const fields = reader.fieldnames;
  if (!fields?.length || !fields.includes(idField) || new Set(fields).size !== fields.length
    || fields.some((field) => !field || field.includes('\0'))) {
    throw new SourceError(`Некорректный реестр ${name}.`);
  }
  if (reader.rows.some(({ row, extra }) => extra || Object.values(row).some((value) => value === null || value.includes('\0')))) {
    throw new SourceError(`Повреждена строка CSV: ${name}.`);
  }
  const rows = reader.rows.map(({ row }) => row);
  const ids = rows.map((row) => row[idField]);
  if (ids.some((value) => !value) || new Set(ids).size !== ids.length) throw new SourceError(`Пустые или повторные ID в ${name}.`);
  return [fields, rows];
}

// Первый физический перевод строки и метка UTF-8; для нового файла — LF.
export function registerFormat(file) {
  const head = boundedFileBytes(file, 64 * 1024, { label: 'register', prefixOnly: true }) ?? Buffer.alloc(0);
  const bom = head.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0);
  const ending = /\r\n|\n|\r/.exec(head.toString('latin1'));
  return [ending ? ending[0] : '\n', bom];
}

export function saveRegister(file, fields, rows) {
  const directory = checkedDirectory(path.dirname(file), { caseRoots: [path.dirname(file)] });
  const destination = path.join(directory, path.basename(file));
  const [lineEnd, bom] = registerFormat(destination);
  // Заменяется только конец записи; CR и LF внутри полей остаются в кавычках.
  const text = writeCsv(fields, rows, { lineTerminator: lineEnd });
  privateBytes(destination, Buffer.concat([bom, Buffer.from(text, 'utf8')]), { overwrite: true });
}

// Ширина номера берётся из реестра: в деле могут быть A-001…A-242 (3 знака),
// в шаблоне навыка — A-0001 (4 знака). Новый ID продолжает местную нумерацию.
export function nextId(rows, field, prefix) {
  const digits = rows.flatMap((row) => {
    const value = row[field];
    return value.startsWith(prefix) && /^[0-9]+$/.test(value.slice(prefix.length)) ? [value.slice(prefix.length)] : [];
  });
  const width = digits.length ? Math.max(...digits.map((value) => value.length)) : 4;
  return prefix + String(Math.max(0, ...digits.map((value) => parseInt(value, 10))) + 1).padStart(width, '0');
}
