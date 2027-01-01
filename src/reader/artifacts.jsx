import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { FiCheck, FiCopy, FiDownload, FiMaximize2, FiMinus, FiPlus, FiRefreshCw, FiX } from 'react-icons/fi';
import { FileTypeIcon } from '../components/Icons';
import { getFileKind } from '../utils/files';
import { parseChartSpec, sanitizeSvgMarkup } from './markdownParse';

// Lazy-loaded so Mermaid stays out of the initial bundle chunk.
let mermaidLoader = null;
function loadMermaid() {
  if (!mermaidLoader) {
    mermaidLoader = import('mermaid').then((mod) => mod.default || mod);
  }
  return mermaidLoader;
}

function isDarkTheme() {
  if (typeof document === 'undefined') return false;
  const theme = document.documentElement?.dataset?.theme;
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
}

// Re-exported so artifact consumers (and tests) can reach the pure
// helpers from this module too; both live in markdownParse.js because
// node:test cannot import JSX.
export { parseChartSpec, sanitizeSvgMarkup };

// ---------------------------------------------------------------------------
// File references
// ---------------------------------------------------------------------------

export function FileReference({ path, label }) {
  const safePath = String(path ?? '');
  const segments = safePath.split('/').filter((segment) => segment !== '' && segment !== '.');
  const basename = segments.length > 0 ? segments[segments.length - 1] : safePath;
  const dirname = segments.slice(0, -1).slice(-2).join('/');
  // Prefer the app's own SPA navigation (it knows how to route a document);
  // the plain href stays as the no-JS / unhandled fallback.
  const openInApp = (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
    const handled = !window.dispatchEvent(new CustomEvent('enise-open-document', {
      detail: { path: safePath },
      cancelable: true,
    }));
    if (handled) event.preventDefault();
  };
  return (
    <a className="md-file" href={`/read?path=${encodeURIComponent(safePath)}`} title={safePath} onClick={openInApp}>
      <span className="md-file-icon"><FileTypeIcon kind={getFileKind(safePath)} size={20} /></span>
      <span className="md-file-name">{label || basename}</span>
      <span className="md-file-dir">{dirname}</span>
    </a>
  );
}

// ---------------------------------------------------------------------------
// Chart artifacts (inline SVG only, no chart library)
// ---------------------------------------------------------------------------

const CHART_COLORS = [
  '#2563eb', '#dc2626', '#059669', '#d97706', '#7c3aed', '#0891b2',
  '#db2777', '#65a30d', '#ea580c', '#4f46e5', '#0d9488', '#9333ea',
];

const clipChartLabel = (label) => Array.from(String(label ?? '')).slice(0, 12).join('');
const chartPointTitle = (point) => `${point.label}: ${point.value}`;
const round2 = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? Number(number.toFixed(2)) : 0;
};

function chartCodeText(spec, code) {
  if (typeof code === 'string') return code;
  if (typeof spec === 'string') return spec;
  if (spec && typeof spec === 'object') {
    try {
      return JSON.stringify(spec);
    } catch {
      return '';
    }
  }
  return '';
}

function renderBarChart(data) {
  const left = 36;
  const right = 308;
  const top = 12;
  const baseline = 150;
  const plotWidth = right - left;
  const plotHeight = baseline - top;
  const max = Math.max(...data.map((point) => point.value), 0);
  const slot = plotWidth / data.length;
  const rectWidth = Math.min(28, slot * 0.62);
  return (
    <>
      <line x1={left} y1={baseline} x2={right} y2={baseline} stroke="currentColor" strokeWidth="1" opacity="0.35" />
      {data.map((point, index) => {
        const height = max > 0 ? (point.value / max) * plotHeight : 0;
        const x = left + slot * index + (slot - rectWidth) / 2;
        return (
          <g key={`${point.label}-${index}`}>
            <rect
              x={round2(x)}
              y={round2(baseline - height)}
              width={round2(rectWidth)}
              height={round2(height)}
              fill={CHART_COLORS[index % CHART_COLORS.length]}
            >
              <title>{chartPointTitle(point)}</title>
            </rect>
            <text
              x={round2(left + slot * index + slot / 2)}
              y={baseline + 14}
              textAnchor="middle"
              fontSize="9"
              fill="currentColor"
            >
              {clipChartLabel(point.label)}
            </text>
          </g>
        );
      })}
    </>
  );
}

