import { FiImage, FiTable } from 'react-icons/fi';
import { isSafeReaderAssetUrl } from './markdownParse';

function collectMediaItems(readerMetadata, outline, explicitItems) {
  if (Array.isArray(explicitItems) && explicitItems.length > 0) return explicitItems;
  const items = [];
  const seen = new Set();
  const push = (entry) => {
    const key = entry.blockId || entry.assetUrl || `${entry.kind}-${entry.label}-${entry.page}`;
    if (!key || seen.has(key)) return;
    seen.add(key);
    items.push(entry);
  };
  for (const fig of Array.isArray(readerMetadata?.figures) ? readerMetadata.figures : []) {
    const assetUrl = isSafeReaderAssetUrl(fig?.assetUrl) ? fig.assetUrl : '';
    push({
      blockId: fig?.blockId || '',
      kind: 'figure',
      label: fig?.caption || fig?.label || 'Figure',
      page: Number(fig?.page) || 0,
      assetUrl,
    });
  }
  for (const tbl of Array.isArray(readerMetadata?.tables) ? readerMetadata.tables : []) {
    push({
      blockId: tbl?.blockId || '',
      kind: 'table',
      label: tbl?.caption || tbl?.label || 'Tableau',
      page: Number(tbl?.page) || 0,
      assetUrl: '',
    });
  }
  for (const node of Array.isArray(outline) ? outline : []) {
    const t = String(node?.type || '').toLowerCase();
    if (t === 'figure' || t === 'picture' || t === 'image' || t === 'table') {
      push({
        blockId: node.blockId || '',
        kind: t === 'table' ? 'table' : 'figure',
        label: node.label || (t === 'table' ? 'Tableau' : 'Figure'),
        page: Number(node.page) || 0,
        assetUrl: isSafeReaderAssetUrl(node.assetUrl) ? node.assetUrl : '',
      });
    }
  }
  return items;
}

/**
 * Summary tab content: honest coverage labelling, NotebookLM-style
 * structured summary trigger, lazy-loaded figures/tables gallery and
 * section list.
 */
export default function SummaryPanel({
  title,
  statusLabel,
  structuredReady = false,
  readerMetadata = null,
  metadataError,
  outline = [],
  mediaItems = null,
  pageCount = 0,
  onOpenOutline,
  onAskSummary,
  pdfMode = false,
}) {
  const sections = Array.isArray(outline) ? outline : [];
  const media = collectMediaItems(readerMetadata, sections, mediaItems);
  const verified = Boolean(readerMetadata && structuredReady);
  const coverage = verified
    ? 'Structure vérifiée — le plan, les figures et les sections ci-dessous proviennent de cette révision du document.'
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
      {(pages > 0 || sections.length > 0 || media.length > 0) && (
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
          {media.length > 0 && (
            <div>
              <dt>Figures / Tableaux</dt>
              <dd>{media.length}</dd>
            </div>
          )}
        </dl>
      )}
      {media.length > 0 && (
        <section className="summary-media" aria-label="Figures et tableaux du document">
          <h3>Figures &amp; Tableaux</h3>
          <div className="summary-media-grid">
            {media.map((item, index) => (
              <button
                key={item.blockId || `${item.kind}-${index}`}
                type="button"
                className="summary-media-card"
                onClick={() => onOpenOutline?.(item)}
              >
                {item.assetUrl ? (
                  <img src={item.assetUrl} alt={item.label} loading="lazy" decoding="async" />
                ) : (
                  <span className="summary-media-icon" aria-hidden="true">
                    {item.kind === 'table' ? <FiTable /> : <FiImage />}
                  </span>
                )}
                <span className="summary-media-label">{item.label}</span>
                {item.page > 0 && <small>p. {item.page}</small>}
              </button>
            ))}
          </div>
        </section>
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
        Résumé structuré (NotebookLM)
      </button>
    </section>
  );
}
