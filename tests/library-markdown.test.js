import assert from 'node:assert/strict';
import test from 'node:test';

import { adaptLibraryMessage, documentsNotReferencedInText, mergeSessionEntries } from '../src/library/chatMarkdown.js';
import { parseMarkdownBlocks } from '../src/reader/markdownParse.js';

const text = (value) => ({ type: 'text', value });
const item = (value) => ({ task: null, inline: [text(value)] });

test('adaptLibraryMessage reads text, content and citations shapes', () => {
  const citations = [{ citationId: 'S1', page: 3 }];
  assert.deepEqual(adaptLibraryMessage({ text: 'Réponse', citations }), {
    text: 'Réponse',
    citations,
  });
  // Payloads that call the answer `content` adapt to the same shape.
  assert.deepEqual(adaptLibraryMessage({ content: 'Autre réponse' }), {
    text: 'Autre réponse',
    citations: [],
  });
  // `text` wins when both fields are present (LibraryChat patches text).
  assert.deepEqual(adaptLibraryMessage({ text: 'Texte', content: 'Contenu' }), {
    text: 'Texte',
    citations: [],
  });
  // Raw strings and unusable inputs degrade to an empty answer.
  assert.deepEqual(adaptLibraryMessage('chaîne brute'), { text: 'chaîne brute', citations: [] });
  assert.deepEqual(adaptLibraryMessage({ text: 'x', citations: 'non' }), { text: 'x', citations: [] });
  for (const input of [null, undefined, 42]) {
    assert.deepEqual(adaptLibraryMessage(input), { text: '', citations: [] });
  }
});

test('adapted library answers parse fenced code with the shared parser', () => {
  const adapted = adaptLibraryMessage({ content: 'Intro\n\n```js\nconst a = 1;\n```' });
  assert.deepEqual(parseMarkdownBlocks(adapted.text), [
    { type: 'paragraph', inline: [text('Intro')] },
    { type: 'code', lang: 'js', text: 'const a = 1;' },
  ]);
  // Artifact fences keep their shared block shape for the renderer.
  const artifact = adaptLibraryMessage({ text: '```chart Ventes\n{"type":"bar","data":[]}\n```' });
  assert.deepEqual(parseMarkdownBlocks(artifact.text), [
    { type: 'artifact', kind: 'chart', title: 'Ventes', code: '{"type":"bar","data":[]}' },
  ]);
});

test('adapted library answers parse strong and lists as markdown blocks', () => {
  const adapted = adaptLibraryMessage({ text: '**gras**\n\n- un\n- deux' });
  assert.deepEqual(parseMarkdownBlocks(adapted.text), [
    { type: 'paragraph', inline: [{ type: 'strong', children: [text('gras')] }] },
    { type: 'list', ordered: false, items: [item('un'), item('deux')] },
  ]);
});

test('mergeSessionEntries keeps one entry per conversation id', () => {
  const server = [
    { id: 'conv-1', title: 'Serveur' },
    { id: 'conv-1', title: 'Doublon serveur' },
    { id: 'conv-2', title: 'Deux' },
    { title: 'Sans id' },
  ];
  const merged = mergeSessionEntries(server, { id: 'conv-3', title: 'Nouveau' });
  assert.deepEqual(merged.map((item) => item.id), ['conv-3', 'conv-1', 'conv-2']);
  assert.equal(merged[1].title, 'Serveur', 'first server row wins on duplicate id');

  // An optimistic entry whose id is already listed never duplicates it.
  const existing = mergeSessionEntries(server, { id: 'conv-2', title: 'Optimiste' });
  assert.deepEqual(existing.map((item) => item.id), ['conv-1', 'conv-2']);
  assert.equal(existing[1].title, 'Deux');
  assert.deepEqual(mergeSessionEntries(null, null), []);
});

test('documentsNotReferencedInText drops cards already cited as chips', () => {
  const documents = [
    { path: 'GM/3A GM/S5/Ing.Vir/Notes.pdf' },
    { path: 'GM/3A GM/S5/Transmission/Cours.pdf' },
    { path: '' },
  ];
  assert.deepEqual(
    documentsNotReferencedInText(documents, 'Voir [[file:GM/3A GM/S5/Ing.Vir/Notes.pdf]]').map((doc) => doc.path),
    ['GM/3A GM/S5/Transmission/Cours.pdf', ''],
  );
  assert.deepEqual(
    documentsNotReferencedInText(documents, 'Cours.pdf est aussi ici').map((doc) => doc.path),
    ['GM/3A GM/S5/Ing.Vir/Notes.pdf', ''],
  );
  assert.equal(documentsNotReferencedInText(documents, '').length, 3);
  assert.deepEqual(documentsNotReferencedInText(null, 'x'), []);
});

test('citation markers stay plain text after parsing (renderer owns chips)', () => {
  // The parser is citation-agnostic: known and unknown [Sn] markers both
  // survive as text; the rendering layer decides chip vs literal text.
  const adapted = adaptLibraryMessage({ text: 'Source [S9] et [S1] ici' });
  assert.deepEqual(parseMarkdownBlocks(adapted.text), [
    { type: 'paragraph', inline: [text('Source [S9] et [S1] ici')] },
  ]);
});
