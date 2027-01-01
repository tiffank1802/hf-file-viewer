import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyMarkdownWrap,
  buildAnswerGraph,
  groupFileParagraphs,
  isSafeMarkdownUrl,
  parseChartSpec,
  parseMarkdownBlocks,
  sanitizeSvgMarkup,
  toggleListPrefix,
  toggleMarkdownTask,
  tokenizeInline,
} from '../src/reader/markdownParse.js';

const text = (value) => ({ type: 'text', value });
const item = (value) => ({ task: null, inline: [text(value)] });

test('tokenizeInline parses strong, emphasis and code spans', () => {
  assert.deepEqual(tokenizeInline('**bold**'), [
    { type: 'strong', children: [text('bold')] },
  ]);
  assert.deepEqual(tokenizeInline('__bold__'), [
    { type: 'strong', children: [text('bold')] },
  ]);
  assert.deepEqual(tokenizeInline('*italic*'), [
    { type: 'emphasis', children: [text('italic')] },
  ]);
  assert.deepEqual(tokenizeInline('_italic_'), [
    { type: 'emphasis', children: [text('italic')] },
  ]);
  assert.deepEqual(tokenizeInline('a `code` b'), [
    text('a '),
    { type: 'code', value: 'code' },
    text(' b'),
  ]);
  assert.deepEqual(tokenizeInline('snake_case_word'), [text('snake_case_word')]);
});

test('tokenizeInline parses emphasis nested inside strong (one level)', () => {
  assert.deepEqual(tokenizeInline('**bold *it* end**'), [
    {
      type: 'strong',
      children: [
        text('bold '),
        { type: 'emphasis', children: [text('it')] },
        text(' end'),
      ],
    },
  ]);
});

test('tokenizeInline turns a single newline into a break token', () => {
  assert.deepEqual(tokenizeInline('line one\nline two'), [
    text('line one'),
    { type: 'break' },
    text('line two'),
  ]);
});

test('unclosed markers degrade to literal text', () => {
  assert.deepEqual(tokenizeInline('**bold'), [text('**bold')]);
  assert.deepEqual(tokenizeInline('*italic'), [text('*italic')]);
  assert.deepEqual(tokenizeInline('a `code'), [text('a `code')]);
  assert.deepEqual(tokenizeInline('[label](https://example.com'), [
    text('[label](https://example.com'),
  ]);
});

test('safe links become link tokens, unsafe ones stay literal', () => {
  assert.deepEqual(tokenizeInline('[docs](https://example.com/guide)'), [
    { type: 'link', label: 'docs', url: 'https://example.com/guide' },
  ]);
  assert.deepEqual(tokenizeInline('[mail](mailto:someone@example.com)'), [
    { type: 'link', label: 'mail', url: 'mailto:someone@example.com' },
  ]);
  assert.deepEqual(tokenizeInline('[local](/guide/page)'), [
    { type: 'link', label: 'local', url: '/guide/page' },
  ]);
  assert.deepEqual(tokenizeInline('[click](javascript:alert)'), [
    text('[click](javascript:alert)'),
  ]);
  assert.deepEqual(tokenizeInline('[click](data:text/html,hi)'), [
    text('[click](data:text/html,hi)'),
  ]);
  assert.deepEqual(tokenizeInline('[click](//evil.example/phish)'), [
    text('[click](//evil.example/phish)'),
  ]);
  assert.deepEqual(tokenizeInline('[click](vbscript:msgbox)'), [
    text('[click](vbscript:msgbox)'),
  ]);
  assert.deepEqual(tokenizeInline('[click](https://example.com/a b)'), [
    text('[click](https://example.com/a b)'),
  ]);
  assert.deepEqual(tokenizeInline('[click](relative/page)'), [
    text('[click](relative/page)'),
  ]);
});

