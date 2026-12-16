import { useMemo, useState } from 'react';
import { FiMinus, FiPlus } from 'react-icons/fi';
import { buildAnswerGraph } from './markdownParse';

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;

/**
 * Collapsible tree view of an assistant answer: the markdown structure
 * (headings -> branches, items/paragraphs/code -> leaves) rendered with
 * the FULL text of every node, wrapped and zoomable (buttons + Ctrl/⌘
 * wheel). Nothing is clipped: long labels wrap and the viewport scrolls.
 */
export default function AnswerGraph({ text }) {
  const nodes = useMemo(() => buildAnswerGraph(text || ''), [text]);
  const [zoom, setZoom] = useState(1);
  const clampZoom = (value) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));

  const renderNode = (node) => (
    <li key={node.id} className={`md-graph-node is-${node.type}`}>
      <span className="md-graph-label">{node.text}</span>
      {node.children.length > 0 && (
        <ul className="md-graph-children">{node.children.map(renderNode)}</ul>
      )}
    </li>
  );

  if (!nodes.length) return null;

  return (
    <div
      className="md-graph"
      role="region"
      aria-label="Structure de la réponse"
      onWheel={(event) => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        setZoom((current) => clampZoom(current - event.deltaY * 0.002));
      }}
    >
      <div className="md-graph-controls" role="group" aria-label="Zoom du graphe">
        <button type="button" aria-label="Zoomer moins" onClick={() => setZoom((z) => clampZoom(z - 0.15))}>
          <FiMinus aria-hidden="true" />
        </button>
        <button type="button" aria-label="Zoom à 100 %" onClick={() => setZoom(1)}>
          {Math.round(zoom * 100)} %
        </button>
        <button type="button" aria-label="Zoomer plus" onClick={() => setZoom((z) => clampZoom(z + 0.15))}>
          <FiPlus aria-hidden="true" />
        </button>
      </div>
      <div className="md-graph-viewport">
        <ul
          className="md-graph-roots"
          style={{ transform: `scale(${zoom})`, transformOrigin: '0 0', width: `${100 / zoom}%` }}
        >
          {nodes.map(renderNode)}
        </ul>
      </div>
    </div>
  );
}
