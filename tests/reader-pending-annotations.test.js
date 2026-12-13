import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';

// useReaderAnnotations imports the shared mutation queue created in
// parallel. Until that file lands, skip instead of failing the suite;
// once it exists, a broken import of the helper must fail loudly.
const queueExists = existsSync(new URL('../src/services/mutationQueue.js', import.meta.url));
let pendingAnnotationItems = null;
let importError = null;
if (queueExists) {
  try {
    ({ pendingAnnotationItems } = await import('../src/reader/useReaderAnnotations.js'));
  } catch (error) {
    importError = error;
  }
}

function helper(t) {
  if (!queueExists) {
    t.skip('src/services/mutationQueue.js not landed yet');
    return null;
  }
  assert.equal(
    typeof pendingAnnotationItems,
    'function',
    `pendingAnnotationItems should import from useReaderAnnotations.js${importError ? `: ${importError.message}` : ''}`,
  );
  return pendingAnnotationItems;
}

const anchor = {
  page: 3,
  blockId: 'b-energy',
  quote: 'énergie cinétique',
  rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.04 }],
};

function createOp(payload = {}) {
  return {
    type: 'annotation.create',
    payload: {
      sourcePath: 'GM/cours.pdf',
      artifactId: 'artifact-1',
      anchor,
      kind: 'note',
      color: 'pink',
      body: 'À relire',
      localId: 'local-1',
      ...payload,
    },
  };
}

test('pendingAnnotationItems maps a queued create to the annotation item shape', (t) => {
  const pendingAnnotationItemsFn = helper(t);
  if (!pendingAnnotationItemsFn) return;
  const items = pendingAnnotationItemsFn([createOp()], {
    sourcePath: 'GM/cours.pdf',
    annotationIdentity: 'artifact-1',
    pdfMode: false,
  });
  assert.deepEqual(items, [{
    id: 'local-1',
    pending: true,
    sourcePath: 'GM/cours.pdf',
    artifactId: 'artifact-1',
    anchor,
    kind: 'note',
    color: 'pink',
    body: 'À relire',
    status: 'active',
    page: 3,
    blockId: 'b-energy',
  }]);
});

test('pendingAnnotationItems derives page/blockId from the anchor and defaults kind/color/body', (t) => {
  const pendingAnnotationItemsFn = helper(t);
  if (!pendingAnnotationItemsFn) return;
  const [item] = pendingAnnotationItemsFn(
    [createOp({ anchor: { quote: 'passage' }, kind: undefined, color: undefined, body: undefined })],
    { sourcePath: 'GM/cours.pdf', annotationIdentity: 'artifact-1', pdfMode: false },
  );
  assert.equal(item.page, undefined);
  assert.equal(item.blockId, '');
  assert.equal(item.kind, 'highlight');
  assert.equal(item.color, 'yellow');
  assert.equal(item.body, '');
});

test('pendingAnnotationItems matches on sourceRevision in pdfMode and on artifactId otherwise', (t) => {
  const pendingAnnotationItemsFn = helper(t);
  if (!pendingAnnotationItemsFn) return;
  const op = createOp({ sourceRevision: 'rev-1', artifactId: 'artifact-1' });
  assert.equal(
    pendingAnnotationItemsFn([op], { sourcePath: 'GM/cours.pdf', annotationIdentity: 'rev-1', pdfMode: true }).length,
    1,
  );
  assert.deepEqual(
    pendingAnnotationItemsFn([op], { sourcePath: 'GM/cours.pdf', annotationIdentity: 'rev-2', pdfMode: true }),
    [],
  );
  assert.deepEqual(
    pendingAnnotationItemsFn([op], { sourcePath: 'GM/cours.pdf', annotationIdentity: 'rev-1', pdfMode: false }),
    [],
  );
  const [pdfItem] = pendingAnnotationItemsFn([op], {
    sourcePath: 'GM/cours.pdf',
    annotationIdentity: 'rev-1',
    pdfMode: true,
  });
  assert.equal(pdfItem.sourceRevision, 'rev-1');
  assert.equal('artifactId' in pdfItem, false);
});

test('pendingAnnotationItems excludes other sources and non-create ops', (t) => {
  const pendingAnnotationItemsFn = helper(t);
  if (!pendingAnnotationItemsFn) return;
  const ops = [
    createOp({ sourcePath: 'GM/autre.pdf' }),
    { type: 'annotation.update', payload: { id: 'local-1', patch: { body: 'x' } } },
    { type: 'annotation.delete', payload: { id: 'local-1' } },
    { type: 'favorite.create', payload: { sourcePath: 'GM/cours.pdf', artifactId: 'artifact-1', localId: 'local-9' } },
    createOp({ localId: 'local-2' }),
  ];
  const items = pendingAnnotationItemsFn(ops, {
    sourcePath: 'GM/cours.pdf',
    annotationIdentity: 'artifact-1',
    pdfMode: false,
  });
  assert.deepEqual(items.map((item) => item.id), ['local-2']);
  assert.deepEqual(pendingAnnotationItemsFn(null, { sourcePath: 'GM/cours.pdf', annotationIdentity: 'artifact-1' }), []);
  assert.deepEqual(pendingAnnotationItemsFn(ops, { annotationIdentity: 'artifact-1' }), []);
});
