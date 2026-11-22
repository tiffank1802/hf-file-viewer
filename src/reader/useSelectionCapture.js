import { useCallback, useRef, useState } from 'react';
import { emitReaderMetric, metricBucket } from './readerMetrics';
import {
  buildPdfSelectionAnchor,
  buildStructuredSelectionAnchor,
  MAX_SELECTION_CHARS,
  MAX_SELECTION_PAGES,
  MAX_SELECTION_ZONES,
} from './selectionAnchor.js';

function selectionElement(node) {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
}

/**
 * Captures a DOM selection into a reader anchor. Geometry conversion stays
 * here: an in-flight capture is discarded when the document, revision, mode
 * or zoom changes so it can never complete against another viewport.
 */
export function useSelectionCapture({ mode, pdfRevision, pdfRef, pdfIndexPages, onSelect, onPage }) {
  const [error, setError] = useState('');
  const sequence = useRef(0);

  const invalidate = useCallback(() => {
    sequence.current += 1;
  }, []);

  const capture = useCallback(async (focusToolbar = false) => {
    const current = ++sequence.current;
    const browserSelection = window.getSelection();
    if (!browserSelection || browserSelection.isCollapsed || browserSelection.rangeCount === 0) return;
    onSelect(null);
    const range = browserSelection.getRangeAt(0);
    const quote = browserSelection.toString().replace(/\s+/g, ' ').trim();
    if (quote.length < 2) return;
    if (Array.from(quote).length > MAX_SELECTION_CHARS) {
      setError('La sélection dépasse 2 000 caractères. Choisissez un passage plus court.');
      return;
    }
    setError('');
    const rangeRect = range.getBoundingClientRect();
    const position = { center: rangeRect.left + rangeRect.width / 2, top: rangeRect.top, bottom: rangeRect.bottom };

    if (mode === 'structured') {
      const startElement = selectionElement(range.startContainer)?.closest?.('[data-reader-block]');
      const endElement = selectionElement(range.endContainer)?.closest?.('[data-reader-block]');
      if (!startElement || !endElement || startElement.dataset.blockId !== endElement.dataset.blockId) return;
      const anchor = buildStructuredSelectionAnchor({
        quote,
        blockId: startElement.dataset.blockId,
        blockText: startElement.innerText || startElement.textContent || '',
        page: Number(startElement.dataset.page) || 0,
      });
      if (!anchor) return;
      if (anchor.page > 0) onPage(anchor.page);
      onSelect({ anchor, position, focusToolbar });
      emitReaderMetric('selection', {
        mode: 'structured', outcome: 'anchored',
        selectionLength: metricBucket(Array.from(quote).length, [10, 50, 200, 500, 2000]),
      });
      return;
    }

    if (!pdfRevision) {
      setError('Vérification de la version du PDF en cours ou indisponible. Réessayez après son chargement.');
      return;
    }
    const startElement = selectionElement(range.startContainer)?.closest?.('.reader-pdf-text');
    const endElement = selectionElement(range.endContainer)?.closest?.('.reader-pdf-text');
    const firstPage = Number(startElement?.closest?.('[data-reader-page]')?.dataset.readerPage);
    const lastPage = Number(endElement?.closest?.('[data-reader-page]')?.dataset.readerPage);
    if (!startElement || !endElement || !firstPage || !lastPage || lastPage < firstPage) return;
    if (lastPage - firstPage + 1 > MAX_SELECTION_PAGES) {
      setError('Sélectionnez au maximum 8 pages à la fois.');
      return;
    }
    const segments = [];
    const quotes = [];
    const pageTexts = [];
    for (let pageNumber = firstPage; pageNumber <= lastPage; pageNumber += 1) {
      const pageElement = document.querySelector(`[data-reader-page="${pageNumber}"]`);
      const textLayer = pageElement?.querySelector('.reader-pdf-text');
      if (!pageElement || !textLayer) {
        setError('Toutes les pages sélectionnées doivent être chargées à l’écran.');
        return;
      }
      const pageRange = document.createRange();
      pageRange.selectNodeContents(textLayer);
      if (pageNumber === firstPage) pageRange.setStart(range.startContainer, range.startOffset);
      if (pageNumber === lastPage) pageRange.setEnd(range.endContainer, range.endOffset);
      const pageQuote = pageRange.toString().replace(/\s+/g, ' ').trim();
      if (!pageQuote) continue;
      const rects = [...pageRange.getClientRects()];
      const segment = await pdfRef.current?.selectionGeometry(pageNumber, rects, pageElement.getBoundingClientRect());
      if (current !== sequence.current) return;
      if (!segment?.quads?.length) {
        setError('Impossible de positionner cette sélection sur la page PDF.');
        return;
      }
      segments.push(segment);
      quotes.push(pageQuote);
      pageTexts.push(pdfIndexPages?.get(pageNumber) || textLayer.innerText || textLayer.textContent || '');
    }
    if (segments.reduce((count, item) => count + item.quads.length, 0) > MAX_SELECTION_ZONES) {
      setError('La sélection contient plus de 32 zones. Choisissez un passage plus court.');
      return;
    }
    const anchor = buildPdfSelectionAnchor({
      quote: quotes.join(' '), segments, sourceRevision: pdfRevision, pageText: pageTexts.join(' '),
    });
    if (!anchor) {
      setError('Cette sélection ne peut pas être ancrée. Choisissez un passage plus court.');
      return;
    }
    onSelect({ anchor, position, focusToolbar });
    emitReaderMetric('selection', {
      mode: 'pdf', outcome: 'geometric',
      selectionLength: metricBucket(Array.from(anchor.quote).length, [10, 50, 200, 500, 2000]),
    });
  }, [mode, pdfRevision, pdfRef, pdfIndexPages, onSelect, onPage]);

  return { capture, error, clearError: () => setError(''), invalidate };
}
