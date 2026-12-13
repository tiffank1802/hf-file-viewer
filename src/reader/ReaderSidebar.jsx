import { useCallback } from 'react';
import { FiEdit3, FiList, FiRefreshCw, FiX } from 'react-icons/fi';
import AnnotationPanel from './AnnotationPanel';

/** Outline and annotation dock. Pure presentation: navigation stays in the workspace. */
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
}) {
  const onTabsKeyDown = useCallback((event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const target = event.key === 'ArrowRight' || event.key === 'End' ? 'annotations' : 'outline';
    onTabChange(target);
    window.requestAnimationFrame(() => document.getElementById(`reader-${target}-tab`)?.focus());
  }, [onTabChange]);

  if (!open) return null;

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