test('isSafeMarkdownUrl accepts only http(s), mailto and root-relative URLs', () => {
  for (const url of [
    'https://example.com',
    'http://example.com/path?q=1',
    'HTTPS://EXAMPLE.COM',
    'mailto:someone@example.com',
    '/guide/page',
    '/',
  ]) {
    assert.equal(isSafeMarkdownUrl(url), true, url);
  }
  for (const url of [
    '',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html;base64,PHNjcmlwdD4=',
    'vbscript:msgbox',
    '//evil.example/phish',
    'relative/page',
    'https://example.com/a b',
    ' https://example.com',
    'https://example.com/\npath',
    'https://exa\u0001mple.com',
    'https://',
    'mailto:',
    'https:example.com',
    null,
    undefined,
    42,
  ]) {
    assert.equal(isSafeMarkdownUrl(url), false, String(url));
  }
});

test('parseMarkdownBlocks splits paragraphs on blank lines', () => {
  assert.deepEqual(parseMarkdownBlocks('First.\n\nSecond.'), [
    { type: 'paragraph', inline: [text('First.')] },
    { type: 'paragraph', inline: [text('Second.')] },
  ]);
  assert.deepEqual(parseMarkdownBlocks('one\ntwo'), [
    { type: 'paragraph', inline: [text('one'), { type: 'break' }, text('two')] },
  ]);
  assert.deepEqual(parseMarkdownBlocks(''), []);
  assert.deepEqual(parseMarkdownBlocks(null), []);
});

test('parseMarkdownBlocks parses headings levels 1 to 3 only', () => {
  assert.deepEqual(parseMarkdownBlocks('# Title'), [
    { type: 'heading', level: 1, inline: [text('Title')] },
  ]);
  assert.deepEqual(parseMarkdownBlocks('## Sub **bold**'), [
    { type: 'heading', level: 2, inline: [text('Sub '), { type: 'strong', children: [text('bold')] }] },
  ]);
  assert.deepEqual(parseMarkdownBlocks('### Deep'), [
    { type: 'heading', level: 3, inline: [text('Deep')] },
  ]);
  assert.deepEqual(parseMarkdownBlocks('#### Four'), [
    { type: 'paragraph', inline: [text('#### Four')] },
  ]);
});

test('parseMarkdownBlocks parses unordered and ordered lists', () => {
  // List item shape changed in v2: {task: null, inline:[...]} wrappers
  // replace the former bare token arrays; content is unchanged.
  assert.deepEqual(parseMarkdownBlocks('- one\n- **two**'), [
    {
      type: 'list',
      ordered: false,
      items: [
        item('one'),
        { task: null, inline: [{ type: 'strong', children: [text('two')] }] },
      ],
    },
  ]);
  assert.deepEqual(parseMarkdownBlocks('1. one\n2. two'), [
    { type: 'list', ordered: true, items: [item('one'), item('two')] },
  ]);
});

test('parseMarkdownBlocks keeps fenced code literal without inline parsing', () => {
  assert.deepEqual(parseMarkdownBlocks('```\n**not bold** [x](javascript:alert)\n```'), [
    { type: 'code', text: '**not bold** [x](javascript:alert)' },
  ]);
  assert.deepEqual(parseMarkdownBlocks('```js\nconst a = 1;\n```'), [
    { type: 'code', lang: 'js', text: 'const a = 1;' },
  ]);
  assert.deepEqual(parseMarkdownBlocks('```\nunclosed'), [
    { type: 'code', text: 'unclosed' },
  ]);
});

test('parseMarkdownBlocks parses blockquotes and thematic breaks', () => {
  assert.deepEqual(parseMarkdownBlocks('> quoted *words*'), [
    { type: 'blockquote', inline: [text('quoted '), { type: 'emphasis', children: [text('words')] }] },
  ]);
  assert.deepEqual(parseMarkdownBlocks('---'), [{ type: 'hr' }]);
  assert.deepEqual(parseMarkdownBlocks('***'), [{ type: 'hr' }]);
});

test('parseMarkdownBlocks stops a paragraph before a following block', () => {
  assert.deepEqual(parseMarkdownBlocks('Intro\n- item'), [
    { type: 'paragraph', inline: [text('Intro')] },
    { type: 'list', ordered: false, items: [item('item')] },
  ]);
});

