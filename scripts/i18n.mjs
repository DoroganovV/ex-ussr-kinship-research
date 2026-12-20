// Перевод сообщений скриптов. Английский текст — исходный и запасной.
//
// Язык берётся из KINSHIP_LANG, затем из переменных локали POSIX
// (LC_ALL, LC_MESSAGES, LANG), затем из языка системы (Intl). Язык поддержан,
// если рядом есть locales/<код>.json: он сопоставляет английскому сообщению
// перевод с теми же полями {name}. Сообщения только порта (mupdf вместо pypdfium2 и т. п.)
// лежат в locales/node-<код>.json, чтобы каталог канонического репозитория сливался без правок.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { decodeUtf8, isDict, pyStr, pyStrip } from './py_compat.mjs';

export const LOCALES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'locales');
export const OVERRIDE = 'KINSHIP_LANG';
export const DEFAULT = 'en';

// Имя локали вроде ru_RU.UTF-8 или uk-UA → код каталога.
export function supported(value) {
  const code = value.split(':')[0].split('.')[0].split('@')[0].replaceAll('-', '_').split('_')[0].toLowerCase();
  if (code !== DEFAULT && /^\p{L}+$/u.test(code) && fs.statSync(path.join(LOCALES, `${code}.json`), { throwIfNoEntry: false })?.isFile()) {
    return code;
  }
  return DEFAULT;
}

// Язык системы; консоли Windows редко задают LANG.
function systemLanguage() {
  if (process.platform !== 'win32') return null;
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || null;
  } catch {
    return null;
  }
}

export function language(environ = process.env, { system = systemLanguage } = {}) {
  const override = pyStrip(environ[OVERRIDE] ?? '');
  if (override) return supported(override);
  // Как в gettext, решает первая непустая переменная; C и POSIX означают английский.
  for (const name of ['LC_ALL', 'LC_MESSAGES', 'LANG']) {
    const value = pyStrip(environ[name] ?? '');
    if (value) return supported(value);
  }
  return supported(system() ?? DEFAULT);
}

const catalogs = new Map();

export function catalog(code) {
  if (code === DEFAULT) return {};
  if (!catalogs.has(code)) {
    const messages = {};
    for (const name of [`${code}.json`, `node-${code}.json`]) {
      try {
        const parsed = JSON.parse(decodeUtf8(fs.readFileSync(path.join(LOCALES, name))));
        if (isDict(parsed)) Object.assign(messages, parsed);
      } catch {
        // Нет каталога или он повреждён: остаётся английский текст.
      }
    }
    catalogs.set(code, messages);
  }
  return catalogs.get(code);
}

// str.format только с именованными полями, как в сообщениях навыка.
export function format(text, fields) {
  return text.replace(/\{\{|\}\}|\{([^{}]*)\}/g, (match, name) => {
    if (match === '{{') return '{';
    if (match === '}}') return '}';
    if (!Object.hasOwn(fields, name)) throw new Error(`KeyError: '${name}'`);
    return pyStr(fields[name]);
  });
}

// Перевести сообщение и заполнить его поля {name}.
export function tr(message, fields = null) {
  const messages = catalog(language());
  const text = Object.hasOwn(messages, message) && typeof messages[message] === 'string' ? messages[message] : message;
  return fields && Object.keys(fields).length ? format(text, fields) : text;
}
