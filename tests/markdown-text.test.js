import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyMarkdownWrap,
  isSafeMarkdownUrl,
  parseMarkdownBlocks,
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
    { type: 'code', text: 'const a = 1;' },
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
