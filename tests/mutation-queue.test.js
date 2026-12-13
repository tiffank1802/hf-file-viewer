/**
 * Offline mutation queue: in-memory fallback under Node, coalescing
 * rules, expiry/cap guards, and flush semantics (skip unhandled
 * types, stop on handled failure, drop after 5 attempts).
 */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import {
  __setPendingMutationsForTests,
  clearPendingMutations,
  enqueueMutation,
  flushPendingMutations,
  pendingCount,
  readPendingMutations,
  removeMutation,
  subscribePendingMutations,
} from '../src/services/mutationQueue.js';

beforeEach(() => {
  clearPendingMutations();
});

function favoriteAdd(path, note = '') {
  return { path, name: path.split('/').pop(), type: 'file', note };
}

async function captureConsole(method, fn) {
  const original = console[method];
  const calls = [];
  console[method] = (...args) => calls.push(args);
  try {
    return { result: await fn(), calls };
  } finally {
    console[method] = original;
  }
}

test('falls back to memory when localStorage is unavailable (Node)', () => {
  assert.equal(typeof globalThis.localStorage, 'undefined');
  assert.equal(typeof globalThis.window, 'undefined');
  const op = enqueueMutation('favorite.add', favoriteAdd('GM/a.pdf'));
  assert.ok(op);
  assert.equal(readPendingMutations().length, 1);
});

test('enqueue/read round-trips the documented op shape', () => {
  const payload = favoriteAdd('GM/3A GM/td1.pdf', 'relire');
  const op = enqueueMutation('favorite.add', payload);
  assert.ok(op.id);
  assert.equal(op.type, 'favorite.add');
  assert.deepEqual(op.payload, payload);
  assert.equal(op.attempts, 0);
  assert.ok(!Number.isNaN(Date.parse(op.createdAt)), 'createdAt is an ISO timestamp');
  assert.ok(Math.abs(Date.now() - Date.parse(op.createdAt)) < 5000);
  assert.deepEqual(readPendingMutations(), [op]);
  assert.equal(pendingCount(), 1);

  // Callers get copies: mutating a returned op must not corrupt the queue.
  op.payload.note = 'mutated outside';
  assert.equal(readPendingMutations()[0].payload.note, 'relire');
});

test('removeMutation and clearPendingMutations empty the queue', () => {
  const first = enqueueMutation('favorite.add', favoriteAdd('GM/a.pdf'));
  enqueueMutation('favorite.add', favoriteAdd('GM/b.pdf'));
  assert.equal(removeMutation(first.id), true);
  assert.equal(removeMutation(first.id), false);
  assert.deepEqual(readPendingMutations().map((op) => op.payload.path), ['GM/b.pdf']);
  clearPendingMutations();
  assert.equal(pendingCount(), 0);
  assert.deepEqual(readPendingMutations(), []);
});

test('reads purge ops older than 7 days, silently', () => {
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  __setPendingMutationsForTests([
    { id: 'old', type: 'favorite.add', payload: favoriteAdd('GM/old.pdf'), createdAt: eightDaysAgo, attempts: 2 },
    { id: 'fresh', type: 'favorite.add', payload: favoriteAdd('GM/fresh.pdf'), createdAt: oneDayAgo, attempts: 0 },
  ]);
  const ops = readPendingMutations();
  assert.deepEqual(ops.map((op) => op.id), ['fresh']);
  assert.equal(pendingCount(), 1);
});

test('enqueue beyond the 200-op cap drops the newest op and returns null', async () => {
  for (let index = 0; index < 200; index += 1) {
    const op = enqueueMutation('annotation.create', { localId: `loc-${index}`, body: `note ${index}` });
    assert.ok(op, `op ${index} should be queued`);
  }
  assert.equal(pendingCount(), 200);
  const { result, calls } = await captureConsole('warn', () => (
    enqueueMutation('annotation.create', { localId: 'loc-overflow', body: 'too late' })
  ));
  assert.equal(result, null);
  assert.equal(pendingCount(), 200);
  assert.equal(readPendingMutations().some((op) => op.payload.localId === 'loc-overflow'), false);
  assert.ok(calls.length >= 1, 'dropping the newest op is announced');
});

