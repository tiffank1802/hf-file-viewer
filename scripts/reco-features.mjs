// Offline TF-IDF features for the v1.5 content recommendations (study §1.5-1.9).
//
// Deterministic and dependency-free: tokenize French documents the same way
// the Go reader does (backend/internal/reader/retrieve.go), weight title x3,
// headings x2 and text x1, apply log(1 + N/df) IDF, L2-normalize, keep the
// top 40 terms, then greedily cluster the corpus. The output SQL is loaded
// into D1 by the operator (see migrations/0004_reco_features.sql); nothing
// here talks to the network or to D1.
//
//   node scripts/reco-features.mjs --manifest docs.json --out features.jsonl --sql-out features.sql
//   node scripts/reco-features.mjs --dir <root> --out features.jsonl --sql-out features.sql
//
// Manifest mode is the primary path: a JSON array of
// {path, title?, headings?[], text?}. --dir mode is best-effort.

import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_CHARS_PER_DOC = 200000;
const MAX_WALK_DEPTH = 20;
const TOP_TERMS = 40;
const DEFAULT_CLUSTER_THRESHOLD = 0.35;

// Mirrors retrievalStopwords in backend/internal/reader/retrieve.go. The Go
// set holds accent-folded forms (its tokenizer folds accents); tokenizeFr
// keeps accents, so the stopword check also folds accents before lookup.
const FR_STOPWORDS = new Set([
  'a', 'au', 'aux', 'avec', 'ce', 'ces', 'cette',
  'dans', 'de', 'des', 'du', 'en', 'et', 'est',
  'il', 'la', 'le', 'les', 'leur', 'mais', 'ou',
  'par', 'pour', 'que', 'qui', 'se', 'sur', 'un',
  'une', 'document', 'explique', 'expliquer', 'resume',
  'resumer', 'synthese', 'faire', 'donne', 'moi',
]);

// Same folding table as foldToken in retrieve.go, used only to compare kept
// (accented) tokens against the folded stopword set above.
const FOLD_MAP = new Map([
  ...[...'àáâäãå'].map((c) => [c, 'a']),
  ['ç', 'c'],
  ...[...'èéêë'].map((c) => [c, 'e']),
  ...[...'ìíîï'].map((c) => [c, 'i']),
  ['ñ', 'n'],
  ...[...'òóôöõ'].map((c) => [c, 'o']),
  ...[...'ùúûü'].map((c) => [c, 'u']),
  ...[...'ýÿ'].map((c) => [c, 'y']),
]);

function foldToken(token) {
  return [...token].map((char) => FOLD_MAP.get(char) || char).join('');
}

/**
 * Tokenizes French text like retrievalTokens/tokenCounts in retrieve.go:
 * lowercase, split on anything that is not a Unicode letter or decimal
 * digit, drop tokens of at most one rune, and drop FR stopwords. Accents
 * are kept (unlike the Go folder). Duplicate occurrences are preserved so
 * callers can count term frequencies; order of appearance is kept.
 */
export function tokenizeFr(text) {
  if (typeof text !== 'string' || text === '') return [];
  const rawTokens = text.toLowerCase().match(/[\p{L}\p{Nd}]+/gu) || [];
  const tokens = [];
  for (const token of rawTokens) {
    if ([...token].length <= 1) continue;
    if (FR_STOPWORDS.has(token) || FR_STOPWORDS.has(foldToken(token))) continue;
    tokens.push(token);
  }
  return tokens;
}

/** First 32 hex chars of SHA-256(filePath): the same pathKey derivation. */
export function pathKeyFor(filePath) {
  return createHash('sha256').update(String(filePath)).digest('hex').slice(0, 32);
}

/** First three path segments (the curriculum module prefix), or ''. */
export function moduleKeyOf(filePath) {
  const segments = String(filePath || '')
    .split('/')
    .filter(Boolean);
  return segments.length >= 3 ? segments.slice(0, 3).join('/') : '';
}

