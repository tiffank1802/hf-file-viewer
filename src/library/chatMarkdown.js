// Pure adapter between LibraryChat message shapes and the shared
// reader markdown body (AssistantMessageBody). LibraryChat stores
// answers under `text` (streaming patches and restored rows); other
// payloads may call the same field `content`. The shared body already
// tolerates both, but normalizing here keeps the library surface
// explicit and unit-testable without importing JSX.
/**
 * Drops document cards already referenced in the answer text (file chips
 * render the same files inline), so a document is never shown twice.
 * Heuristic on purpose: path or basename substring, no parser needed.
 */
export function documentsNotReferencedInText(documents, text) {
  const list = Array.isArray(documents) ? documents : [];
  const haystack = String(text || '');
  if (!haystack) return list;
  return list.filter((doc) => {
    const path = String(doc?.path || '');
    if (!path) return true;
    const name = path.split('/').filter(Boolean).pop() || path;
    return !haystack.includes(path) && !haystack.includes(name);
  });
}

export function adaptLibraryMessage(message) {
  if (typeof message === 'string') {
    return { text: message, citations: [] };
  }
  if (!message || typeof message !== 'object') {
    return { text: '', citations: [] };
  }
  const rawText = message.text ?? message.content ?? '';
  return {
    text: typeof rawText === 'string' ? rawText : String(rawText),
    citations: Array.isArray(message.citations) ? message.citations : [],
  };
}
