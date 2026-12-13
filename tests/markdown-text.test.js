import assert from 'node:assert/strict';
import test from 'node:test';

import { isSafeMarkdownUrl, parseMarkdownBlocks, tokenizeInline } from '../src/reader/markdownParse.js';

const text = (value) => ({ type: 'text', value });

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
  assert.deepEqual(parseMarkdownBlocks('- one\n- **two**'), [
    {
      type: 'list',
      ordered: false,
      items: [
        [text('one')],
        [{ type: 'strong', children: [text('two')] }],
      ],
    },
  ]);
  assert.deepEqual(parseMarkdownBlocks('1. one\n2. two'), [
    { type: 'list', ordered: true, items: [[text('one')], [text('two')]] },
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
    { type: 'list', ordered: false, items: [[text('item')]] },
  ]);
});