function docPath(doc) {
  if (!doc || typeof doc !== 'object') return '';
  for (const key of ['path', 'filePath', 'file_path', 'sourcePath']) {
    if (typeof doc[key] === 'string' && doc[key].trim() !== '') return doc[key].trim();
  }
  return '';
}

function weightedCounts(doc) {
  const counts = new Map();
  const add = (text, weight) => {
    for (const token of tokenizeFr(text)) {
      counts.set(token, (counts.get(token) || 0) + weight);
    }
  };
  add(typeof doc.title === 'string' ? doc.title : '', 3);
  if (Array.isArray(doc.headings)) add(doc.headings.join(' '), 2);
  else if (typeof doc.headings === 'string') add(doc.headings, 2);
  add(typeof doc.text === 'string' ? doc.text : '', 1);
  return counts;
}

/**
 * Builds one TF-IDF feature per doc: [{pathKey, filePath, terms, moduleKey}]
 * with terms = top-40 term -> weight (L2-normalized), weights ordered by
 * descending weight then ascending term for deterministic output. Docs
 * without a usable path are skipped; docs with no kept tokens get {} terms.
 */
export function buildFeatures(docs) {
  const valid = (Array.isArray(docs) ? docs : [])
    .map((doc) => ({ doc, filePath: docPath(doc) }))
    .filter((entry) => entry.filePath !== '');
  const total = valid.length;

  const weightedPerDoc = valid.map(({ doc }) => weightedCounts(doc));
  const documentFrequency = new Map();
  for (const counts of weightedPerDoc) {
    for (const term of counts.keys()) {
      documentFrequency.set(term, (documentFrequency.get(term) || 0) + 1);
    }
  }

  return valid.map(({ filePath }, index) => {
    const weighted = [...weightedPerDoc[index].entries()].map(([term, tfWeighted]) => {
      const idf = Math.log(1 + total / documentFrequency.get(term));
      return [term, tfWeighted * idf];
    });
    const norm = Math.sqrt(weighted.reduce((sum, [, w]) => sum + w * w, 0));
    const normalized = norm > 0 ? weighted.map(([term, w]) => [term, w / norm]) : weighted;
    normalized.sort((a, b) => {
      if (a[1] !== b[1]) return b[1] - a[1];
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
    const terms = {};
    for (const [term, weight] of normalized.slice(0, TOP_TERMS)) {
      terms[term] = weight;
    }
    return { pathKey: pathKeyFor(filePath), filePath, terms, moduleKey: moduleKeyOf(filePath) };
  });
}

function termsOf(input) {
  if (
    input &&
    typeof input === 'object' &&
    input.terms &&
    typeof input.terms === 'object' &&
    !Array.isArray(input.terms)
  ) {
    return input.terms;
  }
  return input && typeof input === 'object' && !Array.isArray(input) ? input : {};
}

function finiteWeight(value) {
  const weight = Number(value);
  return Number.isFinite(weight) ? weight : 0;
}

/** Cosine similarity between two term -> weight maps (0 for empty input). */
export function cosineTerms(a, b) {
  const termsA = termsOf(a);
  const termsB = termsOf(b);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [term, weightA] of Object.entries(termsA)) {
    const wa = finiteWeight(weightA);
    normA += wa * wa;
    if (Object.prototype.hasOwnProperty.call(termsB, term)) {
      dot += wa * finiteWeight(termsB[term]);
    }
  }
  for (const weightB of Object.values(termsB)) {
    const wb = finiteWeight(weightB);
    normB += wb * wb;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const cosine = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.min(1, Math.max(-1, cosine));
}

function hasTerms(feature) {
  return Object.values(termsOf(feature)).some((w) => finiteWeight(w) !== 0);
}

/**
 * Greedy leader clustering in deterministic (pathKey ascending) order: the
 * first unassigned feature becomes the leader of the next cluster and every
 * still-unassigned feature with cosine >= threshold to the leader joins it.
 * Cluster ids are 'cluster-001', 'cluster-002', ... by creation order.
 * Features with no terms get clusterId '' (no cluster): they carry no signal
 * to match on, and '' is exempt from the Worker-side diversity rule.
 * Returns copies sorted by pathKey, each with a clusterId added.
 */
export function clusterFeatures(features, threshold = DEFAULT_CLUSTER_THRESHOLD) {
  const sorted = [...(Array.isArray(features) ? features : [])].sort((a, b) => {
    const keyA = String(a?.pathKey ?? a?.path_key ?? '');
    const keyB = String(b?.pathKey ?? b?.path_key ?? '');
    return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
  });
  const assigned = new Array(sorted.length).fill(false);
  const clusterIds = new Array(sorted.length).fill('');
  let clusterCount = 0;

  for (let leaderIndex = 0; leaderIndex < sorted.length; leaderIndex += 1) {
    if (assigned[leaderIndex]) continue;
    assigned[leaderIndex] = true;
    if (!hasTerms(sorted[leaderIndex])) {
      clusterIds[leaderIndex] = '';
      continue;
    }
    clusterCount += 1;
    const clusterId = `cluster-${String(clusterCount).padStart(3, '0')}`;
    clusterIds[leaderIndex] = clusterId;
    for (let candidateIndex = leaderIndex + 1; candidateIndex < sorted.length; candidateIndex += 1) {
      if (assigned[candidateIndex]) continue;
      if (!hasTerms(sorted[candidateIndex])) continue;
      if (cosineTerms(sorted[leaderIndex], sorted[candidateIndex]) >= threshold) {
        assigned[candidateIndex] = true;
        clusterIds[candidateIndex] = clusterId;
      }
    }
  }

  return sorted.map((feature, index) => ({ ...feature, clusterId: clusterIds[index] }));
}

function fieldOf(feature, names) {
  for (const name of names) {
    if (feature && feature[name] !== undefined) return feature[name];
  }
  return undefined;
}

function sqlString(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

/**
 * Renders features as INSERT OR REPLACE statements for reco_doc_features,
 * one per line, with SQL single quotes escaped by doubling. Accepts both
 * camelCase (buildFeatures/clusterFeatures output) and snake_case rows.
 */
export function toSql(features) {
  const lines = (Array.isArray(features) ? features : []).map((feature) => {
    const pathKey = fieldOf(feature, ['pathKey', 'path_key']) || '';
    const filePath = fieldOf(feature, ['filePath', 'file_path', 'path']) || '';
    const termsValue = fieldOf(feature, ['terms', 'terms_json']);
    const termsJson = typeof termsValue === 'string' ? termsValue : JSON.stringify(termsValue || {});
    const clusterId = fieldOf(feature, ['clusterId', 'cluster_id']) || '';
    const moduleKeyValue = fieldOf(feature, ['moduleKey', 'module_key']);
    const moduleKey = moduleKeyValue !== undefined ? moduleKeyValue : moduleKeyOf(filePath);
    return (
      'INSERT OR REPLACE INTO reco_doc_features (path_key,file_path,terms_json,cluster_id,module_key) VALUES (' +
      [pathKey, filePath, termsJson, clusterId, moduleKey].map(sqlString).join(',') +
      ');'
    );
  });
  return lines.length ? `${lines.join('\n')}\n` : '';
}

// --- CLI -------------------------------------------------------------------

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) {
      options[body.slice(0, eq)] = body.slice(eq + 1);
    } else if (index + 1 < argv.length && !argv[index + 1].startsWith('--')) {
      options[body] = argv[index + 1];
      index += 1;
    } else {
      options[body] = true;
    }
  }
  return options;
}

