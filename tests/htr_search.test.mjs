// Поиск по машинному распознаванию: нормализация, форматы страниц, ранжирование.
// Запуск: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { CliExit } from '../scripts/cli.mjs';
import {
  ParseError, TermError, defaultEdits, isLatinTerm, main, normalize, normalizeLatin, parseTerms, readLines, score, searchPage, searchable, stem, substringDistance,
} from '../scripts/htr_search.mjs';
import { captureIo, tempDir } from './helpers.mjs';

const PAGE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<PcGts xmlns="http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15">
  <Page imageFilename="0007.jpg" imageWidth="100" imageHeight="100">
    <TextRegion id="r1">
      <TextLine id="l1"><TextEquiv><Unicode>Мѣщанинъ Иванъ Пе-</Unicode></TextEquiv></TextLine>
      <TextLine id="l2"><TextEquiv><Unicode>тровъ Сидорчукъ</Unicode></TextEquiv></TextLine>
      <TextEquiv><Unicode>Мѣщанинъ Иванъ Петровъ Сидорчукъ</Unicode></TextEquiv>
    </TextRegion>
  </Page>
</PcGts>
`;

const ALTO_XML = `<?xml version="1.0" encoding="UTF-8"?>
<alto xmlns="http://www.loc.gov/standards/alto/ns-v4#"><Layout><Page><PrintSpace>
  <TextBlock><TextLine><String CONTENT="Сынъ"/><String CONTENT="Ѳеодоръ"/></TextLine></TextBlock>
