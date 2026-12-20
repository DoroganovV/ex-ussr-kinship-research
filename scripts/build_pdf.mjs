#!/usr/bin/env node
// Собирает читаемый PDF-отчёт из HTML через безголовый Chrome/Chromium.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ArgumentParser, runMain } from './cli.mjs';
import { scanHtml } from './html_scan.mjs';
import { tr } from './i18n.mjs';
import { decodeUtf8, escapeHtml, pyStrip, sortedStrings, universalNewlines, unquote, urlsplit } from './py_compat.mjs';
import { expandUser, resolvePath, samePath } from './research_common.mjs';

const PLACEHOLDER = /<[^<>\n]+>/;
const PLACEHOLDERS = /<[^<>\n]+>/g;

const CHROME_NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome', 'msedge', 'microsoft-edge'];
const CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

const STATIC_TAGS = new Set(('html head body title meta style a abbr address area article aside b bdi bdo '
  + 'blockquote br caption cite code col colgroup data dd del details dfn div dl dt '
  + 'em figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img ins kbd '
  + 'li main map mark menu nav ol p pre q rp rt ruby s samp section small span '
  + 'strong sub summary sup table tbody td th thead time tr u ul var wbr').split(' '));
const ACTIVE_TAGS = new Set(['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'portal', 'fencedframe', 'form', 'input', 'button', 'select', 'textarea', 'base', 'link']);
const ACTIVE_ATTRIBUTES = new Set(['srcdoc', 'ping', 'action', 'formaction', 'srcset']);
const SKIPPED_TEXT = new Set(['style', 'script']);
const PRINT_CSP = "default-src 'none'; script-src 'none'; connect-src 'none'; "
  + "frame-src 'none'; object-src 'none'; media-src 'none'; "
  + "img-src file: data:; font-src file: data:; style-src 'unsafe-inline'; "
  + "base-uri file:; form-action 'none'";

function checkLink(value, problems) {
  let target;
  try {
    target = urlsplit(value.replace(/[\x00-\x20\x7f]/g, ''));
  } catch {
    problems.push(tr('malformed link: {link}', { link: value }));
    return;
  }
  if (!['', 'http', 'https', 'mailto', 'file'].includes(target.scheme)) problems.push(tr('unsafe link scheme: {link}', { link: value }));
  else if ((!target.scheme || target.scheme === 'file') && !['', 'localhost'].includes(target.netloc)) {
    problems.push(tr('network file links are not allowed: {link}', { link: value }));
  }
}

// Собирает текст и изображения, отклоняя активный HTML и незаполненные плейсхолдеры.
function collectVisible(source) {
  const chunks = [];
  const images = [];
  const problems = [];
  let skip = 0;
  scanHtml(source, {
    start(tag, attrs, raw) {
      if (ACTIVE_TAGS.has(tag)) problems.push(tr('active or external HTML is not allowed: <{tag}>', { tag }));
      else if (!STATIC_TAGS.has(tag)) problems.push(tr('unfilled placeholder or unsupported tag: {tag}', { tag: raw }));
      const attributes = new Map(attrs);
      if (tag === 'meta' && pyStrip(attributes.get('http-equiv') ?? '').toLowerCase() === 'refresh') {
        problems.push(tr('automatic meta refresh redirect is not allowed'));
      }
      for (const [key, value] of attrs) {
        if (key.startsWith('on') || ACTIVE_ATTRIBUTES.has(key)) problems.push(tr('active or unsupported attribute is not allowed: {name}', { name: key }));
        if (value && PLACEHOLDER.test(value)) problems.push(tr('unfilled placeholder in attribute {name}: {value}', { name: key, value }));
        if (key === 'href' && (tag === 'a' || tag === 'area') && value) checkLink(value, problems);
      }
      if (SKIPPED_TEXT.has(tag)) skip += 1;
      if (tag === 'img') images.push(attributes.get('src') ?? '');
    },
    end(tag) {
      if (SKIPPED_TEXT.has(tag) && skip) skip -= 1;
    },
    data(text) {
      if (!skip) chunks.push(text);
    },
  });
  return { chunks, images, problems };
}

function imagePath(target) {
  if (!target.scheme) return unquote(target.path);
  return fileURLToPath(new URL('file://' + target.path));
}

export function inspectHtml(source, htmlPath) {
  const { chunks, images, problems: found } = collectVisible(source);
  const text = chunks.join('').replace(/[\s\x1c-\x1f\x85]+/g, ' ');
  const problems = [...found];
  const placeholders = sortedStrings(new Set(text.match(PLACEHOLDERS) ?? []));
  if (placeholders.length) problems.push(tr('unfilled placeholder <…>: {placeholders}', { placeholders: placeholders.slice(0, 10).join(', ') }));
  const missing = [];
  for (const src of images) {
    if (!src || src.includes('<')) {
      missing.push(src || tr('<empty src>'));
      continue;
    }
    let target;
    try {
      target = urlsplit(src);
    } catch {
      problems.push(tr('malformed image path: {src}', { src }));
      continue;
    }
    if (target.scheme === 'data' && src.toLowerCase().startsWith('data:image/')) continue;
    if (!['', 'file'].includes(target.scheme) || !['', 'localhost'].includes(target.netloc)) {
      problems.push(tr('image must be a local file or data:image: {src}', { src }));
      continue;
    }
    const file = path.resolve(path.dirname(htmlPath), imagePath(target));
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) missing.push(src);
  }
  return [problems, missing];
}

const readHtml = (file) => universalNewlines(decodeUtf8(fs.readFileSync(file)));

function which(name) {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE').split(';') : [''];
  for (const folder of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const extension of extensions) {
      const candidate = path.join(folder, name + extension);
      if (folder && fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    }
  }
  return null;
}

export function findChrome(explicit) {
  for (const candidate of [explicit, process.env.CHROME_PATH]) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  for (const name of CHROME_NAMES) {
    const found = which(name);
    if (found) return found;
  }
  return CHROME_PATHS.find((candidate) => fs.existsSync(candidate)) ?? null;
}

const countPages = (file) => (fs.readFileSync(file).toString('latin1').match(/\/Type\s*\/Page(?![A-Za-z0-9_])/g) ?? []).length;

function isPrintedPdf(file) {
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  const data = fs.readFileSync(file).toString('latin1');
  return data.startsWith('%PDF-') && data.trimEnd().endsWith('%%EOF') && countPages(file) > 0;
}

function printPdf(chrome, rawHtml, rawOut) {
  const htmlPath = resolvePath(rawHtml);
  const outPath = resolvePath(rawOut);
  if (samePath(htmlPath, outPath)) {
    process.stderr.write(tr('Error: the source HTML and the output PDF must be different files.') + '\n');
    return 2;
  }
  const source = readHtml(htmlPath);
  const [problems, missing] = inspectHtml(source, htmlPath);
  if (problems.length || missing.length) {
    process.stderr.write(tr('Error: the HTML failed the pre-print check: {problems}', { problems: [...problems, ...missing].join('; ') }) + '\n');
    return 1;
  }
  // Первая политика действует до разбора отчёта. Доверенная локальная база сохраняет
  // относительные пути изображений, пока печатается временная копия.
  const base = pathToFileURL(path.dirname(htmlPath) + path.sep).href;
  const printable = `<!doctype html>\n<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${escapeHtml(PRINT_CSP)}">\n`
    + `<base href="${escapeHtml(base)}">\n${source}`;
  // Временная папка на файловой системе результата: неудачная печать не трогает старый отчёт.
  const stage = fs.mkdtempSync(path.join(path.dirname(outPath), '.kinship-pdf-'));
  try {
    const stagedHtml = path.join(stage, 'report.html');
    const stagedPdf = path.join(stage, 'report.pdf');
    fs.writeFileSync(stagedHtml, printable, 'utf8');
    const flags = ['--disable-gpu', '--disable-background-networking', '--disable-extensions', '--disable-sync',
      '--host-resolver-rules=MAP * ~NOTFOUND', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${path.join(stage, 'profile')}`, '--no-pdf-header-footer', `--print-to-pdf=${stagedPdf}`,
      pathToFileURL(stagedHtml).href];
    let diagnostics = '';
    for (const headless of ['--headless=new', '--headless']) {
      fs.rmSync(stagedPdf, { force: true });
      const result = spawnSync(chrome, [headless, ...flags], { timeout: 180000, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (result.error) {
        diagnostics = result.error.message;
        continue;
      }
      diagnostics = (result.stderr ?? '').slice(-2000);
      if (result.status === 0 && isPrintedPdf(stagedPdf)) {
        fs.renameSync(stagedPdf, outPath);
        return 0;
      }
    }
    process.stderr.write(diagnostics);
    return 3;
  } finally {
    // Браузер на Windows отпускает профиль с задержкой.
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function renderPng(pdfPath, pngDir) {
  const mupdf = await import('mupdf').catch(() => null);
  if (!mupdf) {
    process.stdout.write(tr("mupdf is not installed, so pages were not rendered. Review the PDF another way (the agent's built-in PDF viewer, pdftoppm, the system viewer).") + '\n');
    return;
  }
  fs.mkdirSync(pngDir, { recursive: true });
  const document = mupdf.Document.openDocument(fs.readFileSync(pdfPath), 'application/pdf');
  const pages = document.countPages();
  for (let index = 0; index < pages; index += 1) {
    const pixmap = document.loadPage(index).toPixmap(mupdf.Matrix.scale(1.3, 1.3), mupdf.ColorSpace.DeviceRGB, false, true);
    fs.writeFileSync(path.join(pngDir, `page${index + 1}.png`), pixmap.asPNG());
  }
  process.stdout.write(tr('Pages rendered: {folder} ({count})', { folder: pngDir, count: pages }) + '\n');
}

export async function main(argv) {
  const parser = new ArgumentParser({ description: tr('Build a readable PDF version of the report from HTML (SKILL.md, step 12).') });
  parser.addArgument({ flag: '--html', required: true, help: tr('report HTML file (usually <case>/report.html)') });
  parser.addArgument({ flag: '--out', help: tr('PDF path; next to the HTML file by default') });
  parser.addArgument({ flag: '--check-only', action: 'store_true', help: tr('only check text and images, do not build the PDF') });
  // Принимается для старых вызовов; оформление больше не блокирует печать.
  parser.addArgument({ flag: '--allow-service-ids', action: 'store_true', hidden: true });
  parser.addArgument({ flag: '--chrome', help: tr('path to Chrome, Chromium or Edge; otherwise CHROME_PATH or auto-detection') });
  parser.addArgument({ flag: '--png-dir', help: tr('render PDF pages to PNG for visual review (requires mupdf)') });
  const args = parser.parse(argv);
  const htmlPath = resolvePath(args.html);
  if (!fs.statSync(htmlPath, { throwIfNoEntry: false })?.isFile()) {
    process.stderr.write(tr('Error: file not found: {path}', { path: htmlPath }) + '\n');
    return 2;
  }

  const [problems, missing] = inspectHtml(readHtml(htmlPath), htmlPath);
  if (missing.length) process.stderr.write(tr('Error: images not found: {images}', { images: missing.join(', ') }) + '\n');
  if (problems.length) {
    process.stderr.write(tr('The HTML failed the check:') + '\n' + problems.map((problem) => `- ${problem}\n`).join(''));
  }
  if (missing.length || problems.length) return 1;
  if (args.check_only) {
    process.stdout.write(tr('Check passed.') + '\n');
    return 0;
  }

  const chrome = findChrome(args.chrome);
  if (!chrome) {
    process.stderr.write(tr('Error: Chrome, Chromium or Edge not found. Set the path with --chrome or CHROME_PATH.') + '\n');
    return 2;
  }

  const outPath = args.out ? resolvePath(args.out) : htmlPath.slice(0, htmlPath.length - path.extname(htmlPath).length) + '.pdf';
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const code = printPdf(chrome, htmlPath, outPath);
  if (code) {
    process.stderr.write(tr('Error: the browser could not print the PDF.') + '\n');
    return code;
  }

  const size = Math.floor(fs.statSync(outPath).size / 1024);
  process.stdout.write(tr('PDF built: {path} (pages: {pages}, {size} KB)', { path: outPath, pages: countPages(outPath), size }) + '\n');
  if (args.png_dir) await renderPng(outPath, resolvePath(expandUser(args.png_dir)));
  process.stdout.write(tr('Review every page before sending the PDF to the user (SKILL.md, step 12).') + '\n');
  return 0;
}

runMain(import.meta.url, main);
