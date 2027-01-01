import assert from 'node:assert/strict';
import test from 'node:test';

import {
  answerGraphToMermaid,
  buildAnswerGraph,
  isSafeReaderAssetUrl,
  parseMarkdownBlocks,
  sanitizeMermaidLabel,
  tokenizeInline,
} from '../src/reader/markdownParse.js';

test('sanitizeMermaidLabel neutralise guillemets, crochets, parenthèses, chevrons, pipe et retours ligne', () => {
  const dirty = 'Titre "spécial" [A] {B} (C) <script> | ligne1\nligne2 `code` #id';
  const clean = sanitizeMermaidLabel(dirty);
  assert.doesNotMatch(clean, /["[\]{}()<>|`#\n\r]/);
  assert.match(clean, /Titre 'spécial'/);
  assert.match(clean, /ligne1 ligne2/);
  assert.equal(sanitizeMermaidLabel('   '), '…');
});

test('answerGraphToMermaid génère un flowchart valide même avec labels spéciaux', () => {
  const md = [
    '# Introduction "complète" [v2]',
    '- Point (important) <A|B>',
    '```js',
    'const x = arr[0];',
    '```',
  ].join('\n');
  const nodes = buildAnswerGraph(md);
  const td = answerGraphToMermaid(nodes, 'TD');
  assert.match(td, /^flowchart TD/);
  assert.match(td, /g0\["Introduction 'complète' v2"\]:::heading/);
  assert.match(td, /g1\("Point important A B"\):::item/);
  assert.match(td, /g2\["const x = arr 0 ;"\]:::code/);
  assert.match(td, /g0 --> g1/);
  assert.match(td, /g0 --> g2/);

  const lr = answerGraphToMermaid(nodes, 'LR');
  assert.match(lr, /^flowchart LR/);
  assert.equal(answerGraphToMermaid([]), '');
});

test('parseMarkdownBlocks reconnaît mermaid, tableaux GFM et alertes GitHub', () => {
  const md = [
    '```mermaid Architecture',
    'flowchart LR',
    '  A --> B',
    '```',
    '',
    '| Col 1 | Col 2 |',
    '| --- | --- |',
    '| **Val 1** | Val 2 |',
    '',
    '> [!WARNING]',
    '> Attention aux limites.',
  ].join('\n');
  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0].type, 'artifact');
  assert.equal(blocks[0].kind, 'mermaid');
  assert.equal(blocks[0].title, 'Architecture');
  assert.match(blocks[0].code, /A --> B/);

  assert.equal(blocks[1].type, 'table');
  assert.equal(blocks[1].headers.length, 2);
  assert.equal(blocks[1].rows.length, 1);

  assert.equal(blocks[2].type, 'blockquote');
  assert.equal(blocks[2].alert, 'warning');
});

test('isSafeReaderAssetUrl et ![alt](url) n’acceptent QUE /api/reader/asset?', () => {
  const valid = '/api/reader/asset?path=GM%2Fa.pdf&artifact=art1&asset=fig1.png';
  assert.equal(isSafeReaderAssetUrl(valid), true);
  assert.equal(isSafeReaderAssetUrl('http://evil.test/x.png'), false);
  assert.equal(isSafeReaderAssetUrl('https://evil.test/x.png'), false);
  assert.equal(isSafeReaderAssetUrl('javascript:alert(1)'), false);
  assert.equal(isSafeReaderAssetUrl('data:image/svg+xml,<svg/>'), false);
  assert.equal(isSafeReaderAssetUrl('//evil.test/x.png'), false);
  assert.equal(isSafeReaderAssetUrl('/api/reader/asset?path=../secret'), false);

  const okTokens = tokenizeInline(`Voir ![Schéma 1](${valid})`);
  assert.ok(okTokens.some((t) => t.type === 'image' && t.url === valid && t.alt === 'Schéma 1'));

  for (const bad of [
    'http://evil.test/x.png',
    'https://evil.test/x.png',
    'javascript:alert(1)',
    'data:image/png;base64,AAA',
  ]) {
    const tokens = tokenizeInline(`![bad](${bad})`);
    assert.equal(tokens.some((t) => t.type === 'image'), false, `should reject ${bad}`);
  }
});
