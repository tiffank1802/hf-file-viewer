// Pure adapter between LibraryChat message shapes and the shared
// reader markdown body (AssistantMessageBody). LibraryChat stores
// answers under `text` (streaming patches and restored rows); other
// payloads may call the same field `content`. The shared body already
// tolerates both, but normalizing here keeps the library surface
// explicit and unit-testable without importing JSX.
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