test('parseMarkdownBlocks parses task items (- [ ], - [x], - [X], * [ ])', () => {
  assert.deepEqual(parseMarkdownBlocks('- [ ] todo\n- [x] done\n- [X] also done\n* [ ] starred'), [
    {
      type: 'list',
      ordered: false,
      items: [
        { task: true, checked: false, inline: [text('todo')] },
        { task: true, checked: true, inline: [text('done')] },
        { task: true, checked: true, inline: [text('also done')] },
        { task: true, checked: false, inline: [text('starred')] },
      ],
    },
  ]);
  // Mixed lists keep the task/null distinction per item, inline parsing
  // still applies to the task label, and ordered items are never tasks.
  assert.deepEqual(parseMarkdownBlocks('- plain\n- [ ] **bold** task'), [
    {
      type: 'list',
      ordered: false,
      items: [
        item('plain'),
        { task: true, checked: false, inline: [{ type: 'strong', children: [text('bold')] }, text(' task')] },
      ],
    },
  ]);
  assert.deepEqual(parseMarkdownBlocks('1. [ ] not a task'), [
    { type: 'list', ordered: true, items: [{ task: null, inline: [text('[ ] not a task')] }] },
  ]);
  assert.deepEqual(parseMarkdownBlocks('- [ ]'), [
    { type: 'list', ordered: false, items: [{ task: true, checked: false, inline: [] }] },
  ]);
});

test('toggleMarkdownTask rewrites the nth task marker only', () => {
  const source = '- [ ] first\nplain\n- [x] second\n* [X] third';
  assert.equal(toggleMarkdownTask(source, 0, true), '- [x] first\nplain\n- [x] second\n* [X] third');
  assert.equal(toggleMarkdownTask(source, 1, false), '- [ ] first\nplain\n- [ ] second\n* [X] third');
  assert.equal(toggleMarkdownTask(source, 2, false), '- [ ] first\nplain\n- [x] second\n* [ ] third');
  assert.equal(toggleMarkdownTask(source, 3, true), source, 'out of range is unchanged');
  assert.equal(toggleMarkdownTask(source, -1, true), source);
  assert.equal(toggleMarkdownTask(source, 1.5, true), source);
  assert.equal(toggleMarkdownTask('  - [ ] indented', 0, true), '  - [x] indented');
  assert.equal(toggleMarkdownTask('no tasks here', 0, true), 'no tasks here');
  assert.equal(toggleMarkdownTask(null, 0, true), '');
});

test('applyMarkdownWrap wraps, unwraps and clamps selections', () => {
  assert.deepEqual(applyMarkdownWrap('say hi there', 4, 6, '**'), {
    text: 'say **hi** there',
    selStart: 6,
    selEnd: 8,
  });
  assert.deepEqual(applyMarkdownWrap('say **hi** there', 6, 8, '**'), {
    text: 'say hi there',
    selStart: 4,
    selEnd: 6,
  });
  // Selection including the markers unwraps them too.
  assert.deepEqual(applyMarkdownWrap('say **hi** there', 4, 10, '**'), {
    text: 'say hi there',
    selStart: 4,
    selEnd: 6,
  });
  assert.deepEqual(applyMarkdownWrap('hello', -5, 99, '**'), {
    text: '**hello**',
    selStart: 2,
    selEnd: 7,
  });
  assert.deepEqual(applyMarkdownWrap('hello', 1, 3, '_'), {
    text: 'h_el_lo',
    selStart: 2,
    selEnd: 4,
  });
  // A marker that is only on one side is not an unwrap.
  assert.deepEqual(applyMarkdownWrap('**hi there', 2, 4, '**'), {
    text: '****hi** there',
    selStart: 4,
    selEnd: 6,
  });
  assert.deepEqual(applyMarkdownWrap('hi', 0, 2, ''), { text: 'hi', selStart: 0, selEnd: 2 });
  assert.deepEqual(applyMarkdownWrap('hi', 5, 1, '*'), {
    text: 'h*i*',
    selStart: 2,
    selEnd: 3,
  });
});