async function loadManifestDocs(file) {
  const parsed = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(parsed)) {
    throw new Error(`manifest must be a JSON array: ${file}`);
  }
  return parsed;
}

/**
 * Best-effort extraction from a parsed document.json: every string whose
 * key matches /title|heading|text/i (recursively), capped at maxChars of
 * collected text per document.
 */
export function extractDocFields(parsed, maxChars = MAX_CHARS_PER_DOC) {
  let remaining = maxChars;
  const titleParts = [];
  const headingParts = [];
  const textParts = [];
  const take = (bucket, value) => {
    if (remaining <= 0 || !value) return;
    const clipped = value.slice(0, remaining);
    remaining -= clipped.length;
    if (clipped) bucket.push(clipped);
  };
  const visit = (node, key) => {
    if (remaining <= 0) return;
    if (typeof node === 'string') {
      if (/heading/i.test(key)) take(headingParts, node);
      else if (/title/i.test(key)) take(titleParts, node);
      else if (/text/i.test(key)) take(textParts, node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, key);
        if (remaining <= 0) return;
      }
      return;
    }
    if (node && typeof node === 'object') {
      for (const [childKey, childValue] of Object.entries(node)) {
        visit(childValue, childKey);
        if (remaining <= 0) return;
      }
    }
  };
  visit(parsed, '');
  return {
    title: titleParts.join(' ').slice(0, maxChars),
    headings: headingParts,
    text: textParts.join(' ').slice(0, maxChars),
  };
}