test('favorite.add cancels a pending favorite.remove for the same path', () => {
  enqueueMutation('favorite.remove', { path: 'GM/a.pdf' });
  const result = enqueueMutation('favorite.add', favoriteAdd('GM/a.pdf'));
  assert.equal(result, null);
  assert.deepEqual(readPendingMutations(), []);
});

test('favorite.remove cancels a pending favorite.add and its note', () => {
  enqueueMutation('favorite.add', favoriteAdd('GM/a.pdf'));
  const result = enqueueMutation('favorite.remove', { path: 'GM/a.pdf' });
  assert.equal(result, null);
  assert.deepEqual(readPendingMutations(), []);

  // Without a pending add, the remove is queued and a stray note goes away.
  enqueueMutation('favorite.note', { path: 'GM/b.pdf', note: 'orphan' });
  enqueueMutation('favorite.remove', { path: 'GM/b.pdf' });
  assert.deepEqual(
    readPendingMutations().map((op) => op.type),
    ['favorite.remove'],
  );
});

test('favorite.note merges into a pending favorite.add instead of queueing', () => {
  const add = enqueueMutation('favorite.add', favoriteAdd('GM/a.pdf'));
  const merged = enqueueMutation('favorite.note', { path: 'GM/a.pdf', note: 'à relire' });
  assert.equal(merged.id, add.id);
  const ops = readPendingMutations();
  assert.equal(ops.length, 1);
  assert.equal(ops[0].type, 'favorite.add');
  assert.equal(ops[0].payload.note, 'à relire');

  // The same merge works when the add payload wraps its item.
  clearPendingMutations();
  enqueueMutation('favorite.add', { item: favoriteAdd('GM/wrapped.pdf') });
  enqueueMutation('favorite.note', { path: 'GM/wrapped.pdf', note: 'wrapped' });
  assert.equal(readPendingMutations()[0].payload.item.note, 'wrapped');
});

test('favorite.note replaces a pending note for the same path', () => {
  const first = enqueueMutation('favorite.note', { path: 'GM/a.pdf', note: 'premier jet' });
  const second = enqueueMutation('favorite.note', { path: 'GM/a.pdf', note: 'version finale' });
  assert.equal(second.id, first.id);
  const ops = readPendingMutations();
  assert.equal(ops.length, 1);
  assert.equal(ops[0].payload.note, 'version finale');
});

test('annotation.create dedupes by localId', () => {
  const first = enqueueMutation('annotation.create', { localId: 'loc-1', body: 'v1' });
  const second = enqueueMutation('annotation.create', { localId: 'loc-1', body: 'v2' });
  assert.equal(second.id, first.id);
  const ops = readPendingMutations();
  assert.equal(ops.length, 1);
  assert.equal(ops[0].payload.body, 'v1', 'the pending create wins, the duplicate is ignored');
});

test('annotation.update merges into a pending annotation.create', () => {
  enqueueMutation('annotation.create', {
    localId: 'loc-1', body: 'v1', color: 'red', kind: 'highlight',
  });
  const merged = enqueueMutation('annotation.update', {
    id: 'loc-1',
    patch: { body: 'v2', color: 'blue' },
  });
  assert.equal(merged.type, 'annotation.create');
  const ops = readPendingMutations();
  assert.equal(ops.length, 1);
  assert.equal(ops[0].type, 'annotation.create');
  assert.equal(ops[0].payload.body, 'v2');
  assert.equal(ops[0].payload.color, 'blue');
  assert.equal(ops[0].payload.kind, 'highlight', 'fields absent from the patch are preserved');
});

test('annotation.update merges into a pending annotation.update', () => {
  enqueueMutation('annotation.update', { id: 'srv-1', patch: { body: 'a', color: 'red' } });
  enqueueMutation('annotation.update', { id: 'srv-1', patch: { body: 'b' } });
  const ops = readPendingMutations();
  assert.equal(ops.length, 1);
  assert.deepEqual(ops[0].payload.patch, { body: 'b', color: 'red' });
});