test('toggleListPrefix adds/removes the prefix on touched lines', () => {
  assert.deepEqual(toggleListPrefix('a\nb', 0, 3), {
    text: '- a\n- b',
    selStart: 2,
    selEnd: 7,
  });
  assert.deepEqual(toggleListPrefix('- a\n- b', 0, 7), {
    text: 'a\nb',
    selStart: 0,
    selEnd: 3,
  });
  assert.deepEqual(toggleListPrefix('- a\nb', 0, 5), {
    text: 'a\n- b',
    selStart: 0,
    selEnd: 5,
  });
  // Partial selection on the second line only.
  assert.deepEqual(toggleListPrefix('a\nb', 2, 3), {
    text: 'a\n- b',
    selStart: 4,
    selEnd: 5,
  });
  // Partial selection inside one line: selStart follows the insertion.
  assert.deepEqual(toggleListPrefix('hello', 2, 5), {
    text: '- hello',
    selStart: 4,
    selEnd: 7,
  });
  // Cursor (empty selection) inside the prefix being removed.
  assert.deepEqual(toggleListPrefix('- hello', 1, 1), {
    text: 'hello',
    selStart: 0,
    selEnd: 0,
  });
  // Custom prefix, and indices are clamped.
  assert.deepEqual(toggleListPrefix('> quote', 0, 99, '> '), {
    text: 'quote',
    selStart: 0,
    selEnd: 5,
  });
});

test('parseMarkdownBlocks converts chart/svg/html fences to artifact blocks', () => {
  assert.deepEqual(parseMarkdownBlocks('```chart Ventes 2024\n{"type":"bar","data":[]}\n```'), [
    { type: 'artifact', kind: 'chart', title: 'Ventes 2024', code: '{"type":"bar","data":[]}' },
  ]);
  assert.deepEqual(parseMarkdownBlocks('```svg Schéma simple\n<svg></svg>\n```'), [
    { type: 'artifact', kind: 'svg', title: 'Schéma simple', code: '<svg></svg>' },
  ]);
  assert.deepEqual(parseMarkdownBlocks('```html Mon aperçu\n<p>x</p>\n```'), [
    { type: 'artifact', kind: 'html', title: 'Mon aperçu', code: '<p>x</p>' },
  ]);
  // The first info word is matched case-insensitively; the title defaults
  // to '' and keeps the rest of the info string.
  assert.deepEqual(parseMarkdownBlocks('```CHART\n{}\n```'), [
    { type: 'artifact', kind: 'chart', title: '', code: '{}' },
  ]);
  assert.deepEqual(parseMarkdownBlocks('```svg\n<svg/>\n```'), [
    { type: 'artifact', kind: 'svg', title: '', code: '<svg/>' },
  ]);
  // Other fences keep the plain code block shape exactly as before.
  assert.deepEqual(parseMarkdownBlocks('```js\nconst a = 1;\n```'), [
    { type: 'code', lang: 'js', text: 'const a = 1;' },
  ]);
  assert.deepEqual(parseMarkdownBlocks('```chartreuse\nx\n```'), [
    { type: 'code', lang: 'chartreuse', text: 'x' },
  ]);
  // An unclosed artifact fence still yields its collected code.
  assert.deepEqual(parseMarkdownBlocks('```html\n<p>ouvert'), [
    { type: 'artifact', kind: 'html', title: '', code: '<p>ouvert' },
  ]);
});

test('artifact fence titles are clipped to 80 runes', () => {
  const [block] = parseMarkdownBlocks(`\`\`\`chart ${'x'.repeat(100)}\n{}\n\`\`\``);
  assert.equal(block.type, 'artifact');
  assert.equal(block.title, 'x'.repeat(80));
  assert.equal(Array.from(block.title).length, 80);
  const [accented] = parseMarkdownBlocks(`\`\`\`svg ${'é'.repeat(90)}\n<svg/>\n\`\`\``);
  assert.equal(accented.title, 'é'.repeat(80));
});

