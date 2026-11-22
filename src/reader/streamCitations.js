const CITATION_MARKER = /\[S\d+\]/g;
const CITATION_ID = /^S\d+$/;

/**
 * Resolves the [Sn] markers visible so far in a streamed answer against the
 * evidence list sent by the server. The model only references evidence that
 * was computed before generation: this function never invents a passage.
 *
 * Unknown markers are skipped so a hallucinated reference can never become a
 * PDF anchor. `emitted` deduplicates across deltas, keeping a single answer
 * from stacking the same highlight again and again.
 */
export function newlyStreamedCitations(text, citations, emitted = new Set()) {
  const evidence = new Map();
  for (const citation of Array.isArray(citations) ? citations : []) {
    const id = String(citation?.citationId || '');
    if (CITATION_ID.test(id) && !evidence.has(id)) evidence.set(id, citation);
  }

  const found = [];
  for (const marker of String(text || '').match(CITATION_MARKER) || []) {
    const id = marker.slice(1, -1);
    if (!evidence.has(id) || emitted.has(id)) continue;
    emitted.add(id);
    found.push(evidence.get(id));
  }
  return found;
}
