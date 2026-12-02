// Локальные контрольные точки и ограниченный HTTP только для чтения для помощников поиска.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { decodeUtf8, dumps, pyLstrip, urlsplit } from './py_compat.mjs';

export const SKILL_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export class SourceError extends Error {
  constructor(message, status = null) {
    super(message);
    this.status = status;
  }
}

export class HttpError extends Error {
  constructor(code, message, headers = {}) {
    super(message);
    this.code = code;
    this.headers = headers;
  }
}

export class NetworkError extends Error {}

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

export const readJson = (file) => JSON.parse(decodeUtf8(fs.readFileSync(expandUser(file)), { sig: true }));

export function atomicBytes(file, content) {
  const target = resolvePath(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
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
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
        response.on('error', (error) => reject(new NetworkError(error.message)));
      });
      outgoing.setTimeout(45000, () => outgoing.destroy(new Error('timeout')));
      outgoing.on('error', (error) => reject(new NetworkError(error.message)));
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
      if (response.status >= 200 && response.status < 300) return { read: () => response.body };
      const location = response.headers.location;
      if (![301, 302, 303, 307, 308].includes(response.status) || !location || redirects >= 10) {
        throw new HttpError(response.status, `HTTP ${response.status}`, response.headers);
      }
      const target = new URL(location, request.url).href;
      request = redirectRequest(request, response.status, target);
    }
  }
}

const sleep = (seconds) => new Promise((resolve) => { setTimeout(resolve, seconds * 1000); });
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
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const waited = (performance.now() - this.lastRequest) / 1000;
      await sleep(Math.max(0, this.interval - waited));
      this.lastRequest = performance.now();
      try {
        const response = await this.opener.open({ url, data, headers, method: data ? 'POST' : 'GET' });
        const content = decodeUtf8(response.read());
        if (CAPTCHA.test(content)) throw new SourceError('Источник показывает CAPTCHA; проверку проходит пользователь.', 403);
        if (!asJson) return content;
        if (pyLstrip(content).startsWith('<')) throw new SourceError('Вместо данных получена веб-страница; проверьте вход или CAPTCHA в браузере.', 403);
        try {
          return JSON.parse(content);
        } catch {
          throw new SourceError('Источник вернул не JSON: возможен вход, CAPTCHA или изменение API.');
        }
      } catch (error) {
        if (error instanceof HttpError) {
          if ([401, 403, 429].includes(error.code)) throw new SourceError(`HTTP ${error.code}: запросы остановлены; проверьте доступ или лимит.`, error.code);
          if (![500, 502, 503, 504].includes(error.code) || attempt === 2) throw new SourceError(`HTTP ${error.code}: источник недоступен.`, error.code);
          if (error.headers['retry-after']) throw new SourceError('Источник просит повторить запрос позже; состояние сохранено.', error.code);
        } else if (error instanceof NetworkError) {
          if (attempt === 2) throw new SourceError('Сетевая ошибка или ошибка TLS; проверьте доступ к источнику.');
        } else throw error;
      }
      await sleep(2 ** attempt);
    }
    throw new SourceError('Источник недоступен.');
  }
}
