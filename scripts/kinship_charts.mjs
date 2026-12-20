#!/usr/bin/env node
// Необязательные SVG-схемы предков, веер, «песочные часы» и потомки по реестрам дела.
//
// Ветви родителей нейтральны: parent-of не устанавливает пол, роли отца/матери
// или биологическое родство. Характер связи и статус доказанности берутся из
// реестра. Схемы предков не раскрывают ветвь с более чем двумя родителями, а не
// выбирают пару; видимые примечания сохраняют это и другие ограничения.
// Даты сохраняют записанные оговорки и скрыты для живых и неизвестных лиц.
// Имена остаются в этих частных материалах дела; передача — отдельное действие.
// Сторонние приложения, модели и сетевые службы не нужны.
import fs from 'node:fs';
import path from 'node:path';

import { duplicateIds, readCsv } from './audit_evidence.mjs';
import { ArgumentParser, runMain } from './cli.mjs';
import { casefold, compareStrings, escapeHtml, pySplit, pyStrip, quote, urlsplit } from './py_compat.mjs';
import { PyValueError, SourceError, checkPrivateOutput, checkedDirectory, expandUser, outsideSkill, privateBytes } from './research_common.mjs';

const MAX_GENERATIONS = 12;
export const CHARTS = ['pedigree-landscape', 'pedigree-portrait', 'fan', 'hourglass', 'descendancy'];
const ANCESTOR_CHARTS = new Set(['pedigree-landscape', 'pedigree-portrait', 'fan']);

const STRENGTH = {
  'strongly-corroborated': 'corroborated', corroborated: 'corroborated', 'single-source': 'single-source',
  hypothesis: 'hypothesis', unresolved: 'hypothesis', '': 'hypothesis',
};
const EXCLUDED = new Set(['contradicted']);

const STYLE = { // stroke, fill
  corroborated: ['#285d39', '#eaf2e9'],
  'single-source': ['#344f70', '#eaf0f7'],
  hypothesis: ['#725011', '#faf0d9'],
  root: ['#242323', '#ffffff'],
};
const LEGEND = {
  ru: {
    corroborated: 'подтверждено', 'single-source': 'один источник', hypothesis: 'гипотеза',
    generation: 'ПОКОЛЕНИЕ', ancestors: 'ПРЕДКИ ↑', descendants: 'ПОТОМКИ ↓',
    paternal: '← ветвь родителя', maternal: 'ветвь родителя →',
    'pedigree-landscape': 'Родословная (альбомная)', 'pedigree-portrait': 'Родословная (портретная)',
    fan: 'Веерная диаграмма', hourglass: 'Песочные часы', descendancy: 'Дерево потомков',
    'unknown-nature': 'характер связи неизвестен',
    neutral: 'Порядок ветвей нейтральный; parent-of не устанавливает пол или биологическое родство.',
    'missing-person': '{rid}: отсутствующий участник {a} / {b}; связь не показана',
    conflict: '{a} → {b}: есть противоречащая строка; связь показана как спорная',
    'many-parents': '{pid}: больше двух родителей parent-of; расширение этой ветви не показано',
    cycle: '{a} → {b}: цикл parent-of; ребро не показано',
    repeat: '{pid}: повторно встречен среди потомков; показан один раз',
    empty: 'в relationship-register.csv нет ни одной рисуемой связи parent-of: '
      + 'схемы покажут только корень; заполните реестр связей',
    isolated: '{pid}: нет связей parent-of в relationship-register.csv; на схемах будет один человек',
  },
  en: {
    corroborated: 'corroborated', 'single-source': 'single source', hypothesis: 'hypothesis',
    generation: 'GENERATION', ancestors: 'ANCESTORS ↑', descendants: 'DESCENDANTS ↓',
    paternal: '← parent branch', maternal: 'parent branch →',
    'pedigree-landscape': 'Pedigree chart (landscape)', 'pedigree-portrait': 'Pedigree chart (portrait)',
    fan: 'Fan chart', hourglass: 'Hourglass chart', descendancy: 'Descendancy chart',
    'unknown-nature': 'nature unknown',
    neutral: 'Neutral branch order. A parent-of link does not establish sex or biological parentage.',
    'missing-person': '{rid}: missing person in {a} / {b}. Link omitted.',
    conflict: '{a} → {b}: records conflict. The link is shown as disputed.',
    'many-parents': '{pid}: more than two parent-of links. This branch is not expanded.',
    cycle: '{a} → {b}: parent-of cycle. Link omitted.',
    repeat: '{pid}: repeated descendant shown once.',
    empty: 'No drawable parent-of links in relationship-register.csv. Only the root is shown. '
      + 'Fill in the relationship register.',
    isolated: '{pid}: no parent-of links in relationship-register.csv. Only this person is shown.',
  },
};
// Предупреждение на языке схем (аналог Family.warn).
const warn = (family, key, fields = {}) => family.warnings.push(
  LEGEND[family.lang][key].replace(/\{(\w+)\}/g, (_, name) => String(fields[name])));
const FONT = "system-ui,-apple-system,'Segoe UI','Noto Sans',Arial,sans-serif";
const RANK = { corroborated: 3, 'single-source': 2, hypothesis: 1 };

