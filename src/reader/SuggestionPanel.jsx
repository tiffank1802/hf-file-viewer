import { FiLoader, FiX } from 'react-icons/fi';

/** Presentation only: every suggestion has already been validated by the contract. */
export default function SuggestionPanel({ suggestions = [], loading = false, error = '', onOpen, onClose }) {
  const ordered = [...suggestions].sort((left, right) => right.score - left.score || left.passageId.localeCompare(right.passageId));

  return (
    <section className="reader-suggestions" aria-label="Passages proposés" aria-busy={loading}>
      <header className="reader-suggestions-head">
        <strong>Passages proposés</strong>
        {onClose && (
          <button type="button" onClick={onClose} aria-label="Fermer les passages proposés"><FiX aria-hidden="true" /></button>
        )}
      </header>
      {loading && <p className="reader-suggestions-state"><FiLoader aria-hidden="true" /> Recherche de passages…</p>}
      {!loading && error && <p className="reader-suggestions-state">{error}</p>}
      {!loading && !error && ordered.map((suggestion, index) => (
        <article key={suggestion.passageId} className="reader-suggestion">
          <small>
            Page {suggestion.page} · confiance {Math.round(suggestion.score * 100)} %
          </small>
          <blockquote>{suggestion.text}</blockquote>
          <p>{suggestion.reason}</p>
          <button
            type="button"
            className="reader-suggestion-open"
            aria-label={`Lire le passage ${index + 1} de la page ${suggestion.page}`}
            onClick={() => onOpen?.(suggestion)}
          >
            Lire
          </button>
        </article>
      ))}
    </section>
  );
}
