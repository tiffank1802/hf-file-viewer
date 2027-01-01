import { useEffect, useRef, useState } from 'react';
import {
  FiAlertCircle,
  FiBookOpen,
  FiCheckCircle,
  FiChevronLeft,
  FiClock,
  FiColumns,
  FiFileText,
  FiGrid,
  FiLoader,
  FiMinus,
  FiMoreHorizontal,
  FiPlus,
  FiSearch,
  FiSidebar,
  FiX,
} from 'react-icons/fi';

/**
 * Reader top bar: back button, document title, inline page/zoom/search
 * controls, and a dropdown grouping secondary actions (infinite-canvas link,
 * save status, mode switch, panel toggles and close).
 */
export default function ReaderHeader({
  title,
  path,
  pdfAvailable,
  structuredReady,
  pdfView,
  page,
  pageCount,
  zoom,
  onZoom,
  onPage,
  sidebarOpen,
  assistantOpen,
  onClose,
  onSelectViewMode,
  onToggleSidebar,
  onToggleAssistant,
  onOpenSearch,
  onAnnotate,
  onReturnToCanvas,
  saveStatus = null,
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuWrapRef = useRef(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onPointerDown = (event) => {
      if (!menuWrapRef.current?.contains(event.target)) setMenuOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      // Capture phase + stopPropagation: closing the menu must not fall
      // through to the workspace Escape handler (which closes the reader).
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuOpen]);

  // Idle (or absent) renders nothing: the pill only appears once the user
  // has modified something, so saving stays visible without permanent noise.
  const showSaveStatus = Boolean(saveStatus?.label && saveStatus.kind && saveStatus.kind !== 'idle');
  let saveStatusIcon = <FiClock aria-hidden="true" />;
  if (saveStatus?.kind === 'saved') {
    saveStatusIcon = <FiCheckCircle aria-hidden="true" />;
  } else if (saveStatus?.kind === 'saving') {
    saveStatusIcon = <FiLoader aria-hidden="true" className="reader-save-spin" />;
  } else if (saveStatus?.kind === 'error') {
    saveStatusIcon = <FiAlertCircle aria-hidden="true" />;
  }

  const closeMenu = () => setMenuOpen(false);

  return (
    <header className="reader-header">
      <button type="button" onClick={onClose} aria-label="Revenir à la bibliothèque"><FiChevronLeft aria-hidden="true" /></button>
      <div className="reader-title">
        <FiBookOpen aria-hidden="true" />
        <span><strong>{title}</strong><small>{path}</small></span>
      </div>
      <div className="reader-header-controls" aria-label="Contrôles de lecture">
        {pdfView && (
          <>
            <div className="reader-page-controls reader-inline-page">
              <label>
                <span className="sr-only">Page</span>
                <input
                  type="number"
                  min="1"
                  max={pageCount || undefined}
                  value={page}
                  aria-label="Numéro de page"
                  onChange={(event) => onPage(event.target.value)}
                />
              </label>
              <span>/ {pageCount || '—'}</span>
            </div>
            <div className="reader-page-controls reader-inline-zoom" role="group" aria-label="Zoom">
              <button
                type="button"
                onClick={() => onZoom((value) => Math.max(0.5, value - 0.1))}
                aria-label="Réduire le zoom"
                title="Réduire le zoom"
              >
                <FiMinus aria-hidden="true" />
              </button>
              <span className="reader-zoom-value">{Math.round(zoom * 100)} %</span>
              <button
                type="button"
                onClick={() => onZoom((value) => Math.min(2.2, value + 0.1))}
                aria-label="Augmenter le zoom"
                title="Augmenter le zoom"
              >
                <FiPlus aria-hidden="true" />
              </button>
            </div>
          </>
        )}
        <button
          type="button"
          className="reader-search-toggle"
          onClick={onOpenSearch || onToggleSidebar}
          aria-label="Rechercher dans le document"
          title="Rechercher dans le document"
        >
          <FiSearch aria-hidden="true" />
        </button>
      </div>
      <div className="reader-menu-wrap" ref={menuWrapRef}>
        <button
          type="button"
          className="reader-menu-toggle"
          aria-label="Menu du lecteur"
          aria-haspopup="true"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <FiMoreHorizontal aria-hidden="true" /><span>Menu</span>
        </button>
        {menuOpen && (
          <div className="reader-menu" aria-label="Menu du lecteur">
            {onReturnToCanvas && (
              <button
                type="button"
                className="reader-menu-item"
                onClick={() => { closeMenu(); onReturnToCanvas(); }}
                aria-label="Retour au canvas"
                title="Revenir au canvas infini"
              >
                <FiGrid aria-hidden="true" /> Retour au canvas
              </button>
            )}
            {onAnnotate && (
              <button
                type="button"
                className="reader-menu-canvas"
                onClick={() => { closeMenu(); onAnnotate(); }}
                aria-label="Ouvrir dans le canvas infini"
                title="Ouvrir le canvas infini pour ce document"
              >
                <FiGrid aria-hidden="true" /> Ouvrir dans le canvas infini
              </button>
            )}
            {showSaveStatus && (
              <div className="reader-menu-row">
                <span
                  className={`reader-save-status is-${saveStatus.kind}`}
                  role="status"
                  aria-live="polite"
                  title={saveStatus.title || undefined}
                >
                  {saveStatusIcon}
                  {saveStatus.label}
                </span>
              </div>
            )}
            {pdfAvailable && structuredReady && (
              <div className="reader-menu-row">
                <div className="reader-mode-switch" role="group" aria-label="Mode de lecture">
                  <button type="button" aria-pressed={pdfView} className={pdfView ? 'active' : ''} onClick={() => onSelectViewMode('pdf')}><FiBookOpen aria-hidden="true" /> PDF</button>
                  <button type="button" aria-pressed={!pdfView} className={!pdfView ? 'active' : ''} onClick={() => onSelectViewMode('structured')}><FiFileText aria-hidden="true" /> Structuré</button>
                </div>
              </div>
            )}
            {!pdfView && (
              <div className="reader-menu-row">
                <span className="reader-structured-label"><FiFileText aria-hidden="true" /> Lecture accessible</span>
              </div>
            )}
            <button
              type="button"
              className={`reader-menu-item${sidebarOpen ? ' active' : ''}`}
              onClick={() => { closeMenu(); onToggleSidebar(); }}
              aria-label={sidebarOpen ? 'Masquer le plan et les notes' : 'Afficher le plan et les notes'}
              aria-expanded={sidebarOpen}
              aria-controls="reader-sidebar-panel"
            ><FiSidebar aria-hidden="true" /> Notes</button>
            <button
              type="button"
              className={`reader-menu-item${assistantOpen ? ' active' : ''}`}
              onClick={() => { closeMenu(); onToggleAssistant(); }}
              aria-label={assistantOpen ? 'Masquer l’assistant' : 'Afficher l’assistant'}
              aria-expanded={assistantOpen}
              aria-controls="reader-assistant-panel"
            ><FiColumns aria-hidden="true" /> Assistant</button>
            <button
              type="button"
              className="reader-menu-item"
              onClick={() => { closeMenu(); onClose(); }}
              aria-label="Fermer le lecteur"
            ><FiX aria-hidden="true" /> Fermer le lecteur</button>
          </div>
        )}
      </div>
    </header>
  );
}