// Завершение с сообщением без префикса, как SystemExit("текст") в Python.
export class ChartExit extends Error {}

// --- Форматирование чисел как в Python ---

const codePoints = (text) => [...text];

// f"{x:.Nf}": округление половины к чётному у точной двоичной величины.
function fixed(value, digits) {
  const scale = 10 ** digits;
  const scaled = value * scale;
  const floor = Math.floor(scaled);
  if (scaled - floor === 0.5 && Number.isFinite(scaled)) {
    const even = floor % 2 === 0 ? floor : floor + 1;
    return (even / scale).toFixed(digits);
  }
  return value.toFixed(digits);
}
const f1 = (value) => fixed(value, 1);
const f0 = (value) => fixed(value, 0);
// str(float): целое значение с «.0».
const pyFloat = (value) => (Number.isInteger(value) ? value.toFixed(1) : String(value));
const bitLength = (n) => n.toString(2).length;

const pairKey = (a, b) => `${a}\u0000${b}`;

export function cleanLabel(value) {
  // Псевдонимы и оговорки сохраняются: оформление не должно решать вопрос личности.
  return pySplit(value).join(' ');
}

export function yearSpan(row, lang = 'ru') {
  if (!casefold(pyStrip(row.living_status ?? '')).startsWith('deceased')) return '';
  const birth = pySplit(row.birth_estimate ?? '').join(' ');
  const death = pySplit(row.death_estimate ?? '').join(' ');
  if (birth && death) return `${birth} – ${death}`;
  if (birth) return `${lang === 'ru' ? 'р.' : 'b.'} ${birth}`;
  return death ? `† ${death}` : '';
}

function birthKey(person, rowBirth) {
  const match = /^([0-9]{3,4})(?:-[0-9]{2}(?:-[0-9]{2})?)?$/.exec(pyStrip(rowBirth));
  return [match ? parseInt(match[1], 10) : 9999, person.pid];
}

// Повторная строка той же связи не дублирует человека; остаётся более сильный статус.
function addEdge(edges, pid, strength) {
  const index = edges.findIndex(([other]) => other === pid);
  if (index >= 0) {
    if (RANK[strength] > RANK[edges[index][1]]) edges[index] = [pid, strength];
    return;
  }
  edges.push([pid, strength]);
}

function relationKey(row) {
  const kind = row.relationship_type;
  const pair = [row.person_a_id, row.person_b_id];
  return JSON.stringify(['spouse', 'spouse-of'].includes(kind) ? ['spouse-of', ...pair.sort(compareStrings)] : [kind, ...pair]);
}

const listIn = (map, key) => {
  if (!map.has(key)) map.set(key, []);
  return map.get(key);
};