async function collectDocumentJsonFiles(dir, out, depth) {
  if (depth > MAX_WALK_DEPTH) return;
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectDocumentJsonFiles(fullPath, out, depth + 1);
    } else if (entry.isFile() && entry.name === 'document.json') {
      out.push(fullPath);
    }
  }
}

/**
 * --dir mode (best-effort): the file path is the sibling manifest.json
 * sourcePath when present, else a top-level sourcePath in document.json,
 * else the directory containing document.json relative to the root. Prefer
 * --manifest mode when exact path_keys matter.
 */
async function loadDirDocs(root) {
  const files = [];
  await collectDocumentJsonFiles(root, files, 0);
  const docs = [];
  for (const file of files) {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      continue;
    }
    let filePath = '';
    try {
      const manifest = JSON.parse(await readFile(path.join(path.dirname(file), 'manifest.json'), 'utf8'));
      if (typeof manifest?.sourcePath === 'string' && manifest.sourcePath) filePath = manifest.sourcePath;
    } catch {
      // No usable sibling manifest: fall through to the other derivations.
    }
    if (!filePath && parsed && typeof parsed === 'object' && typeof parsed.sourcePath === 'string' && parsed.sourcePath) {
      filePath = parsed.sourcePath;
    }
    if (!filePath) {
      const relDir = path.relative(root, path.dirname(file)).split(path.sep).join('/');
      filePath = relDir && relDir !== '.' ? relDir : 'document.json';
    }
    docs.push({ path: filePath, ...extractDocFields(parsed) });
  }
  return docs;
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const hasManifest = typeof options.manifest === 'string';
  const hasDir = typeof options.dir === 'string';
  if (hasManifest === hasDir) {
    console.error(
      'usage: node scripts/reco-features.mjs (--manifest docs.json | --dir <root>) [--out features.jsonl] [--sql-out features.sql] [--threshold 0.35]',
    );
    process.exitCode = 2;
    return;
  }

  let threshold = DEFAULT_CLUSTER_THRESHOLD;
  if (options.threshold !== undefined) {
    threshold = Number(options.threshold);
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      console.error(`invalid --threshold: ${options.threshold}`);
      process.exitCode = 2;
      return;
    }
  }

  const docs = hasManifest ? await loadManifestDocs(options.manifest) : await loadDirDocs(options.dir);
  const clustered = clusterFeatures(buildFeatures(docs), threshold);
  const jsonl = clustered.map((feature) => JSON.stringify(feature)).join('\n');
  const sqlOut = typeof options['sql-out'] === 'string' ? options['sql-out'] : null;

  if (typeof options.out === 'string') {
    await writeFile(options.out, jsonl ? `${jsonl}\n` : '');
  } else {
    process.stdout.write(jsonl ? `${jsonl}\n` : '');
  }
  if (sqlOut) {
    await writeFile(sqlOut, toSql(clustered));
  }

  const clusterIds = new Set(clustered.map((f) => f.clusterId).filter(Boolean));
  const withTerms = clustered.filter((f) => hasTerms(f)).length;
  console.error(
    `reco-features: ${docs.length} documents, ${clustered.length} features (${withTerms} with terms), ${clusterIds.size} clusters`,
  );
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`reco-features: ${error?.message || error}`);
    process.exitCode = 1;
  });
}
