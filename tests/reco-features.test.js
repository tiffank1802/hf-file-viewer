import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFeatures,
  clusterFeatures,
  cosineTerms,
  moduleKeyOf,
  pathKeyFor,
  tokenizeFr,
  toSql,
} from '../scripts/reco-features.mjs';
import { favoritePathKey } from '../worker/favorites.js';

function approxEqual(actual, expected, epsilon = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `expected ${actual} to be within ${epsilon} of ${expected}`,
  );
}

test('tokenizeFr drops stopwords and short tokens, lowercases, keeps accents', () => {
  assert.deepEqual(tokenizeFr('Le Chat et le CHIEN mangent du pain'), [
    'chat',
    'chien',
    'mangent',
    'pain',
  ]);
  assert.deepEqual(tokenizeFr('CAFÉ Élève RÉSUMÉ'), ['café', 'élève']);
  assert.deepEqual(tokenizeFr('a bb c dd 1 22 le'), ['bb', 'dd', '22']);
  assert.deepEqual(tokenizeFr('transmission,puissance;fluides'), [
    'transmission',
    'puissance',
    'fluides',
  ]);
  assert.deepEqual(tokenizeFr(''), []);
  assert.deepEqual(tokenizeFr(null), []);
});

test('buildFeatures weights the title above a body-only term and derives pathKey/moduleKey', async () => {
  const [first, second] = buildFeatures([
    {
      path: 'GM/3A GM/S5/Transmission/cours-transmission.pdf',
      title: 'alphaunique',
      text: 'betaunique',
    },
    {
      path: 'GM/3A GM/S5/Transmission/autre.pdf',
      title: 'gammaunique',
      text: 'deltaunique',
    },
  ]);

  assert.ok(first.terms.alphaunique > first.terms.betaunique);
  assert.equal(first.pathKey, await favoritePathKey(first.filePath));
  assert.equal(pathKeyFor(first.filePath), first.pathKey);
  assert.equal(first.pathKey.length, 32);
  assert.equal(first.moduleKey, 'GM/3A GM/S5');
  assert.equal(moduleKeyOf('a/b/c/d.pdf'), 'a/b/c');
  assert.equal(moduleKeyOf('a/b.pdf'), '');
  assert.equal(second.moduleKey, 'GM/3A GM/S5');

  const [empty] = buildFeatures([{ path: 'GM/x.pdf', title: 'le et du', text: '' }]);
  assert.deepEqual(empty.terms, {});
});

test('buildFeatures keeps at most the top 40 terms', () => {
  const manyTerms = Array.from({ length: 60 }, (_, i) => `terme${i}`).join(' ');
  const [feature] = buildFeatures([{ path: 'a/b/c/d.pdf', text: manyTerms }, { path: 'a/b/e.pdf', text: 'autre' }]);
  assert.equal(Object.keys(feature.terms).length, 40);
});

test('cosineTerms: identical is 1, disjoint is 0, partial is strictly between', () => {
  approxEqual(cosineTerms({ a: 1, b: 2 }, { a: 1, b: 2 }), 1);
  assert.equal(cosineTerms({ a: 1 }, { b: 1 }), 0);
  const partial = cosineTerms({ a: 1, b: 1 }, { a: 1 });
  assert.ok(partial > 0 && partial < 1);
  approxEqual(partial, 1 / Math.SQRT2);
  assert.equal(cosineTerms({}, { a: 1 }), 0);
  assert.equal(cosineTerms({ a: 1 }, {}), 0);
});

test('clusterFeatures groups similar French docs together, unrelated apart, empties unclustered', () => {
  const features = buildFeatures([
    {
      path: 'GM/3A GM/S5/Transmission/a.pdf',
      title: 'Transmission de puissance',
      text: 'engrenages arbre moteur couple rotation transmission puissance',
    },
    {
      path: 'GM/3A GM/S5/Transmission/b.pdf',
      title: 'Transmission et engrenages',
      text: 'puissance couple arbre moteur rotation engrenages transmission',
    },
    {
      path: 'GC/3A GC/S5/Cuisine/c.pdf',
      title: 'Recette chocolat',
      text: 'farine beurre sucre chocolat four recette dessert',
    },
    { path: 'GC/3A GC/S5/Cuisine/vide.pdf', title: 'le et', text: '' },
  ]);
  const clustered = clusterFeatures(features);
  const byPath = new Map(clustered.map((feature) => [feature.filePath, feature]));

  const a = byPath.get('GM/3A GM/S5/Transmission/a.pdf');
  const b = byPath.get('GM/3A GM/S5/Transmission/b.pdf');
  const c = byPath.get('GC/3A GC/S5/Cuisine/c.pdf');
  const empty = byPath.get('GC/3A GC/S5/Cuisine/vide.pdf');

  assert.equal(a.clusterId, b.clusterId);
  assert.match(a.clusterId, /^cluster-\d+$/);
  assert.match(c.clusterId, /^cluster-\d+$/);
  assert.notEqual(a.clusterId, c.clusterId);
  // Empty-features docs are assigned no cluster (see clusterFeatures).
  assert.equal(empty.clusterId, '');

  // Deterministic: same input order shuffled still clusters identically.
  const reshuffled = clusterFeatures([...features].reverse());
  assert.deepEqual(
    reshuffled.map((f) => [f.pathKey, f.clusterId]),
    clustered.map((f) => [f.pathKey, f.clusterId]),
  );
});

test('toSql escapes single quotes by doubling and uses the 0004 columns', () => {
  const sql = toSql([
    {
      pathKey: 'abc123',
      filePath: "GM/l'école d'été.pdf",
      terms: { "l'école": 1 },
      clusterId: 'cluster-001',
      moduleKey: '',
    },
  ]);
  assert.ok(
    sql.startsWith(
      'INSERT OR REPLACE INTO reco_doc_features (path_key,file_path,terms_json,cluster_id,module_key) VALUES (',
    ),
  );
  assert.ok(sql.includes("'GM/l''école d''été.pdf'"));
  assert.ok(sql.includes(`'{"l''école":1}'`));
  assert.ok(sql.trimEnd().endsWith(');'));
  assert.equal(toSql([]), '');
});