function readRegister(file, required) {
  try {
    return readCsv(file, required);
  } catch (error) {
    if (error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') throw new SourceError(`'utf-8' codec can't decode ${path.basename(file)}`);
    throw error;
  }
}

export function loadFamily(caseDir, lang = 'ru') {
  const [peopleRows, errors] = readRegister(path.join(caseDir, 'person-register.csv'), ['person_id', 'preferred_label']);
  const [relRows, relErrors] = readRegister(path.join(caseDir, 'relationship-register.csv'), ['person_a_id', 'relationship_type', 'person_b_id', 'status']);
  errors.push(...relErrors);
  const repeated = duplicateIds(peopleRows, 'person_id');
  if (repeated.length) errors.push('Повторные person_id: ' + repeated.join(', '));
  if (errors.length) throw new ChartExit(errors.join('\n'));
  const people = new Map();
  const births = new Map();
  for (const row of peopleRows) {
    const pid = row.person_id;
    const label = cleanLabel(row.preferred_label);
    people.set(pid, { pid, label: label || pid, years: yearSpan(row, lang) });
    births.set(pid, row.birth_estimate ?? '');
  }
  const family = { people, parents: new Map(), children: new Map(), spouses: new Map(), nature: new Map(), spouseNature: new Map(), warnings: [], lang };
  const contradicted = new Set(relRows.filter((row) => EXCLUDED.has(casefold(row.status))).map(relationKey));
  for (const row of relRows) {
    const [a, b, kind, status] = [row.person_a_id, row.person_b_id, row.relationship_type, casefold(row.status)];
    if (EXCLUDED.has(status)) continue;
    if (!people.has(a) || !people.has(b)) {
      warn(family, 'missing-person', { rid: row.relationship_id ?? '', a, b });
      continue;
    }
    const nature = row.biological_legal_household ?? '';
    let strength = STRENGTH[status] ?? 'hypothesis';
    if (contradicted.has(relationKey(row))) {
      strength = 'hypothesis';
      warn(family, 'conflict', { a, b });
    }
    if (kind === 'parent-of') {
      const natures = listIn(family.nature, pairKey(a, b));
      if (nature && !natures.includes(nature)) natures.push(nature);
      addEdge(listIn(family.parents, b), a, strength);
      addEdge(listIn(family.children, a), b, strength);
    } else if (kind === 'spouse-of' || kind === 'spouse') {
      const natures = listIn(family.spouseNature, pairKey(a, b));
      if (nature && !natures.includes(nature)) natures.push(nature);
      addEdge(listIn(family.spouses, a), b, strength);
      addEdge(listIn(family.spouses, b), a, strength);
    }
  }
  for (const kids of family.children.values()) {
    kids.sort((left, right) => {
      const [a, b] = [birthKey(people.get(left[0]), births.get(left[0])), birthKey(people.get(right[0]), births.get(right[0]))];
      return a[0] - b[0] || compareStrings(a[1], b[1]);
    });
  }
  return [family, births];
}

function* slotPath(start) {
  for (let n = start; n; n = Math.floor(n / 2)) yield n;
}

// Внутренние места схемы без назначения ролей отца/матери или нумерации Аненталя.
export function ancestorSlots(family, root, generations) {
  const result = new Map([[1, [root, 'root']]]);
  const queue = [1];
  while (queue.length) {
    const n = queue.shift();
    if (bitLength(n) >= generations) continue;
    const pid = result.get(n)[0];
    const parents = family.parents.get(pid) ?? [];
    if (parents.length > 2) {
      warn(family, 'many-parents', { pid });
      continue;
    }
    const ordered = [...parents].sort((a, b) => compareStrings(a[0], b[0]) || compareStrings(a[1], b[1]));
    [2 * n, 2 * n + 1].slice(0, ordered.length).forEach((slot, index) => {
      const item = ordered[index];
      const ancestors = new Set([...slotPath(n)].map((k) => result.get(k)[0]));
      if (ancestors.has(item[0])) {
        warn(family, 'cycle', { a: pid, b: item[0] });
        return;
      }
      result.set(slot, item);
      queue.push(slot);
    });
  }
  return result;
}

const edgeNote = (family, parent, child) => 'parent-of: ' + ((family.nature.get(pairKey(parent, child)) ?? []).join('; ') || LEGEND[family.lang]['unknown-nature']);

// --- Рисование ---

export function esc(value) {
  const cleaned = [...value].map((char) => {
    const code = char.codePointAt(0);
    const allowed = char === '\t' || char === '\n' || char === '\r' || (code >= 32 && code <= 0xd7ff)
      || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff);
    return allowed ? char : '�';
  }).join('');
  return escapeHtml(cleaned);
}

function clip(text, width) {
  const chars = codePoints(text);
  return chars.length <= width ? text : chars.slice(0, Math.max(1, width - 1)).join('') + '…';
}

function wrap(text, width) {
  const lines = [];
  let current = '';
  for (const word of pySplit(text)) {
    if (current && codePoints(current).length + 1 + codePoints(word).length > width) {
      lines.push(current);
      current = word;
    } else current = pyStrip(`${current} ${word}`);
  }
  if (current) lines.push(current);
  return lines;
}

// Перенос в maxLines строк; если не помещается, последняя строка кончается «…».
export function wrapLines(text, width, maxLines) {
  const lines = wrap(text, width);
  if (lines.length <= maxLines) return lines.map((line) => clip(line, width));
  return [...lines.slice(0, maxLines - 1), clip(lines.slice(maxLines - 1).join(' '), width)];
}

class Svg {
  constructor(width, height, chart, lang) {
    this.parts = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${f0(width)} ${f0(height)}" `
      + `lang="${lang}" role="img" style="width:100%;height:auto;font-family:${FONT}">`
      + `<title>${esc(LEGEND[lang][chart])}</title>`];
  }

  add(fragment) {
    this.parts.push(fragment);
  }

  text() {
    return [...this.parts, '</svg>'].join('\n');
  }
}

export function link(fragment, pid, hrefTemplate) {
  if (!hrefTemplate) return fragment;
  const href = hrefTemplate.replaceAll('{person_id}', quote(pid));
  if ([...href].some((char) => char.codePointAt(0) < 32 || char.codePointAt(0) === 127)
    || !['', 'http', 'https'].includes(casefold(urlsplit(href).scheme))) {
    throw new SourceError('Недопустимая ссылка: используйте относительный путь, якорь или http(s)');
  }
  return `<a href="${esc(href)}">${fragment}</a>`;
}

const dash = (strength) => (strength === 'hypothesis' ? ' stroke-dasharray="4 3"' : '');

function personBox(person, strength, x, y, w, h, number, widthChars, maxLines, size, hrefTemplate, note = '') {
  const [stroke, fill] = STYLE[strength];
  const parts = [
    `<rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="3" fill="${fill}" `
      + `stroke="${stroke}" stroke-width="${strength === 'root' ? 2 : 1.2}"${dash(strength)}/>`,
    `<rect x="${f1(x)}" y="${f1(y)}" width="4" height="${f1(h)}" fill="${stroke}"/>`,
  ];
  let baseline = y + size + 4;
  for (const line of wrapLines(person.label, widthChars, maxLines)) {
    parts.push(`<text x="${f1(x + 10)}" y="${f1(baseline)}" font-size="${size}" font-weight="600" fill="#242323">${esc(line)}</text>`);
    baseline += size + 2;
  }
  if (person.years) {
    parts.push(`<text x="${f1(x + 10)}" y="${f1(baseline + 1)}" font-size="${pyFloat(size - 1.5)}" `
      + `fill="#625d5a"><title>${esc(person.years)}</title>${esc(clip(person.years, Math.trunc(widthChars * 1.35)))}</text>`);
    baseline += size + 2;
  }
  if (note) {
    parts.push(`<text x="${f1(x + 10)}" y="${f1(baseline + 3)}" font-size="8.5" fill="#625d5a">`
      + `<title>${esc(note)}</title>${esc(clip(note, widthChars + 5))}</text>`);
  }
  if (number !== null) {
    parts.push(`<text x="${f1(x + w - 6)}" y="${f1(y + 13)}" font-size="9.5" text-anchor="end" fill="#8a8480">${number}</text>`);
  }
  return link(`<g>${parts.join('')}</g>`, person.pid, hrefTemplate);
}