</PrintSpace></Page></Layout></alto>
`;

const write = (directory, name, text) => {
  const file = path.join(directory, name);
  fs.writeFileSync(file, text, 'utf8');
  return file;
};

async function run(argv) {
  const io = captureIo();
  const status = await main(argv, io);
  return { status, result: argv.includes('--json') ? JSON.parse(io.out) : io.out };
}

describe('Normalization', () => {
  test('test_folds_prereform_ukrainian_and_latin_lookalikes', () => {
    assert.equal(normalize('Ѳеодоръ'), 'феодор');
    assert.equal(normalize('Мѣщанинъ'), 'мещанин');
    assert.equal(normalize('Гончарук-Лисенко'), 'гончаруклисенко');
    assert.equal(normalize('Сидорчукова Ганна Їжакова'), 'сидорчуковаганнаижакова');
    assert.equal(normalize('Iванъ'), 'иван'); // латинская I вместо кириллической
    assert.equal(normalize('Сидоровскій'), normalize('Сидоровский'));
  });

  test('test_stem_removes_adjective_surname_endings', () => {
    assert.equal(stem(normalize('Сидоровская')), 'сидоровск');
    assert.equal(stem(normalize('Сидоровскаго')), 'сидоровск');
    assert.equal(stem(normalize('Сидоровська')), 'сидоровск');
    assert.equal(stem(normalize('Петрова')), 'петров');
    assert.equal(stem(normalize('Хая')), 'хая');
  });

  test('test_default_edits_are_strict_for_short_stems', () => {
    assert.equal(defaultEdits('хана'), 0);
    assert.equal(defaultEdits('петров'), 1);
    assert.equal(defaultEdits('сидорчук'), 2);
  });

  test('test_substring_distance', () => {
    assert.equal(substringDistance('петров', 'иванпетровсидорчук'), 0);
    assert.equal(substringDistance('сидорчук', 'иванпетровсидарчук'), 1);
    assert.equal(substringDistance('', 'что угодно'), 0);
  });
});

describe('Formats', () => {
  test('test_page_xml_reads_lines_not_region_text', (t) => {
    assert.deepEqual(readLines(write(tempDir(t), '0007.xml', PAGE_XML), ['text']), [['Мѣщанинъ Иванъ Пе-'], ['тровъ Сидорчукъ']]);
  });

  test('test_alto', (t) => {
    assert.deepEqual(readLines(write(tempDir(t), 'p1.xml', ALTO_XML), ['text']), [['Сынъ Ѳеодоръ']]);
  });

  test('test_json_with_several_reading_variants', (t) => {
    const data = [{ text: 'Ивань Петрав', alt: 'Иванъ Петровъ' }, { text: '' }, 'Сидорчукъ'];
    assert.deepEqual(readLines(write(tempDir(t), 'p.json', JSON.stringify(data)), ['text', 'alt']),
      [['Ивань Петрав', 'Иванъ Петровъ'], ['Сидорчукъ']]);
  });

  test('test_xml_with_doctype_is_rejected', (t) => {
    const hostile = '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><PcGts/>';
    assert.throws(() => readLines(write(tempDir(t), 'bad.xml', hostile), ['text']), ParseError);
  });

  test('test_utf16_xml_doctype_is_rejected_before_entity_expansion', (t) => {
    const hostile = '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE PcGts [<!ENTITY a "Петров">]><PcGts><Page><TextLine><TextEquiv><Unicode>&a;</Unicode></TextEquiv></TextLine></Page></PcGts>';
    const file = path.join(tempDir(t), 'bad.xml');
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(hostile, 'utf16le')]));
    assert.throws(() => readLines(file, ['text']), (error) => error instanceof ParseError && /DOCTYPE\/ENTITY/.test(error.message));
  });

  test('test_json_wrong_shapes_are_rejected', (t) => {
    const directory = tempDir(t);
    for (const data of [null, 17, 'Петров', { lines: 'Петров' }, [17], { pages: [] }, [{ text: ['Петров'] }], [{ other: 'Петров' }]]) {
      assert.throws(() => readLines(write(directory, 'bad.json', JSON.stringify(data)), ['text']), TermError, JSON.stringify(data));
    }
    assert.deepEqual(readLines(write(directory, 'empty.json', '["", {"text": ""}]'), ['text']), []);
  });

  test('test_page_xml_keeps_alternate_line_readings', (t) => {
    const xml = PAGE_XML.replace('<Unicode>Мѣщанинъ Иванъ Пе-</Unicode></TextEquiv>',
      '<Unicode>Мѣщанинъ Иванъ Пе-</Unicode></TextEquiv><TextEquiv><Unicode>Сынъ Пе-</Unicode></TextEquiv>');
    assert.deepEqual(readLines(write(tempDir(t), 'alternates.xml', xml), ['text'])[0], ['Мѣщанинъ Иванъ Пе-', 'Сынъ Пе-']);
  });

  test('test_xml_does_not_combine_multiple_pages', (t) => {
    assert.throws(() => readLines(write(tempDir(t), 'pages.xml', '<alto><Layout><Page/><Page/></Layout></alto>'), ['text']), /одну страницу/);
  });
});

describe('Search', () => {
  test('test_hyphenated_name_is_joined_across_lines', () => {
    assert.ok(searchable([['Иванъ Пе-'], ['тровъ']]).map(([normalized]) => normalized).includes('иванпетров'));
  });

  test('test_hyphenated_reading_can_join_an_alternate_next_line', () => {
    const result = searchPage('p1', [['Сидор-'], ['тьк', 'чук']], parseTerms(['Сидорчук']), 0);
    assert.ok('Сидорчук' in result.terms);
  });

  test('test_terms_with_variants_and_ranking', () => {
    const terms = parseTerms(['Сидорчук|Сидорчик', 'Петров', 'Марфа']);
    const full = searchPage('a', [['Мѣщанинъ Иванъ Пе-'], ['тровъ Сидарчукъ']], terms, null);
    const partial = searchPage('b', [['Марѳа Кузьмина']], terms, null);
    assert.deepEqual(new Set(Object.keys(full.terms)), new Set(['Сидорчук', 'Петров']));
    assert.equal(full.terms['Сидорчук'][0], 1);
    const [a, b] = [score(full), score(partial)];
    assert.ok(a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]));
  });

  test('test_short_terms_are_rejected', () => {
    assert.throws(() => parseTerms(['Ия']), TermError);
  });

  test('test_duplicate_labels_or_normalized_terms_are_rejected', () => {
    for (const values of [['Петров', 'Петровъ'], ['Иван|Пётр', 'Иван|Егор']]) assert.throws(() => parseTerms(values), TermError);
  });

  test('test_cli_reports_pages_without_text_and_min_terms', async (t) => {
    const root = tempDir(t);
    write(root, '0001.txt', 'Сынъ Петръ\nотецъ Иванъ Сидорчукъ\n');
    write(root, '0002.txt', 'Дочь Марія\n');
    write(root, '0003.txt', '');
    const { result } = await run([root, '--term', 'Сидорчук', '--term', 'Петр', '--min-terms', '2', '--json']);
    assert.equal(result.pages_total, 3);
    assert.deepEqual(result.pages_without_text, [path.join(root, '0003.txt')]);
    assert.deepEqual(result.matches.map((match) => match.page), ['0001']);
  });

  test('test_cli_reports_partial_failure_and_preserves_valid_results', async (t) => {
    const root = tempDir(t);
    const good = write(root, 'good.txt', 'Петров');
    write(root, 'bad.json', '{"lines": 17}');
    const { status, result } = await run([root, path.join(root, 'missing.txt'), '--term', 'Петров', '--json']);
    assert.equal(status, 1);
    assert.equal(result.pages_with_text, 1);
    assert.equal(result.pages_failed.length, 1);
    assert.equal(result.input_errors.length, 1);
    assert.equal(result.matches[0].source_file, good);
  });

  test('test_cli_rejects_unpaired_surrogates_and_keeps_other_pages', async (t) => {
    const root = tempDir(t);
    write(root, 'good.txt', 'Петров');
    write(root, 'string.json', '{"lines": ["Петров\\ud800"]}');
    write(root, 'field.json', '{"lines": [{"text": "Петров\\ud800"}]}');
    const { status, result } = await run([root, '--term', 'Петров', '--json']);
    assert.equal(status, 1);
    assert.equal(result.pages_with_text, 1);
    assert.equal(result.pages_failed.length, 2);
    assert.equal(result.pages_matched, 1);
  });

  test('test_cli_deduplicates_files_and_distinguishes_matching_basenames', async (t) => {
    const directory = tempDir(t);
    const paths = ['a', 'b'].map((name) => {
      fs.mkdirSync(path.join(directory, name));
      return write(path.join(directory, name), '0001.txt', 'Петров');
    });
    const { status, result } = await run([path.dirname(paths[0]), paths[0], paths[1], '--term', 'Петров', '--top', '1', '--json']);
    assert.equal(status, 0);
    assert.equal(result.pages_total, 2);
    assert.deepEqual(new Set(result.files_with_text), new Set(paths));
    assert.equal(result.pages_matched, 2);
    assert.equal(result.matches_shown, 1);
  });

  test('test_cli_rejects_invalid_numeric_options', async () => {
    for (const flags of [['--top', '-1'], ['--min-terms', '0'], ['--min-terms', '2'], ['--max-edits', '-1']]) {
      await assert.rejects(main(['unused.txt', '--term', 'Петров', ...flags], captureIo()),
        (error) => error instanceof CliExit && error.code === 2, flags.join(' '));
    }
  });
});

// --- Латинские термины, страницы TXT и папки без страниц (upstream 1.80) ---

describe('Upstream180', () => {
  test('test_txt_accepts_a_page_terminator_but_not_multiple_pages', (t) => {
    const root = tempDir(t);
    assert.deepEqual(readLines(write(root, 'page.txt', 'Cedarville\nMaplebrook\n\f\n'), ['text']), [['Cedarville'], ['Maplebrook']]);
    for (const content of ['Cedarville\n\fMaplebrook\n\f', '\fMaplebrook', 'Cedarville\f\f']) {
      assert.throws(() => readLines(write(root, 'pages.txt', content), ['text']), /одну страницу/, JSON.stringify(content));
    }
  });

  test('test_multi_term_page_hit_preserves_separate_matching_lines', async (t) => {
    const page = write(tempDir(t), '0001.txt', 'Акт 1: отец Илья.\nАкт 2: мать Анна.\nАкт 3: деревня Лесная.\n');
    const { status, result } = await run([page, '--term', 'Илья', '--term', 'Анна', '--term', 'Лесная', '--min-terms', '3', '--max-edits', '0', '--json']);
    assert.equal(status, 0);
    assert.equal(result.pages_matched, 1);
    const { terms } = result.matches[0];
    assert.ok(terms['Илья'].line.includes('Акт 1'));
    assert.ok(terms['Анна'].line.includes('Акт 2'));
    assert.ok(terms['Лесная'].line.includes('Акт 3'));
  });

  test('test_cli_reports_directory_without_recognized_pages', async (t) => {
    const root = tempDir(t);
    const good = write(root, 'good.txt', 'Петров');
    const scans = path.join(root, 'scans');
    fs.mkdirSync(scans);
    fs.writeFileSync(path.join(scans, 'page.jpg'), '');
    const { status, result } = await run([root, scans, '--term', 'Петров', '--json']);
    let only;
    try {
      only = (await run([scans, '--term', 'Петров', '--json'])).status;
    } catch (error) {
      assert.ok(error instanceof CliExit, String(error));
      only = error.code;
    }
    assert.equal(only, 2);
    assert.equal(status, 1);
    assert.equal(result.pages_total, 1);
    assert.equal(result.matches[0].source_file, good);
    assert.equal(result.input_errors.length, 1);
    assert.ok(result.input_errors[0].includes(scans));
  });

  test('test_latin_terms_keep_all_letters', () => {
    assert.equal(normalizeLatin('Wiese'), 'wiese');
    assert.equal(normalizeLatin('Józef Wiśniewski'), 'jozefwisniewski');
    assert.equal(normalizeLatin('Grzegorz Małecki, Strauß'), 'grzegorzmaleckistrauss');
    assert.ok(isLatinTerm('Wiese'));
    assert.ok(isLatinTerm('Kowalewski'));
    assert.ok(!isLatinTerm('Визе'));
    const terms = parseTerms(['Wiese', 'Grzegorz', 'Schwarz']);
    assert.deepEqual(terms.map((term) => term.latin_patterns), [['wiese'], ['grzegorz'], ['schwarz']]);
    assert.deepEqual(terms.map((term) => term.patterns), [[], [], []]);
  });

  test('test_latin_term_finds_latin_record_without_false_positive', () => {
    const terms = parseTerms(['Wiese', 'Rosenstein']);
    const hit = searchPage('1', [['Johann Wiese und Maria geb. Rosenstein']], terms, null);
    assert.deepEqual(new Set(Object.keys(hit.terms)), new Set(['Wiese', 'Rosenstein']));
    assert.equal(hit.terms.Wiese[0], 0);
    assert.deepEqual(searchPage('2', [['Getauft: Anna, Tochter des Peter Ziegel und Maria']], terms, null).terms, {});
  });

  test('test_latin_term_tolerates_ocr_errors_and_polish_adjective_endings', () => {
    const hit = searchPage('1', [['Maria geb. Rosenstain'], ['Józefa Wisniewska']], parseTerms(['Rosenstein', 'Wiśniewski']), null);
    assert.equal(hit.terms.Rosenstein[0], 1);
    assert.equal(hit.terms['Wiśniewski'][0], 0);
  });

  test('test_mixed_variants_search_both_scripts', () => {
    const terms = parseTerms(['Визе|Wiese']);
    assert.deepEqual(terms[0].patterns, ['визе']);
    assert.deepEqual(terms[0].latin_patterns, ['wiese']);
    assert.ok(Object.keys(searchPage('1', [['Иоганнъ Визе']], terms, null).terms).length);
    assert.ok(Object.keys(searchPage('2', [['Johann Wiese']], terms, null).terms).length);
  });

  test('test_cyrillic_term_still_reads_latin_homoglyphs', () => {
    assert.ok(Object.keys(searchPage('1', [['Пeтpoв']], parseTerms(['Петров']), null).terms).length);
  });

  test('test_latin_normalization_does_not_join_around_other_letters', () => {
    const terms = parseTerms(['Wiese']);
    for (const raw of ['Wie Москва se', 'WieМоскваse']) {
      assert.deepEqual(searchPage('p', [[raw]], terms, 0).terms, {}, raw);
      assert.deepEqual(searchPage('p', [[raw]], terms, null).terms, {}, raw);
    }
    assert.deepEqual(searchPage('p', [['Wie Москва-'], ['se']], terms, 0).terms, {});
    assert.notEqual(normalizeLatin('Đore'), normalizeLatin('ore'));
    assert.deepEqual(searchPage('p', [['ore']], parseTerms(['Đore']), 0).terms, {});
  });

  test('test_compatibility_and_decomposed_latin_terms_match', () => {
    for (const query of ['Ｗｉｅｓｅ', '𝑾𝒊𝒆𝒔𝒆', 'Wiese']) {
      const [term] = parseTerms([query]);
      assert.deepEqual(term.latin_patterns, ['wiese'], query);
      assert.equal(searchPage('p', [['Wiese']], [term], 0).terms[query][0], 0, query);
    }
    const query = 'Wis\u0301niewski';
    assert.equal(searchPage('p', [['Wiśniewski']], parseTerms([query]), 0).terms[query][0], 0);
  });

  test('test_latin_majority_cyrillic_confusables_keep_existing_path', () => {
    const [term] = parseTerms(['Пeтpob']);
    assert.deepEqual(term.patterns, ['петров']);
    assert.deepEqual(term.latin_patterns, []);
    assert.equal(searchPage('p', [['Петров']], [term], 0).terms[term.label][0], 0);
  });

  test('test_cli_latin_json_keeps_raw_evidence_and_effective_limits', async (t) => {
    const root = tempDir(t);
    const raw = 'Johann Wiese und Maria';
    write(root, 'hit.txt', raw);
    write(root, 'miss.txt', 'Wie Москва se');
    const { status, result } = await run([root, '--term', 'Ｗｉｅｓｅ', '--max-edits', '0', '--json']);
    assert.equal(status, 0);
    assert.equal(result.pages_matched, 1);
    assert.deepEqual(result.terms[0].latin_patterns, ['wiese']);
    assert.deepEqual(result.terms[0].edit_limits, { wiese: 0 });
    assert.deepEqual(result.matches[0].terms['Ｗｉｅｓｅ'], { edits: 0, line: raw });
  });
});