function renderLineChart(data) {
  const left = 36;
  const right = 308;
  const top = 14;
  const baseline = 150;
  const plotWidth = right - left;
  const plotHeight = baseline - top;
  const max = Math.max(...data.map((point) => point.value), 0);
  const points = data.map((point, index) => {
    const x = data.length === 1 ? (left + right) / 2 : left + (index * plotWidth) / (data.length - 1);
    const y = baseline - (max > 0 ? (point.value / max) * plotHeight : 0);
    return { x, y, point };
  });
  return (
    <>
      <line x1={left} y1={baseline} x2={right} y2={baseline} stroke="currentColor" strokeWidth="1" opacity="0.35" />
      <polyline
        points={points.map(({ x, y }) => `${round2(x)},${round2(y)}`).join(' ')}
        fill="none"
        stroke="#2563eb"
        strokeWidth="2"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {points.map(({ x, y, point }, index) => (
        <g key={`${point.label}-${index}`}>
          <circle cx={round2(x)} cy={round2(y)} r="3.5" fill={CHART_COLORS[index % CHART_COLORS.length]}>
            <title>{chartPointTitle(point)}</title>
          </circle>
          <text x={round2(x)} y={baseline + 14} textAnchor="middle" fontSize="9" fill="currentColor">
            {clipChartLabel(point.label)}
          </text>
        </g>
      ))}
    </>
  );
}

function renderPieChart(data) {
  const cx = 160;
  const cy = 80;
  const radius = 62;
  const total = data.reduce((sum, point) => sum + point.value, 0);
  if (total <= 0) {
    return (
      <circle cx={cx} cy={cy} r={radius} fill="none" stroke="currentColor" strokeWidth="1" opacity="0.4">
        <title>{data.map((point) => chartPointTitle(point)).join(', ')}</title>
      </circle>
    );
  }
  let angle = -Math.PI / 2;
  return (
    <>
      {data.map((point, index) => {
        const fraction = point.value / total;
        const sliceAngle = fraction * Math.PI * 2;
        const startAngle = angle;
        const endAngle = angle + sliceAngle;
        angle = endAngle;
        if (point.value <= 0 || sliceAngle <= 0) return null;
        const color = CHART_COLORS[index % CHART_COLORS.length];
        const showLabel = sliceAngle * (180 / Math.PI) >= 15;
        const midAngle = startAngle + sliceAngle / 2;
        const labelX = cx + Math.cos(midAngle) * radius * 0.62;
        const labelY = cy + Math.sin(midAngle) * radius * 0.62;
        if (sliceAngle >= Math.PI * 2 - 1e-9) {
          return (
            <g key={`${point.label}-${index}`}>
              <circle cx={cx} cy={cy} r={radius} fill={color}>
                <title>{chartPointTitle(point)}</title>
              </circle>
              {showLabel && (
                <text x={round2(cx)} y={round2(cy)} textAnchor="middle" fontSize="9" fill="#fff">
                  {clipChartLabel(point.label)}
                </text>
              )}
            </g>
          );
        }
        const x1 = cx + Math.cos(startAngle) * radius;
        const y1 = cy + Math.sin(startAngle) * radius;
        const x2 = cx + Math.cos(endAngle) * radius;
        const y2 = cy + Math.sin(endAngle) * radius;
        const largeArc = sliceAngle > Math.PI ? 1 : 0;
        const path = `M ${cx} ${cy} L ${round2(x1)} ${round2(y1)} A ${radius} ${radius} 0 ${largeArc} 1 ${round2(x2)} ${round2(y2)} Z`;
        return (
          <g key={`${point.label}-${index}`}>
            <path d={path} fill={color}>
              <title>{chartPointTitle(point)}</title>
            </path>
            {showLabel && (
              <text x={round2(labelX)} y={round2(labelY)} textAnchor="middle" fontSize="9" fill="#fff">
                {clipChartLabel(point.label)}
              </text>
            )}
          </g>
        );
      })}
    </>
  );
}

export function ChartArtifact({ spec, code, title }) {
  const heading = title || 'Graphe';
  const codeText = chartCodeText(spec, code);
  const parsed = parseChartSpec(codeText);
  if (!parsed.ok) {
    return (
      <figure className="md-artifact md-artifact-chart">
        <figcaption className="md-artifact-title">{heading}</figcaption>
        <pre className="md-artifact-error"><code>{codeText}</code></pre>
      </figure>
    );
  }
  const { type, data } = parsed.spec;
  return (
    <figure className="md-artifact md-artifact-chart">
      <figcaption className="md-artifact-title">{heading}</figcaption>
      <svg viewBox="0 0 320 180" width="100%" role="img" aria-label={heading}>
        {type === 'line' ? renderLineChart(data) : type === 'pie' ? renderPieChart(data) : renderBarChart(data)}
      </svg>
    </figure>
  );
}

// ---------------------------------------------------------------------------
// SVG artifacts (sanitized, then shown as an image — never inline HTML)
// ---------------------------------------------------------------------------