const LEGEND_KEYS = ['corroborated', 'single-source', 'hypothesis'];

// Ширина строки легенды — по той же формуле шага, что и в legend().
const legendWidth = (lang) => LEGEND_KEYS.reduce((total, key) => total + 34 + codePoints(LEGEND[lang][key]).length * 7, 0);

function legend(x, y, lang) {
  const parts = [];
  let cursor = x;
  for (const key of LEGEND_KEYS) {
    const [stroke, fill] = STYLE[key];
    const label = LEGEND[lang][key];
    parts.push(`<rect x="${f1(cursor)}" y="${f1(y)}" width="14" height="14" rx="2" fill="${fill}" stroke="${stroke}"${dash(key)}/>`
      + `<text x="${f1(cursor + 20)}" y="${f1(y + 11.5)}" font-size="12" fill="#625d5a">${esc(label)}</text>`);
    cursor += 34 + codePoints(label).length * 7;
  }
  return parts.join('');
}

// Позиция номера поперёк поколений: листья подряд, внутренние — по центру родителей.
function leafPositions(nodes, step) {
  const pos = new Map();
  let counter = 0;
  const place = (n) => {
    const kids = [2 * n, 2 * n + 1].filter((k) => nodes.has(k));
    for (const k of kids) place(k);
    if (kids.length) pos.set(n, kids.reduce((total, k) => total + pos.get(k), 0) / kids.length);
    else {
      pos.set(n, counter * step);
      counter += 1;
    }
  };
  place(1);
  return pos;
}

const maxGeneration = (nodes) => Math.max(...[...nodes.keys()].map(bitLength));
const maxOf = (values) => Math.max(...values);

function pedigreeLandscape(family, nodes, args) {
  const [bw, bh, col, row, top] = [168, 80, 192, 94, 40];
  const pos = leafPositions(nodes, row);
  const generations = maxGeneration(nodes);
  const width = Math.max((generations - 1) * col + bw + 20, 10 + legendWidth(args.lang));
  const height = maxOf(pos.values()) + row + top + 40;
  const svg = new Svg(width, height, 'pedigree-landscape', args.lang);
  for (let g = 1; g <= generations; g += 1) {
    svg.add(`<text x="${10 + (g - 1) * col}" y="20" font-size="11" fill="#8a8480" letter-spacing=".08em">${LEGEND[args.lang].generation} ${g}</text>`);
  }
  for (const [n, [, strength]] of nodes) {
    if (n === 1) continue;
    const c = Math.floor(n / 2);
    const [x1, y1] = [10 + (bitLength(c) - 1) * col + bw, top + pos.get(c) + bh / 2];
    const [x2, y2] = [10 + (bitLength(n) - 1) * col, top + pos.get(n) + bh / 2];
    const xm = (x1 + x2) / 2;
    svg.add(`<path d="M${f1(x1)},${f1(y1)} H${f1(xm)} V${f1(y2)} H${f1(x2)}" fill="none" stroke="#b9b1ab" stroke-width="1.2"${dash(strength)}/>`);
  }
  for (const [n, [pid, strength]] of nodes) {
    svg.add(personBox(family.people.get(pid), strength, 10 + (bitLength(n) - 1) * col, top + pos.get(n), bw, bh, null, 19, 2, 12,
      args.href_template, n !== 1 ? edgeNote(family, pid, nodes.get(Math.floor(n / 2))[0]) : ''));
  }
  svg.add(legend(10, height - 22, args.lang));
  return svg.text();
}

function pedigreePortrait(family, nodes, args) {
  const [bw, bh, col, row, left] = [132, 94, 142, 124, 20];
  const pos = leafPositions(nodes, col);
  const generations = maxGeneration(nodes);
  const width = Math.max(maxOf(pos.values()) + col + 2 * left, left + legendWidth(args.lang));
  const height = generations * row + 70;
  const yOf = (n) => 20 + (generations - bitLength(n)) * row;
  const svg = new Svg(width, height, 'pedigree-portrait', args.lang);
  for (const [n, [, strength]] of nodes) {
    if (n === 1) continue;
    const c = Math.floor(n / 2);
    const [x1, y1] = [left + pos.get(c) + bw / 2, yOf(c)];
    const [x2, y2] = [left + pos.get(n) + bw / 2, yOf(n) + bh];
    const ym = (y1 + y2) / 2;
    svg.add(`<path d="M${f1(x1)},${f1(y1)} V${f1(ym)} H${f1(x2)} V${f1(y2)}" fill="none" stroke="#b9b1ab" stroke-width="1.2"${dash(strength)}/>`);
  }
  for (const [n, [pid, strength]] of nodes) {
    svg.add(personBox(family.people.get(pid), strength, left + pos.get(n), yOf(n), bw, bh, null, 15, 3, 11,
      args.href_template, n !== 1 ? edgeNote(family, pid, nodes.get(Math.floor(n / 2))[0]) : ''));
  }
  svg.add(legend(left, height - 22, args.lang));
  return svg.text();
}