test('tokenizeInline parses explicit [[file:path]] markers', () => {
  assert.deepEqual(tokenizeInline('Voir [[file:GM/cours.pdf]] ici'), [
    text('Voir '),
    { type: 'file', path: 'GM/cours.pdf' },
    text(' ici'),
  ]);
  // The path is trimmed; inner spaces (real bucket paths) are preserved.
  assert.deepEqual(tokenizeInline('[[file: GM/3A GM/cours.pdf ]]'), [
    { type: 'file', path: 'GM/3A GM/cours.pdf' },
  ]);
  // `..` segments are rejected and the whole marker stays literal —
  // the inner path is not bare-detected either.
  assert.deepEqual(tokenizeInline('[[file:../secret.pdf]]'), [
    text('[[file:../secret.pdf]]'),
  ]);
  assert.deepEqual(tokenizeInline('[[file:GM/../secret.pdf]]'), [
    text('[[file:GM/../secret.pdf]]'),
  ]);
  assert.deepEqual(tokenizeInline('[[file:]]'), [text('[[file:]]')]);
});

test('tokenizeInline converts bucket-file links to file tokens', () => {
  assert.deepEqual(tokenizeInline('[le cours](/read?path=GM%2Fcours.pdf)'), [
    { type: 'file', path: 'GM/cours.pdf', label: 'le cours' },
  ]);
  assert.deepEqual(tokenizeInline('[poly](/api/file?path=GM%2F3A%20GM%2Fpoly.pdf&download=1)'), [
    { type: 'file', path: 'GM/3A GM/poly.pdf', label: 'poly' },
  ]);
  assert.deepEqual(tokenizeInline('[page](/read?path=GM%2Fcours.pdf&page=3)'), [
    { type: 'file', path: 'GM/cours.pdf', label: 'page' },
  ]);
  // A relative bucket path with a known document extension.
  assert.deepEqual(tokenizeInline('[exo](GM/exos/exo1.pdf)'), [
    { type: 'file', path: 'GM/exos/exo1.pdf', label: 'exo' },
  ]);
  assert.deepEqual(tokenizeInline('[tableur](GM/data.csv)'), [
    { type: 'file', path: 'GM/data.csv', label: 'tableur' },
  ]);
  // External destinations keep the link token, even for .pdf URLs.
  assert.deepEqual(tokenizeInline('[site](https://example.com/cours.pdf)'), [
    { type: 'link', label: 'site', url: 'https://example.com/cours.pdf' },
  ]);
  // Protocol-relative and `..` relative destinations stay literal.
  assert.deepEqual(tokenizeInline('[x](//evil.example/cours.pdf)'), [
    text('[x](//evil.example/cours.pdf)'),
  ]);
  assert.deepEqual(tokenizeInline('[secret](../secret.pdf)'), [
    text('[secret](../secret.pdf)'),
  ]);
});

test('tokenizeInline detects bare bucket paths in plain text', () => {
  assert.deepEqual(tokenizeInline('Voir GM/cours/poly.pdf ici'), [
    text('Voir '),
    { type: 'file', path: 'GM/cours/poly.pdf' },
    text(' ici'),
  ]);
  assert.deepEqual(tokenizeInline('GM/cours/poly.pdf'), [
    { type: 'file', path: 'GM/cours/poly.pdf' },
  ]);
  assert.deepEqual(tokenizeInline('(GM/cours/poly.pdf)'), [
    text('('),
    { type: 'file', path: 'GM/cours/poly.pdf' },
    text(')'),
  ]);
  assert.deepEqual(tokenizeInline('«GM/cours/poly.pdf»'), [
    text('«'),
    { type: 'file', path: 'GM/cours/poly.pdf' },
    text('»'),
  ]);
  // A sentence-final period is not part of the path.
  assert.deepEqual(tokenizeInline('Voir GM/cours/poly.pdf.'), [
    text('Voir '),
    { type: 'file', path: 'GM/cours/poly.pdf' },
    text('.'),
  ]);
  // Accented segments and uppercase extensions are accepted.
  assert.deepEqual(tokenizeInline('Voir GM/Mécanique/solides.PDF'), [
    text('Voir '),
    { type: 'file', path: 'GM/Mécanique/solides.PDF' },
  ]);
  // Detection also applies to text tokens nested in strong emphasis.
  assert.deepEqual(tokenizeInline('**GM/cours/poly.pdf**'), [
    { type: 'strong', children: [{ type: 'file', path: 'GM/cours/poly.pdf' }] },
  ]);
});

