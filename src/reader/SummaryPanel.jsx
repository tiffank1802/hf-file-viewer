/**
 * Summary tab content: honest coverage labelling plus the section list.
 * The caller passes an already-filtered outline (PDF items are bounded to
 * the loaded page count upstream), so this panel never claims the list is
 * exhaustive and never re-filters it.
 */
export default function SummaryPanel({
  title,
  statusLabel,
  structuredReady = false,
  readerMetadata = null,
  metadataError,
  outline = [],
  pageCount = 0,
  onOpenOutline,
  onAskSummary,
  pdfMode = false,
}) {
  const sections = Array.isArray(outline) ? outline : [];
  const verified = Boolean(readerMetadata && structuredReady);
  const coverage = verified
    ? 'Structure Docling vérifiée — le plan et les sections ci-dessous proviennent de l’artefact de cette révision.'
    : sections.length > 0
      ? 'Plan local (PDF) — métadonnées non vérifiées ou indisponibles.'
      : 'Aucun plan vérifié disponible pour ce document.';
  const pages = Number(pageCount) > 0 ? Number(pageCount) : 0;

  return (
    <section className="summary-panel" aria-label="Résumé du document">
      <h2>{title || 'Document'}</h2>
      <p className="summary-coverage" role="status">{coverage}</p>
      {(metadataError || statusLabel) && !verified && (
        <p className="summary-error">{metadataError || statusLabel}</p>
      )}
      {(pages > 0 || sections.length > 0) && (
        <dl className="summary-facts">
          {pages > 0 && (
            <div>
              <dt>Pages</dt>
              <dd>{pages}</dd>
            </div>
          )}
          {sections.length > 0 && (
            <div>
              <dt>Sections</dt>
              <dd>{sections.length}</dd>
            </div>
          )}
        </dl>
      )}
      {sections.length > 0 ? (
        <nav className="summary-sections" aria-label="Sections du document">
          <h3>Sections</h3>
          {sections.map((item, index) => (
            <button
              key={item.blockId || `${item.label || 'section'}-${index}`}
              type="button"
              style={{ paddingLeft: `${12 + Math.min(Number(item.level) || 0, 4) * 8}px` }}
              onClick={() => onOpenOutline?.(item)}
            >
              <span>{item.label}</span>
              {item.page > 0 && <small>{item.page}</small>}
            </button>
          ))}
        </nav>
      ) : (
        <p className="summary-empty">
          {pdfMode ? 'Aucun plan vérifié disponible pour ce PDF.' : 'Le plan apparaîtra lorsque la structure sera disponible.'}
        </p>
      )}
      <button type="button" className="summary-ask-button" onClick={() => onAskSummary?.()}>
        Demander un résumé complet à l’assistant
      </button>
    </section>
  );
}