const radians = (degrees) => (degrees * Math.PI) / 180;

function fan(family, nodes, args) {
  const generations = Math.max(2, maxGeneration(nodes));
  const [r0, ring] = [92, 96];
  const rmax = r0 + (generations - 1) * ring;
  const [width, height] = [Math.max(2 * rmax + 40, legendWidth(args.lang) + 40), rmax + 100];
  const [cx, cy] = [width / 2, rmax + 20];
  const point = (r, a) => [cx + r * Math.cos(radians(a)), cy - r * Math.sin(radians(a))];
  const sector = (r1, r2, a0, a1) => {
    const [x1, y1] = point(r2, a0);
    const [x2, y2] = point(r2, a1);
    const [x3, y3] = point(r1, a1);
    const [x4, y4] = point(r1, a0);
    return `M${f1(x1)},${f1(y1)} A${r2},${r2} 0 0 1 ${f1(x2)},${f1(y2)} L${f1(x3)},${f1(y3)} A${r1},${r1} 0 0 0 ${f1(x4)},${f1(y4)} Z`;
  };
  const svg = new Svg(width, height, 'fan', args.lang);
  for (let g = 2; g <= generations; g += 1) {
    const slots = 2 ** (g - 1);
    const [r1, r2] = [r0 + (g - 2) * ring, r0 + (g - 1) * ring];
    for (let i = 0; i < slots; i += 1) {
      const n = slots + i;
      const a0 = 180 - (i * 180) / slots;
      const a1 = a0 - 180 / slots;
      if (!nodes.has(n)) {
        if (slots <= 32) svg.add(`<path d="${sector(r1, r2, a0, a1)}" fill="#f6f3f0" stroke="#d5cfca" stroke-width=".8"/>`);
        continue;
      }
      const [pid, strength] = nodes.get(n);
      const [stroke, fill] = STYLE[strength];
      const person = family.people.get(pid);
      const parts = [`<path d="${sector(r1, r2, a0, a1)}" fill="${fill}" stroke="${stroke}" stroke-width="1"${dash(strength)}/>`];
      const [am, rm] = [(a0 + a1) / 2, (r1 + r2) / 2];
      const span = radians(Math.abs(a0 - a1)) * rm;
      let rotation;
      let widthChars;
      let size;
      if (g <= 3) [rotation, widthChars, size] = [90 - am, g === 2 ? 18 : 14, 12];
      else {
        [rotation, widthChars] = [am <= 90 ? -am : 180 - am, 13];
        size = span > 30 ? 10.5 : 9;
      }
      const lines = [...wrapLines(person.label, widthChars, 2), ...(person.years ? [clip(person.years, widthChars + 4)] : [])];
      const note = edgeNote(family, pid, nodes.get(Math.floor(n / 2))[0]);
      parts.push(`<title>${esc(person.label)}; ${esc(person.years)}; ${esc(note)}</title>`);
      lines.push(clip(note, widthChars + 4));
      const [x, y] = point(rm, am);
      parts.push(`<g transform="translate(${f1(x)},${f1(y)}) rotate(${f1(rotation)})">`);
      lines.forEach((line, j) => {
        const dy = (j - (lines.length - 1) / 2) * (size + 2);
        const isYears = Boolean(person.years) && j === lines.length - 1;
        parts.push(`<text y="${f1(dy + size / 3)}" font-size="${size}" font-weight="${isYears ? 400 : 600}" text-anchor="middle" `
          + `fill="${isYears ? '#625d5a' : '#242323'}">${esc(line)}</text>`);
      });
      parts.push('</g>');
      svg.add(link(parts.join(''), pid, args.href_template));
    }
  }
  const [x1, y1] = point(r0, 180);
  const [x2, y2] = point(r0, 0);
  svg.add(`<path d="M${f1(x1)},${f1(y1)} A${r0},${r0} 0 0 1 ${f1(x2)},${f1(y2)} Z" fill="#ffffff" stroke="#242323" stroke-width="1.6"/>`);
  const root = family.people.get(nodes.get(1)[0]);
  wrapLines(root.label, 14, 3).forEach((line, j) => {
    svg.add(`<text x="${f1(cx)}" y="${f1(cy - 46 + j * 17)}" font-size="14" font-weight="700" text-anchor="middle" fill="#242323">${esc(line)}</text>`);
  });
  svg.add(`<text x="${f1(cx - rmax + 10)}" y="${f1(cy + 22)}" font-size="12" fill="#8a8480">${esc(LEGEND[args.lang].paternal)}</text>`);
  svg.add(`<text x="${f1(cx + rmax - 10)}" y="${f1(cy + 22)}" font-size="12" text-anchor="end" fill="#8a8480">${esc(LEGEND[args.lang].maternal)}</text>`);
  svg.add(legend(cx - legendWidth(args.lang) / 2, cy + 60, args.lang));
  return svg.text();
}