export function SvgArtifact({ code, title }) {
  const heading = title || 'Schéma';
  const codeText = String(code ?? '');
  const sanitized = useMemo(() => sanitizeSvgMarkup(codeText), [codeText]);
  if (!sanitized.ok) {
    return (
      <figure className="md-artifact">
        <figcaption className="md-artifact-title">{heading}</figcaption>
        <pre className="md-artifact-error"><code>{codeText}</code></pre>
      </figure>
    );
  }
  const src = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(sanitized.svg)))}`;
  return (
    <figure className="md-artifact">
      <figcaption className="md-artifact-title">{heading}</figcaption>
      <img className="md-artifact-svg" alt={heading} src={src} />
    </figure>
  );
}

// ---------------------------------------------------------------------------
// HTML artifacts (sandboxed iframe with an empty sandbox: no scripts)
// ---------------------------------------------------------------------------

export function HtmlArtifact({ code, title }) {
  const heading = title || 'Aperçu HTML';
  const codeText = String(code ?? '');
  const [showCode, setShowCode] = useState(false);
  return (
    <details className="md-artifact md-artifact-html" open>
      <summary>{heading}</summary>
      <iframe
        className="md-artifact-frame"
        sandbox=""
        title={heading}
        srcDoc={codeText}
        height={320}
        loading="lazy"
      />
      <button
        type="button"
        className="md-artifact-toggle"
        aria-expanded={showCode}
        onClick={() => setShowCode((visible) => !visible)}
      >
        Voir le code
      </button>
      {showCode && (
        <pre className="md-pre"><code className="md-code">{codeText}</code></pre>
      )}
    </details>
  );
}

// ---------------------------------------------------------------------------
// Mermaid diagram artifacts (lazy import, strict security, streaming fallback)
// ---------------------------------------------------------------------------

export function MermaidArtifact({ code, title, headerExtra = null }) {
  const heading = title || 'Diagramme';
  const codeText = String(code ?? '').trim();
  const reactId = useId().replace(/[^A-Za-z0-9_]/g, '');
  const [svg, setSvg] = useState('');
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [modalZoom, setModalZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef(null);
  const modalRef = useRef(null);
  const expandBtnRef = useRef(null);
  const clampZoom = (value) => Math.min(2.2, Math.max(0.5, value));
  const clampModalZoom = (value) => Math.min(3, Math.max(0.5, value));

  useEffect(() => {
    const dialog = modalRef.current;
    if (!expanded || !dialog) return undefined;
    if (!dialog.open) dialog.showModal();
    const trigger = expandBtnRef.current;
    return () => {
      if (dialog.open) dialog.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [expanded]);

  const resetModalView = () => {
    setModalZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const onStagePointerDown = (event) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origX: pan.x, origY: pan.y };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
  };

  const onStagePointerMove = (event) => {
    if (!dragRef.current || dragRef.current.pointerId !== event.pointerId) return;
    setPan({
      x: dragRef.current.origX + (event.clientX - dragRef.current.startX),
      y: dragRef.current.origY + (event.clientY - dragRef.current.startY),
    });
  };

  const onStagePointerUp = (event) => {
    if (!dragRef.current || dragRef.current.pointerId !== event.pointerId) return;
    dragRef.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    setDragging(false);
  };

  useEffect(() => {
    if (!codeText) {
      setSvg('');
      setFailed(false);
      return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const mermaid = await loadMermaid();
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: isDarkTheme() ? 'dark' : 'default',
          flowchart: { useMaxWidth: true, htmlLabels: false, curve: 'basis' },
        });
        const renderId = `mmd_${reactId}_${Date.now().toString(36)}`;
        const result = await mermaid.render(renderId, codeText);
        if (cancelled) return;
        const renderedSvg = result?.svg || '';
        if (!renderedSvg) {
          setFailed(true);
          return;
        }
        setSvg(renderedSvg);
        setFailed(false);
      } catch {
        // Streaming fallback: incomplete/invalid syntax shows the source code.
        if (!cancelled) {
          setSvg('');
          setFailed(true);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [codeText, reactId]);

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(codeText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard denials
    }
  };

  const downloadSvg = () => {
    if (!svg) return;
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${(heading || 'diagramme').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.svg`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const svgSrc = useMemo(() => {
    if (!svg) return '';
    return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;
  }, [svg]);

  return (
    <figure className="md-artifact md-mermaid">
      <div className="md-mermaid-head">
        <figcaption className="md-artifact-title">{heading}</figcaption>
        <div className="md-mermaid-controls">
          {headerExtra}
          {!failed && svgSrc && (
            <>
              <button type="button" aria-label="Zoomer moins" onClick={() => setZoom((z) => clampZoom(z - 0.15))}><FiMinus aria-hidden="true" /></button>
              <button type="button" aria-label="Réinitialiser le zoom" onClick={() => setZoom(1)}>{Math.round(zoom * 100)} %</button>
              <button type="button" aria-label="Zoomer plus" onClick={() => setZoom((z) => clampZoom(z + 0.15))}><FiPlus aria-hidden="true" /></button>
              <button type="button" aria-label="Télécharger le SVG" title="Télécharger SVG" onClick={downloadSvg}><FiDownload aria-hidden="true" /></button>
              <button ref={expandBtnRef} type="button" aria-label="Agrandir le diagramme" title="Plein écran" onClick={() => { resetModalView(); setExpanded(true); }}><FiMaximize2 aria-hidden="true" /></button>
            </>
          )}
          <button type="button" aria-label="Copier le code Mermaid" title="Copier" onClick={copyCode}>
            {copied ? <FiCheck aria-hidden="true" /> : <FiCopy aria-hidden="true" />}
          </button>
        </div>
      </div>
      {failed || !svgSrc ? (
        <pre className="md-pre md-mermaid-fallback"><code className="md-code">{codeText}</code></pre>
      ) : (
        <div
          className="md-mermaid-viewport"
          onWheel={(event) => {
            if (!event.ctrlKey && !event.metaKey) return;
            event.preventDefault();
            setZoom((current) => clampZoom(current - event.deltaY * 0.002));
          }}
        >
          <img
            src={svgSrc}
            alt={heading}
            className="md-mermaid-img"
            style={{ transform: `scale(${zoom})`, transformOrigin: 'top center' }}
          />
        </div>
      )}
      {expanded && svgSrc && (
        <dialog
          ref={modalRef}
          className="md-mermaid-modal"
          aria-label={`${heading} — plein écran`}
          onCancel={(event) => { event.preventDefault(); setExpanded(false); }}
          onClick={(event) => { if (event.target === event.currentTarget) setExpanded(false); }}
        >
          <div className="md-mermaid-modal-inner">
            <div className="md-mermaid-head">
              <strong className="md-artifact-title">{heading}</strong>
              <div className="md-mermaid-controls">
                {headerExtra}
                <button type="button" aria-label="Zoomer moins" onClick={() => setModalZoom((z) => clampModalZoom(z - 0.25))}><FiMinus aria-hidden="true" /></button>
                <button type="button" aria-label="Réinitialiser le zoom" onClick={resetModalView}>{Math.round(modalZoom * 100)} %</button>
                <button type="button" aria-label="Zoomer plus" onClick={() => setModalZoom((z) => clampModalZoom(z + 0.25))}><FiPlus aria-hidden="true" /></button>
                <button type="button" aria-label="Recentrer le diagramme" title="Recentrer" onClick={resetModalView}><FiRefreshCw aria-hidden="true" /></button>
                <button type="button" aria-label="Télécharger le SVG" title="Télécharger SVG" onClick={downloadSvg}><FiDownload aria-hidden="true" /></button>
                <button type="button" aria-label="Copier le code Mermaid" title="Copier" onClick={copyCode}>{copied ? <FiCheck aria-hidden="true" /> : <FiCopy aria-hidden="true" />}</button>
                <button type="button" aria-label="Fermer le plein écran" title="Fermer" onClick={() => setExpanded(false)}><FiX aria-hidden="true" /></button>
              </div>
            </div>
            <div
              className={`md-mermaid-modal-stage${dragging ? ' is-dragging' : ''}`}
              onPointerDown={onStagePointerDown}
              onPointerMove={onStagePointerMove}
              onPointerUp={onStagePointerUp}
              onPointerCancel={onStagePointerUp}
              onWheel={(event) => {
                if (!event.ctrlKey && !event.metaKey) return;
                event.preventDefault();
                setModalZoom((current) => clampModalZoom(current - event.deltaY * 0.002));
              }}
            >
              <img
                src={svgSrc}
                alt={heading}
                draggable={false}
                className="md-mermaid-modal-img"
                style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${modalZoom})` }}
              />
            </div>
          </div>
        </dialog>
      )}
    </figure>
  );
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export function ArtifactRenderer({ kind, code, title }) {
  switch (kind) {
    case 'mermaid':
      return <MermaidArtifact code={code} title={title} />;
    case 'chart':
      return <ChartArtifact code={code} title={title} />;
    case 'svg':
      return <SvgArtifact code={code} title={title} />;
    case 'html':
      return <HtmlArtifact code={code} title={title} />;
    default:
      return (
        <figure className="md-artifact">
          {title ? <figcaption className="md-artifact-title">{title}</figcaption> : null}
          <pre className="md-artifact-error"><code>{String(code ?? '')}</code></pre>
        </figure>
      );
  }
}
