import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchPDFRevision, fetchReaderDocument } from '../services/reader';
import { emitReaderMetric, metricBucket } from './readerMetrics';

/**
 * Loads document metadata and the PDF revision. The workspace decides when a
 * resolved revision invalidates an active selection; nothing here writes to
 * the reader session. The SHA-256 fallback stays in the workspace because it
 * depends on the loaded PDF document.
 */
export function useReaderSource({ sourcePath, kind, setPageCount, sourceRevision = '' }) {
  const [metadata, setMetadata] = useState(null);
  const [metadataError, setMetadataError] = useState('');
  const [metadataAttempt, setMetadataAttempt] = useState(0);
  const metadataStartedAt = useRef(0);
  const metadataErrorRef = useRef('');
  const [pdfIdentity, setPdfIdentity] = useState({ strategy: '', revision: '', error: '' });
  const [pdfIdentityAttempt, setPdfIdentityAttempt] = useState(0);

  useEffect(() => {
    if (!sourcePath || kind !== 'pdf') return undefined;
    const controller = new AbortController();
    setPdfIdentity({ strategy: '', revision: '', error: '' });
    fetchPDFRevision(sourcePath, controller.signal)
      .then((identity) => {
        if (identity.strategy !== 'strong-etag' && identity.strategy !== 'sha256') throw new Error('Version du PDF indisponible.');
        setPdfIdentity({ ...identity, error: '' });
      })
      .catch((error) => {
        if (error.name !== 'AbortError') setPdfIdentity({ strategy: '', revision: '', error: error.message || 'Version du PDF indisponible.' });
      });
    return () => controller.abort();
  }, [kind, sourcePath, pdfIdentityAttempt]);

  const retryPDF = useCallback(() => setPdfIdentityAttempt((value) => value + 1), []);

  useEffect(() => {
    if (!sourcePath || (kind === 'pdf' && !sourceRevision)) return undefined;
    const controller = new AbortController();
    metadataStartedAt.current = performance.now();
    setMetadata(null);
    setMetadataError('');
    metadataErrorRef.current = '';
    fetchReaderDocument(sourcePath, '', controller.signal, kind === 'pdf' ? sourceRevision : '')
      .then((value) => {
        setMetadata(value);
        if (kind !== 'pdf' && Number(value.pageCount) > 0) setPageCount?.(Number(value.pageCount));
        emitReaderMetric('metadata', {
          kind: value.kind || kind,
          status: value.status || 'unknown',
          outcome: 'success',
          pageCount: metricBucket(value.pageCount),
          blockCount: metricBucket(value.blockCount),
          durationMs: performance.now() - metadataStartedAt.current,
        });
      })
      .catch((error) => {
        if (error.name !== 'AbortError') {
          metadataErrorRef.current = error.message;
          setMetadataError(error.message);
          emitReaderMetric('metadata', {
            kind,
            outcome: 'error',
            durationMs: performance.now() - metadataStartedAt.current,
          });
        }
      });
    return () => controller.abort();
  }, [kind, sourcePath, metadataAttempt, setPageCount, sourceRevision]);

  const retryMetadata = useCallback(() => setMetadataAttempt((value) => value + 1), []);
  const retryMetadataIfFailed = useCallback(() => {
    if (metadataErrorRef.current) setMetadataAttempt((value) => value + 1);
  }, []);

  return {
    metadata, metadataError, retryMetadata, retryMetadataIfFailed,
    pdfIdentity, retryPDF,
  };
}