// Обход потомков в глубину: [уровень, person_id, сила связи с родителем].
export function descendantTree(family, root, generations) {
  const rows = [];
  const seen = new Set();
  const walk = (pid, level, strength) => {
    if (seen.has(pid)) {
      warn(family, 'repeat', { pid });
      return;
    }
    seen.add(pid);
    rows.push([level, pid, strength]);
    if (level + 1 >= generations) return;
    for (const [child, childStrength] of family.children.get(pid) ?? []) walk(child, level + 1, childStrength);
  };
  walk(root, 0, 'root');
  return rows;
}

export function spouseNote(family, pid, lang) {
  const names = (family.spouses.get(pid) ?? []).map(([spouse, strength]) => {
    const nature = [...new Set([...(family.spouseNature.get(pairKey(pid, spouse)) ?? []), ...(family.spouseNature.get(pairKey(spouse, pid)) ?? [])])].join('; ');
    return `[${LEGEND[lang][strength]}] ${family.people.get(spouse).label}` + (nature ? ` (${nature})` : '');
  });
  return names.length ? '  ⚭ ' + names.join('; ') : '';
}

function descendancy(family, root, args) {
  const rows = descendantTree(family, root, args.generations);
  const [indent, rowH, boxH, boxW, left, top] = [46, 94, 82, 560, 20, 20];
  const depth = Math.max(...rows.map(([level]) => level));
  const width = Math.max(left + depth * indent + boxW + 20, left + legendWidth(args.lang));
  const height = top + rows.length * rowH + 50;
  const svg = new Svg(width, height, 'descendancy', args.lang);
  const lastAt = new Map();
  rows.forEach(([level, , strength], i) => {
    const y = top + i * rowH;
    if (level > 0) {
      const px = left + (level - 1) * indent + 14;
      svg.add(`<path d="M${px},${lastAt.get(level - 1) + boxH} V${pyFloat(y + boxH / 2)} H${left + level * indent}" `
        + `fill="none" stroke="#b9b1ab" stroke-width="1.2"${dash(strength)}/>`);
    }
    lastAt.set(level, y);
    for (const deeper of [...lastAt.keys()].filter((k) => k > level)) lastAt.delete(deeper);
  });
  rows.forEach(([level, pid, strength], i) => {
    const person = family.people.get(pid);
    const [stroke, fill] = STYLE[strength];
    const [x, y] = [left + level * indent, top + i * rowH];
    const note = spouseNote(family, pid, args.lang);
    const parts = [
      `<rect x="${x}" y="${y}" width="${boxW}" height="${boxH}" rx="3" fill="${fill}" stroke="${stroke}" `
        + `stroke-width="${strength === 'root' ? 2 : 1.1}"${dash(strength)}/>`,
      `<rect x="${x}" y="${y}" width="4" height="${boxH}" fill="${stroke}"/>`,
      `<text x="${x + 12}" y="${y + 15}" font-size="12.5" font-weight="600" fill="#242323">${esc(clip(person.label, 65))}</text>`,
    ];
    if (person.years) parts.push(`<text x="${x + 12}" y="${y + 30}" font-size="11" fill="#625d5a"><title>${esc(person.years)}</title>${esc(clip(person.years, 80))}</text>`);
    if (level) {
      let parent = null;
      for (let k = i - 1; k >= 0; k -= 1) if (rows[k][0] === level - 1) { parent = rows[k][1]; break; }
      parts.push(`<text x="${x + 12}" y="${y + 47}" font-size="10" fill="#625d5a">${esc(clip(edgeNote(family, parent, pid), 90))}</text>`);
    }
    if (note) parts.push(`<text x="${x + 12}" y="${y + 65}" font-size="10" fill="#812f34"><title>${esc(note)}</title>${esc(clip(note, 90))}</text>`);
    svg.add(link(`<g>${parts.join('')}</g>`, pid, args.href_template));
  });
  svg.add(legend(left, height - 22, args.lang));
  return svg.text();
}