test('tokenizeInline does not bare-detect in code, link labels or URLs', () => {
  assert.deepEqual(tokenizeInline('`GM/cours/poly.pdf`'), [
    { type: 'code', value: 'GM/cours/poly.pdf' },
  ]);
  assert.deepEqual(parseMarkdownBlocks('```\nGM/cours/poly.pdf\n```'), [
    { type: 'code', text: 'GM/cours/poly.pdf' },
  ]);
  assert.deepEqual(tokenizeInline('[GM/cours/poly.pdf](https://example.com)'), [
    { type: 'link', label: 'GM/cours/poly.pdf', url: 'https://example.com' },
  ]);
  assert.deepEqual(tokenizeInline('https://example.com/GM/cours/poly.pdf'), [
    text('https://example.com/GM/cours/poly.pdf'),
  ]);
  // A single filename without a directory segment is not a bare path.
  assert.deepEqual(tokenizeInline('Voir poly.pdf'), [text('Voir poly.pdf')]);
});

test('tokenizeInline rejects bare paths that are too long or contain controls', () => {
  const longSegmentPath = `${'a'.repeat(121)}/poly.pdf`;
  assert.deepEqual(tokenizeInline(`Voir ${longSegmentPath}`), [
    text(`Voir ${longSegmentPath}`),
  ]);
  const longTotalPath = `${'seg/'.repeat(260)}file.pdf`;
  assert.ok(Array.from(longTotalPath).length > 1024);
  assert.deepEqual(tokenizeInline(`Voir ${longTotalPath}`), [
    text(`Voir ${longTotalPath}`),
  ]);
  const withControl = 'GM/cou\u0001rs/poly.pdf';
  assert.deepEqual(tokenizeInline(`Voir ${withControl}`), [
    text(`Voir ${withControl}`),
  ]);
  // A `..` segment rejects the whole candidate, suffix included.
  assert.deepEqual(tokenizeInline('Voir GM/../secret/poly.pdf'), [
    text('Voir GM/../secret/poly.pdf'),
  ]);
});

test('tokenizeInline preserves ordering around file references', () => {
  assert.deepEqual(
    tokenizeInline('Avant **gras** [[file:GM/a.pdf]] puis GM/b/c.pdf et [lien](https://example.com) fin'),
    [
      text('Avant '),
      { type: 'strong', children: [text('gras')] },
      text(' '),
      { type: 'file', path: 'GM/a.pdf' },
      text(' puis '),
      { type: 'file', path: 'GM/b/c.pdf' },
      text(' et '),
      { type: 'link', label: 'lien', url: 'https://example.com' },
      text(' fin'),
    ],
  );
});

test('parseChartSpec accepts valid specs and defaults the type to bar', () => {
  assert.deepEqual(parseChartSpec('{"data":[{"label":"A","value":2}]}'), {
    ok: true,
    spec: { type: 'bar', data: [{ label: 'A', value: 2 }] },
  });
  assert.deepEqual(
    parseChartSpec(JSON.stringify({
      type: 'line',
      data: [{ label: 'A', value: 0 }, { label: 'B', value: 1.5 }],
    })),
    { ok: true, spec: { type: 'line', data: [{ label: 'A', value: 0 }, { label: 'B', value: 1.5 }] } },
  );
  assert.deepEqual(
    parseChartSpec(JSON.stringify({ type: 'PIE', data: [{ label: 'A', value: 3 }] })),
    { ok: true, spec: { type: 'pie', data: [{ label: 'A', value: 3 }] } },
  );
});

