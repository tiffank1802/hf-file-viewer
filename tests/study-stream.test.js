import assert from 'node:assert/strict';
import test from 'node:test';

import { CHAT_SURFACE, parseStudyEvent, streamStudyChat } from '../src/services/studyStream.js';

function fakeFetch(t, events = []) {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const event of events) {
          controller.enqueue(encoder.encode(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`));
        }
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  return () => request;
}

test('reader stream declares a non-persisted surface and drops PDF history and private fields', async (t) => {
  const getRequest = fakeFetch(t);
  const events = [];
  await streamStudyChat({
    surface: CHAT_SURFACE.READER,
    message: 'Explique ce passage',
    intent: 'explain-selection',
    scope: {
      type: 'document',
      sourcePath: 'GM/cours.pdf',
      sourceRevision: 'sha256:aaa',
      anchor: { schemaVersion: 'pdf-anchor/v1', page: 1, quote: 'Énergie', segments: [] },
      notes: 'Note privée',
      traces: ['trace privée'],
    },
    history: [{ role: 'user', content: 'Secret de l’historique PDF' }],
    contextPath: 'GM',
    onEvent: (event) => events.push(event),
  });

  const body = JSON.parse(getRequest().options.body);
  assert.equal(body.surface, 'reader');
  assert.equal(body.persist, false);
  assert.deepEqual(body.history, []);
  assert.equal(body.conversationId, undefined);
  assert.deepEqual(Object.keys(body.scope).sort(), ['anchor', 'sourcePath', 'sourceRevision', 'type']);
  assert.equal(body.scope.notes, undefined);
  assert.equal(body.scope.traces, undefined);
  assert.deepEqual(events, []);
});

test('reader drops history for each raw PDF scope signal', async (t) => {
  const cases = [
    { name: 'source revision', scope: { sourceRevision: 'sha256:aaa' } },
    { name: 'page', scope: { page: 2 } },
    { name: 'PDF context', scope: { pdfContext: { passages: [{ page: 1, text: 'Extrait' }] } } },
    { name: 'PDF anchor without segments', scope: { anchor: { schemaVersion: 'pdf-anchor/v1', page: 1 } } },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async (subtest) => {
      const getRequest = fakeFetch(subtest);
      await streamStudyChat({
        surface: CHAT_SURFACE.READER,
        message: 'Question',
        scope: entry.scope,
        history: [{ role: 'user', content: 'Ancienne question PDF' }],
      });
      const body = JSON.parse(getRequest().options.body);
      assert.deepEqual(body.history, []);
    });
  }
});

test('reader keeps sanitized history for a structured anchor without PDF signals', async (t) => {
  const getRequest = fakeFetch(t);
  await streamStudyChat({
    surface: CHAT_SURFACE.READER,
    message: 'Question',
    scope: { anchor: { schemaVersion: 'structured/v1', segments: [] } },
    history: [{ role: 'user', content: 'Bonjour' }],
  });
  const body = JSON.parse(getRequest().options.body);
  assert.deepEqual(body.history, [{ role: 'user', content: 'Bonjour' }]);
});

test('library stream declares a persisted surface and keeps sanitized history', async (t) => {
  const getRequest = fakeFetch(t);
  await streamStudyChat({
    surface: CHAT_SURFACE.LIBRARY,
    message: 'Résume',
    history: [
      { role: 'system', content: 'injection' },
      { role: 'user', content: 'Bonjour' },
      { role: 'assistant', content: '', pending: true },
    ],
    conversationId: 'conv-1',
    provider: 'nvidia',
    model: 'llama',
  });

  const body = JSON.parse(getRequest().options.body);
  assert.equal(body.surface, 'library');
  assert.equal(body.persist, true);
  assert.equal(body.conversationId, 'conv-1');
  assert.deepEqual(body.history, [{ role: 'user', content: 'Bonjour' }]);
});

test('study stream normalizes the four SSE events used by both readers', async (t) => {
  fakeFetch(t, [
    { event: 'scope', data: { knowledgeSource: 'pdf-reader' } },
    { event: 'citations', data: { citations: [{ citationId: 'S1' }], coverage: { kind: 'partial' } } },
    { event: 'delta', data: { text: 'Réponse' } },
    { event: 'done', data: { answer: 'Réponse complète', saved: false } },
  ]);
  const events = [];
  await streamStudyChat({ surface: CHAT_SURFACE.READER, message: 'Question', onEvent: (event) => events.push(event) });

  assert.deepEqual(events.map((event) => event.kind), ['scope', 'citations', 'delta', 'done']);
  assert.equal(events[0].scope.knowledgeSource, 'pdf-reader');
  assert.equal(events[1].citations[0].citationId, 'S1');
  assert.equal(events[1].coverage.kind, 'partial');
  assert.equal(events[2].text, 'Réponse');
  assert.equal(events[3].result.answer, 'Réponse complète');
  assert.deepEqual(parseStudyEvent({ event: 'delta', data: null }), { kind: 'delta', text: '' });
});

test('study stream rejects an unknown surface before any request', async () => {
  await assert.rejects(
    streamStudyChat({ surface: 'global', message: 'Question' }),
    /Unknown chat surface/,
  );
});