// Предки фокуса — портретной родословной вверх, его потомки — деревом вниз.
function hourglass(family, focus, args) {
  const [bw, bh, col, row] = [150, 84, 162, 112];
  const up = ancestorSlots(family, focus, args.generations);
  const upPos = leafPositions(up, col);
  const upGens = maxGeneration(up);
  const down = descendantTree(family, focus, args.generations);
  const parentOf = new Map();
  const stack = [];
  down.forEach(([level], i) => {
    stack.length = Math.min(stack.length, level);
    if (level) parentOf.set(i, stack.at(-1));
    stack.push(i);
  });
  const kids = new Map();
  for (const [i, p] of parentOf) listIn(kids, p).push(i);
  const downPos = new Map();
  let counter = 0;
  const place = (i) => {
    for (const k of kids.get(i) ?? []) place(k);
    if (kids.get(i)?.length) downPos.set(i, kids.get(i).reduce((total, k) => total + downPos.get(k), 0) / kids.get(i).length);
    else {
      downPos.set(i, counter * col);
      counter += 1;
    }
  };
  place(0);
  const shiftUp = Math.max(0, downPos.get(0) - upPos.get(1));
  const shiftDown = Math.max(0, upPos.get(1) - downPos.get(0));
  const xsUp = new Map([...upPos].map(([n, x]) => [n, x + shiftUp + 110]));
  const xsDown = new Map([...downPos].map(([i, x]) => [i, x + shiftDown + 110]));
  const downLevels = Math.max(...down.map(([level]) => level));
  const width = Math.max(maxOf([...xsUp.values(), ...xsDown.values()]) + bw + 20, 110 + legendWidth(args.lang));
  const height = (upGens + downLevels) * row + 70;
  const yUp = (n) => 20 + (upGens - bitLength(n)) * row;
  const yDown = (level) => 20 + (upGens - 1 + level) * row;
  const svg = new Svg(width, height, 'hourglass', args.lang);
  for (const [n, [, strength]] of up) {
    if (n === 1) continue;
    const c = Math.floor(n / 2);
    const [x1, y1] = [xsUp.get(c) + bw / 2, yUp(c)];
    const [x2, y2] = [xsUp.get(n) + bw / 2, yUp(n) + bh];
    const ym = (y1 + y2) / 2;
    svg.add(`<path d="M${f1(x1)},${f1(y1)} V${f1(ym)} H${f1(x2)} V${f1(y2)}" fill="none" stroke="#b9b1ab" stroke-width="1.2"${dash(strength)}/>`);
  }
  for (const [i, p] of parentOf) {
    const [level, , strength] = down[i];
    const [x1, y1] = [xsDown.get(p) + bw / 2, yDown(down[p][0]) + bh];
    const [x2, y2] = [xsDown.get(i) + bw / 2, yDown(level)];
    const ym = (y1 + y2) / 2;
    svg.add(`<path d="M${f1(x1)},${f1(y1)} V${f1(ym)} H${f1(x2)} V${f1(y2)}" fill="none" stroke="#b9b1ab" stroke-width="1.2"${dash(strength)}/>`);
  }
  for (const [n, [pid, strength]] of up) {
    if (n !== 1) {
      svg.add(personBox(family.people.get(pid), strength, xsUp.get(n), yUp(n), bw, bh, null, 18, 2, 11.5,
        args.href_template, edgeNote(family, pid, up.get(Math.floor(n / 2))[0])));
    }
  }
  down.forEach(([level, pid, strength], i) => {
    const [x, y] = [xsDown.get(i), yDown(level)];
    if (i === 0) svg.add(`<rect x="${f1(x - 6)}" y="${f1(y - 6)}" width="${bw + 12}" height="${bh + 12}" rx="6" fill="none" stroke="#812f34" stroke-width="2"/>`);
    const note = parentOf.has(i) ? edgeNote(family, down[parentOf.get(i)][1], pid) : '';
    svg.add(personBox(family.people.get(pid), strength, x, y, bw, bh, null, 18, 2, 11.5, args.href_template, note));
  });
  if (upGens > 1) {
    svg.add(`<text x="10" y="${f1(yUp(2) + bh / 2)}" font-size="11" fill="#8a8480" letter-spacing=".08em">${esc(LEGEND[args.lang].ancestors)}</text>`);
  }
  if (downLevels) {
    svg.add(`<text x="10" y="${f1(yDown(1) + bh / 2)}" font-size="11" fill="#8a8480" letter-spacing=".08em">${esc(LEGEND[args.lang].descendants)}</text>`);
  }
  svg.add(legend(110, height - 22, args.lang));
  return svg.text();
}

// Оговорки видны в каждом отдельном SVG, а не только в stderr.
export function withNotes(svg, warnings, lang) {
  const match = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  const [width, height] = [parseInt(match[1], 10), parseInt(match[2], 10)];
  const message = LEGEND[lang].neutral;
  const lines = [message, ...warnings].flatMap((note) => wrap(note, Math.max(30, Math.floor(width / 7) - 4)));
  const newHeight = height + 20 + 16 * lines.length;
  const resized = svg.slice(0, match.index) + `viewBox="0 0 ${width} ${newHeight}"` + svg.slice(match.index + match[0].length);
  const notes = lines.map((line, i) => `<text x="10" y="${height + 16 * (i + 1)}" font-size="11" fill="#625d5a">${esc(line)}</text>`);
  return resized.replaceAll('</svg>', notes.join('\n') + '\n</svg>');
}

// --- Командная строка ---

function integer(value) {
  if (!/^\s*[+-]?\d+(?:_\d+)*\s*$/.test(value)) throw new Error(`invalid int value: '${value}'`);
  return parseInt(value.replaceAll('_', ''), 10);
}