test('annotation.delete cancels a pending create and drops pending updates', () => {
  enqueueMutation('annotation.create', { localId: 'loc-1', body: 'v1' });
  enqueueMutation('annotation.update', { id: 'loc-1', patch: { body: 'v2' } });
  const cancelled = enqueueMutation('annotation.delete', { id: 'loc-1' });
  assert.equal(cancelled, null);
  assert.deepEqual(readPendingMutations(), []);

  enqueueMutation('annotation.update', { id: 'srv-1', patch: { body: 'a' } });
  enqueueMutation('annotation.delete', { id: 'srv-1' });
  assert.deepEqual(readPendingMutations().map((op) => op.type), ['annotation.delete']);
});

test('flush runs handled ops sequentially in createdAt order and removes successes', async () => {
  const base = Date.now() - 60_000;
  __setPendingMutationsForTests([
    { id: 'op-late', type: 'favorite.add', payload: favoriteAdd('GM/c.pdf'), createdAt: new Date(base + 2000).toISOString(), attempts: 0 },
    { id: 'op-early', type: 'favorite.add', payload: favoriteAdd('GM/a.pdf'), createdAt: new Date(base).toISOString(), attempts: 0 },
    { id: 'op-mid', type: 'favorite.add', payload: favoriteAdd('GM/b.pdf'), createdAt: new Date(base + 1000).toISOString(), attempts: 0 },
  ]);
  const executed = [];
  const result = await flushPendingMutations({
    'favorite.add': async (payload) => { executed.push(payload.path); },
  });
  assert.deepEqual(executed, ['GM/a.pdf', 'GM/b.pdf', 'GM/c.pdf']);
  assert.deepEqual(result, { flushed: 3, dropped: 0, remaining: 0, error: null });
  assert.deepEqual(readPendingMutations(), []);
});

test('flush stops on a handled failure, persists attempts, and leaves later ops untouched', async () => {
  enqueueMutation('favorite.add', favoriteAdd('GM/a.pdf'));
  enqueueMutation('favorite.add', favoriteAdd('GM/b.pdf'));
  enqueueMutation('favorite.add', favoriteAdd('GM/c.pdf'));
  const executed = [];
  const result = await flushPendingMutations({
    'favorite.add': async (payload) => {
      executed.push(payload.path);
      if (payload.path === 'GM/b.pdf') throw new Error('server refused');
    },
  });
  assert.deepEqual(executed, ['GM/a.pdf', 'GM/b.pdf'], 'GM/c.pdf must not be attempted');
  assert.equal(result.flushed, 1);
  assert.equal(result.remaining, 2);
  assert.equal(result.error.message, 'server refused');
  const ops = readPendingMutations();
  assert.deepEqual(ops.map((op) => op.payload.path), ['GM/b.pdf', 'GM/c.pdf']);
  assert.equal(ops[0].attempts, 1);
  assert.equal(ops[1].attempts, 0);
});

test('flush drops an op at 5 attempts and continues with the rest', async () => {
  const base = Date.now() - 60_000;
  __setPendingMutationsForTests([
    { id: 'op-bad', type: 'favorite.add', payload: favoriteAdd('GM/bad.pdf'), createdAt: new Date(base).toISOString(), attempts: 4 },
    { id: 'op-good', type: 'favorite.add', payload: favoriteAdd('GM/good.pdf'), createdAt: new Date(base + 1000).toISOString(), attempts: 0 },
  ]);
  const executed = [];
  const { result, calls } = await captureConsole('error', () => flushPendingMutations({
    'favorite.add': async (payload) => {
      executed.push(payload.path);
      if (payload.path === 'GM/bad.pdf') throw new Error('always refused');
    },
  }));
  assert.deepEqual(executed, ['GM/bad.pdf', 'GM/good.pdf']);
  assert.equal(result.flushed, 1);
  assert.equal(result.remaining, 0);
  assert.equal(result.error, null);
  assert.deepEqual(readPendingMutations(), []);
  assert.ok(calls.length >= 1, 'dropping after 5 attempts is announced');
});