test('parseChartSpec rejects invalid specs', () => {
  const invalid = [
    'not json',
    '{"data":[{"label":"A","value":NaN}]}',
    '[]',
    'null',
    '"bar"',
    JSON.stringify({ type: 'area', data: [{ label: 'A', value: 1 }] }),
    JSON.stringify({ type: 42, data: [{ label: 'A', value: 1 }] }),
    JSON.stringify({ data: [] }),
    JSON.stringify({
      data: Array.from({ length: 13 }, (_, index) => ({ label: `P${index}`, value: index })),
    }),
    JSON.stringify({ data: [{ label: 'A', value: -1 }] }),
    JSON.stringify({ data: [{ label: 'A', value: '1' }] }),
    JSON.stringify({ data: [{ label: 1, value: 1 }] }),
    JSON.stringify({ data: [{ value: 1 }] }),
    '{"data":[{"label":"A","value":1e999}]}',
    JSON.stringify({ data: [null] }),
    JSON.stringify({ data: [['A', 1]] }),
  ];
  for (const input of invalid) {
    const result = parseChartSpec(input);
    assert.equal(result.ok, false, input);
    assert.equal(typeof result.error, 'string', input);
    assert.equal(result.spec, undefined, input);
  }
});

test('sanitizeSvgMarkup fails closed without DOMParser (node)', () => {
  // node:test has no DOMParser global; the sanitizer must refuse rather
  // than pass markup through. DOM-dependent output assertions are kept
  // out of this suite on purpose.
  assert.deepEqual(sanitizeSvgMarkup('<svg><rect x="1" y="1" width="10" height="10"/></svg>'), { ok: false });
  assert.deepEqual(sanitizeSvgMarkup('<svg><script>alert(1)</script></svg>'), { ok: false });
  assert.deepEqual(sanitizeSvgMarkup(null), { ok: false });
  assert.deepEqual(sanitizeSvgMarkup(''), { ok: false });
});

test('buildAnswerGraph nests items and paragraphs under their headings', () => {
  const graph = buildAnswerGraph('## Titre\n\n### Sous-titre\n\n- un\n- deux\n\nParagraphe final.');
  assert.equal(graph.length, 1);
  assert.equal(graph[0].text, 'Titre');
  assert.equal(graph[0].type, 'heading');
  assert.equal(graph[0].children.length, 1);
  const sub = graph[0].children[0];
  assert.equal(sub.text, 'Sous-titre');
  // The paragraph after the list stays under the last heading (stack).
  assert.deepEqual(sub.children.map((node) => node.text), ['un', 'deux', 'Paragraphe final.']);
  assert.deepEqual(buildAnswerGraph(''), []);
});

test('consecutive file-only paragraphs group into one compact list', () => {
  const text = 'Documents à ouvrir\n\n[[file:GM/a.pdf]]\n\n[[file:GM/b.docx]]\n\nFin.';
  const blocks = groupFileParagraphs(parseMarkdownBlocks(text));
  assert.deepEqual(blocks.map((block) => block.type), ['paragraph', 'file-group', 'paragraph']);
  assert.deepEqual(blocks[1].items.map((item) => item.path), ['GM/a.pdf', 'GM/b.docx']);

  const single = groupFileParagraphs(parseMarkdownBlocks('Voir [[file:GM/only.pdf]]'));
  assert.deepEqual(single.map((block) => block.type), ['paragraph']);

  const broken = groupFileParagraphs(parseMarkdownBlocks('[[file:GM/a.pdf]]\n\nentre\n\n[[file:GM/b.pdf]]'));
  assert.deepEqual(broken.map((block) => block.type), ['paragraph', 'paragraph', 'paragraph']);
});