export function parseArgs(argv) {
  const parser = new ArgumentParser({ description: 'Необязательные SVG-схемы предков, веер, «песочные часы» и потомки по реестрам дела.' });
  parser.addArgument({ flag: '--case-dir', required: true, help: 'Директория дела' });
  parser.addArgument({ flag: '--root', required: true, help: 'person_id выбранного человека' });
  parser.addArgument({ flag: '--charts', default: 'all', help: `Через запятую: ${CHARTS.join(', ')} или all (по умолчанию)` });
  parser.addArgument({ flag: '--generations', type: integer, default: 7, help: 'Сколько поколений рисовать (по умолчанию 7)' });
  parser.addArgument({ flag: '--focus', help: 'person_id центра «песочных часов» (по умолчанию --root)' });
  parser.addArgument({ flag: '--descendancy-root', help: 'person_id предка для схемы потомков (по умолчанию --root)' });
  parser.addArgument({ flag: '--href-template', help: "Ссылка с карточки, например '#{person_id}'" });
  parser.addArgument({ flag: '--lang', choices: Object.keys(LEGEND).sort(), default: 'ru', help: 'Язык подписей (ru по умолчанию)' });
  parser.addArgument({ flag: '--out', help: 'Куда писать SVG (по умолчанию <дело>/charts)' });
  parser.addArgument({ flag: '--overwrite', action: 'store_true', help: 'Явно заменить существующие SVG в выбранной папке' });
  const args = parser.parse(argv);
  if (!(args.generations >= 2 && args.generations <= MAX_GENERATIONS)) parser.error(`--generations должно быть от 2 до ${MAX_GENERATIONS}`);
  if (args.href_template) {
    try {
      const sample = args.href_template.replaceAll('{person_id}', 'P-0001');
      if (sample.includes('{') || sample.includes('}')) throw new SourceError('неизвестная подстановка');
      link('', 'P-0001', args.href_template);
    } catch (error) {
      if (!(error instanceof SourceError || error instanceof RangeError)) throw error;
      parser.error('--href-template: только {person_id}, относительный путь/якорь или http(s)');
    }
  }
  const wanted = args.charts === 'all' ? [...CHARTS] : args.charts.split(',').map((chart) => pyStrip(chart)).filter(Boolean);
  if (!wanted.length) parser.error('--charts: не выбрано ни одной схемы');
  const unknown = wanted.filter((chart) => !CHARTS.includes(chart));
  if (unknown.length) parser.error(`неизвестные схемы: ${unknown.join(', ')}`);
  args.charts = wanted;
  return args;
}

export function build(args) {
  args.case_dir = outsideSkill(args.case_dir);
  const [family] = loadFamily(args.case_dir, args.lang);
  for (const pid of [args.root, args.focus, args.descendancy_root].filter(Boolean)) {
    if (!family.people.has(pid)) throw new ChartExit(`${pid}: нет в person-register.csv`);
  }
  const charts = new Set(args.charts);
  const drawsAncestors = [...ANCESTOR_CHARTS].some((chart) => charts.has(chart));
  if (!family.parents.size) {
    warn(family, 'empty');
  } else {
    const chosen = [
      ...(drawsAncestors ? [args.root] : []),
      ...(charts.has('hourglass') ? [args.focus || args.root] : []),
      ...(charts.has('descendancy') ? [args.descendancy_root || args.root] : []),
    ];
    for (const pid of new Set(chosen)) {
      if (!family.parents.has(pid) && !family.children.has(pid)) {
        warn(family, 'isolated', { pid });
      }
    }
  }
  const nodes = drawsAncestors ? ancestorSlots(family, args.root, args.generations) : new Map();
  const out = new Map();
  for (const chart of args.charts) {
    if (chart === 'pedigree-landscape') out.set(chart, pedigreeLandscape(family, nodes, args));
    else if (chart === 'pedigree-portrait') out.set(chart, pedigreePortrait(family, nodes, args));
    else if (chart === 'fan') out.set(chart, fan(family, nodes, args));
    else if (chart === 'hourglass') out.set(chart, hourglass(family, args.focus || args.root, args));
    else if (chart === 'descendancy') out.set(chart, descendancy(family, args.descendancy_root || args.root, args));
  }
  const warnings = [...new Set(family.warnings)];
  return [new Map([...out].map(([name, svg]) => [name, withNotes(svg, warnings, args.lang)])), warnings];
}


export async function main(argv, { stdout = (text) => process.stdout.write(text), stderr = (text) => process.stderr.write(text) } = {}) {
  const args = parseArgs(argv);
  const requestedCase = path.resolve(expandUser(args.case_dir));
  let warnings;
  try {
    let charts;
    [charts, warnings] = build(args);
    const requested = args.out ?? path.join(args.case_dir, 'charts');
    outsideSkill(requested);
    const outDir = checkedDirectory(requested, { caseRoots: [requestedCase, args.case_dir], create: true });
    const paths = new Map([...charts.keys()].map((name) => [name, path.join(outDir, `${name}.svg`)]));
    for (const file of paths.values()) {
      outsideSkill(file);
      checkPrivateOutput(file, { overwrite: args.overwrite });
    }
    for (const [name, file] of paths) {
      privateBytes(file, Buffer.from(charts.get(name), 'utf8'), { overwrite: args.overwrite });
      stdout(file + '\n');
    }
  } catch (error) {
    if (error instanceof ChartExit) {
      stderr(error.message + '\n');
      return 1;
    }
    if (error instanceof SourceError || error instanceof PyValueError || error instanceof RangeError || error.code) {
      stderr(`Ошибка: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
  for (const warning of warnings) stderr(`предупреждение: ${warning}\n`);
  return 0;
}

runMain(import.meta.url, main);