test('flush skips types without an executor instead of blocking on them', async () => {
  enqueueMutation('annotation.create', { localId: 'loc-1', body: 'keep me queued' });
  enqueueMutation('favorite.add', favoriteAdd('GM/a.pdf'));
  const executed = [];
  const result = await flushPendingMutations({
    'favorite.add': async (payload) => { executed.push(payload.path); },
  });
  assert.deepEqual(executed, ['GM/a.pdf']);
  assert.equal(result.flushed, 1);
  assert.equal(result.remaining, 1, 'remaining counts the skipped annotation op too');
  assert.equal(result.error, null);
  const ops = readPendingMutations();
  assert.deepEqual(ops.map((op) => op.type), ['annotation.create']);
});

test('concurrent favorite and annotation flushes do not resurrect each other\u2019s ops', async () => {
  enqueueMutation('favorite.add', favoriteAdd('GM/a.pdf'));
  enqueueMutation('annotation.create', { localId: 'loc-1', body: 'note' });
  const [favoriteResult, annotationResult] = await Promise.all([
    flushPendingMutations({ 'favorite.add': async () => {} }),
    flushPendingMutations({ 'annotation.create': async () => {} }),
  ]);
  assert.equal(favoriteResult.flushed, 1);
  assert.equal(annotationResult.flushed, 1);
  assert.deepEqual(readPendingMutations(), []);
});

test('subscribePendingMutations notifies on changes and unsubscribes cleanly', () => {
  assert.equal(typeof window, 'undefined', 'no window under Node: subscribe must still work');
  const snapshots = [];
  const unsubscribe = subscribePendingMutations((ops) => snapshots.push(ops));
  assert.equal(typeof unsubscribe, 'function');

  enqueueMutation('favorite.add', favoriteAdd('GM/a.pdf'));
  assert.ok(snapshots.length >= 1);
  assert.equal(snapshots.at(-1).length, 1);
  assert.equal(snapshots.at(-1)[0].type, 'favorite.add');

  const seen = snapshots.length;
  unsubscribe();
  enqueueMutation('favorite.add', favoriteAdd('GM/b.pdf'));
  assert.equal(snapshots.length, seen, 'no notification after unsubscribe');

  assert.equal(typeof subscribePendingMutations(null), 'function');
});

test('annotation.update patch allowlist cannot overwrite create identity fields', () => {
  enqueueMutation('annotation.create', {
    sourcePath: 'GM/cours.pdf',
    localId: 'loc-1',
    anchor: { page: 1 },
    kind: 'note',
    color: 'yellow',
    body: 'a',
  });
  enqueueMutation('annotation.update', {
    id: 'loc-1',
    patch: { body: 'b', sourcePath: 'EVIL.pdf', anchor: { page: 99 }, localId: 'hijack' },
  });
  const [op] = readPendingMutations();
  assert.equal(op.payload.body, 'b');
  assert.equal(op.payload.sourcePath, 'GM/cours.pdf');
  assert.deepEqual(op.payload.anchor, { page: 1 });
  assert.equal(op.payload.localId, 'loc-1');
});

test('owner-stamped ops are discarded, not executed, under another account', async () => {
  enqueueMutation('favorite.add', favoriteAdd('GM/a.pdf'), { ownerUserId: 'alice001' });
  let executed = 0;
  const mismatched = await flushPendingMutations(
    { 'favorite.add': async () => { executed += 1; } },
    { ownerUserId: 'bob00001' },
  );
  assert.equal(executed, 0);
  assert.equal(mismatched.dropped, 1);
  assert.equal(mismatched.remaining, 0);

  enqueueMutation('favorite.add', favoriteAdd('GM/b.pdf'), { ownerUserId: 'bob00001' });
  const matched = await flushPendingMutations(
    { 'favorite.add': async () => { executed += 1; } },
    { ownerUserId: 'bob00001' },
  );
  assert.equal(executed, 1);
  assert.equal(matched.flushed, 1);
  assert.equal(matched.dropped, 0);
});

test('flush reports dropped count when an op exhausts its attempts', async () => {
  const op = enqueueMutation('favorite.add', favoriteAdd('GM/a.pdf'));
  __setPendingMutationsForTests([{ ...op, attempts: 4 }]);
  const { result } = await captureConsole('error', () => flushPendingMutations({
    'favorite.add': async () => {
      throw new Error('server down');
    },
  }));
  assert.equal(result.dropped, 1);
  assert.equal(result.remaining, 0);
  assert.equal(pendingCount(), 0);
});
