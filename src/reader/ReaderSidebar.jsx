import { useCallback, useEffect, useState } from 'react';
import { FiEdit3, FiFileText, FiList, FiRefreshCw, FiX } from 'react-icons/fi';
import { fetchRecommendations } from '../services/recommendationsApi.js';
import { getName } from '../utils/files.js';
import AnnotationPanel from './AnnotationPanel';
import SummaryPanel from './SummaryPanel';

const SIDEBAR_TABS = ['outline', 'summary', 'annotations'];
const BACKLINK_GROUP_IDS = ['same-module', 'content'];
const BACKLINK_LIMIT = 5;

/** Outline, summary and annotation dock. Pure presentation: navigation stays in the workspace. */
export default function ReaderSidebar({
  open,
  ready,
  pdfMode,
  structuredReady,
  statusLabel,
  metadataError,
  online,
  authenticated,
  onRequireAuth,
  outline,
  page,
  annotations,
  tab,
  onTabChange,
  onClose,
  onRetryMetadata,
  onOpenAnnotation,
  onOpenOutline,
  onExportAnnotations,
  title,
  readerMetadata = null,
  pageCount = 0,
  onAskSummary,
  currentPath = '',
}) {
  const [backlinks, setBacklinks] = useState([]);

  const onTabsKeyDown = useCallback((event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const currentIndex = Math.max(0, SIDEBAR_TABS.indexOf(tab));
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % SIDEBAR_TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + SIDEBAR_TABS.length) % SIDEBAR_TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = SIDEBAR_TABS.length - 1;
    const target = SIDEBAR_TABS[nextIndex];
    onTabChange(target);
    window.requestAnimationFrame(() => document.getElementById(`reader-${target}-tab`)?.focus());
  }, [onTabChange, tab]);

  // Same-module backlinks (study §2.3): self-contained fetch, signed-in only.
  // The home rail owns reco impressions, so nothing is emitted from here.
  // Flag off, errors and empty results all render nothing.
  useEffect(() => {
    if (!open || !authenticated) {
      setBacklinks([]);
      return undefined;
    }
    const controller = new AbortController();
    fetchRecommendations(controller.signal)
      .then((payload) => {
        if (!controller.signal.aborted) setBacklinks(selectBacklinks(payload, currentPath));
      })
      .catch(() => {
        if (!controller.signal.aborted) setBacklinks([]);
      });
    return () => controller.abort();
  }, [open, authenticated, currentPath]);

  if (!open) return null;

  const showBacklinks = Boolean(authenticated && backlinks.length > 0);

  return (
    <aside id="reader-sidebar-panel" className="reader-sidebar" aria-label="Plan et annotations du document">
      <button type="button" className="reader-panel-close" onClick={onClose} aria-label="Fermer le plan et les notes"><FiX aria-hidden="true" /></button>
      <div className={`reader-docling-state ${ready ? 'ready' : 'fallback'}`}>
        <i />
        <span>
          <strong>{pdfMode ? 'PDF original' : (structuredReady ? 'Structure Docling prête' : 'Lecture originale')}</strong>
          <small>{pdfMode ? (ready ? 'Sélection, notes et IA sur le PDF' : 'Vérification de la version du PDF…') : statusLabel}</small>
        </span>
        {metadataError && !pdfMode && (
          <button type="button" onClick={onRetryMetadata} disabled={!online} aria-label="Réessayer de charger la structure">
            <FiRefreshCw aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="reader-sidebar-tabs" role="tablist" aria-label="Navigation du document" onKeyDown={onTabsKeyDown}>
        <button id="reader-outline-tab" type="button" role="tab" aria-controls="reader-outline-panel" aria-selected={tab === 'outline'} tabIndex={tab === 'outline' ? 0 : -1} className={tab === 'outline' ? 'active' : ''} onClick={() => onTabChange('outline')}><FiList aria-hidden="true" /> Plan</button>
        <button id="reader-summary-tab" type="button" role="tab" aria-controls="reader-summary-panel" aria-selected={tab === 'summary'} tabIndex={tab === 'summary' ? 0 : -1} className={tab === 'summary' ? 'active' : ''} onClick={() => onTabChange('summary')}><FiFileText aria-hidden="true" /> Résumé</button>
        <button id="reader-annotations-tab" type="button" role="tab" aria-controls="reader-annotations-panel" aria-selected={tab === 'annotations'} tabIndex={tab === 'annotations' ? 0 : -1} className={tab === 'annotations' ? 'active' : ''} onClick={() => onTabChange('annotations')}><FiEdit3 aria-hidden="true" /> Notes <i>{annotations.items.length}</i></button>
      </div>
      {tab === 'outline' ? (
        <div id="reader-outline-panel" role="tabpanel" aria-labelledby="reader-outline-tab">
          <nav aria-label="Plan du document">
            <h2>Plan du document</h2>
            {outline?.length > 0 ? outline.map((item) => (
              <button
                key={item.blockId}
                type="button"
                className={item.page === page ? 'current' : ''}
                aria-current={item.page === page ? 'location' : undefined}
                style={{ paddingLeft: `${12 + Math.min(item.level, 4) * 8}px` }}
                onClick={() => onOpenOutline(item)}
              >
                <span>{item.label}</span>
                {item.page > 0 && <small>{item.page}</small>}
              </button>
            )) : (
              <p>{pdfMode ? 'Aucun plan vérifié disponible pour ce PDF.' : metadataError || 'Le plan apparaîtra lorsque la structure sera disponible.'}</p>
            )}
          </nav>
          {showBacklinks && (
            <section className="sidebar-backlinks" aria-label="Documents du même module">
              <h2>Documents du même module</h2>
              {backlinks.map((item) => (
                <a
                  key={item.path}
                  className="sidebar-backlink"
                  href={`/read?path=${encodeURIComponent(item.path)}`}
                >
                  <strong>{item.title || getName(item.path)}</strong>
                  {item.reason && <small>{item.reason}</small>}
                </a>
              ))}
            </section>
          )}
        </div>
      ) : tab === 'summary' ? (
        <div id="reader-summary-panel" role="tabpanel" aria-labelledby="reader-summary-tab">
          <SummaryPanel
            title={title}
            statusLabel={statusLabel}
            structuredReady={structuredReady}
            readerMetadata={readerMetadata}
            metadataError={metadataError}
            outline={outline}
            pageCount={pageCount}
            onOpenOutline={onOpenOutline}
            onAskSummary={onAskSummary}
            pdfMode={pdfMode}
          />
        </div>
      ) : (
        <div id="reader-annotations-panel" role="tabpanel" aria-labelledby="reader-annotations-tab">
          <AnnotationPanel
            items={annotations.items}
            authenticated={authenticated}
            loading={annotations.loading}
            saving={annotations.saving}
            error={annotations.error}
            onRequireAuth={onRequireAuth}
            onOpen={onOpenAnnotation}
            onUpdate={annotations.update}
            onDelete={annotations.remove}
            onRetry={() => void annotations.reload()}
            onExport={onExportAnnotations}
          />
        </div>
      )}
    </aside>
  );
}

/**
 * Picks same-module then content items (max BACKLINK_LIMIT, deduped by path,
 * excluding the open document). Mirrors the payload guards of the home rail:
 * a disabled or malformed payload yields no backlinks at all.
 */
function selectBacklinks(payload, currentPath) {
  if (!payload?.ok || !payload?.enabled || !Array.isArray(payload.groups)) return [];
  const excluded = String(currentPath || '').trim();
  const seen = new Set();
  const items = [];
  for (const groupId of BACKLINK_GROUP_IDS) {
    const group = payload.groups.find((entry) => String(entry?.id || '') === groupId);
    const groupItems = Array.isArray(group?.items) ? group.items : [];
    for (const item of groupItems) {
      if (items.length >= BACKLINK_LIMIT) return items;
      const path = String(item?.path || '').trim();
      if (!path || path === excluded || seen.has(path)) continue;
      seen.add(path);
      items.push({ path, title: String(item?.title || ''), reason: String(item?.reason || '') });
    }
  }
  return items;
}
