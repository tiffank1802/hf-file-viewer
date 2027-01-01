import { useMemo, useState } from 'react';
import { answerGraphToMermaid, buildAnswerGraph } from './markdownParse';
import { MermaidArtifact } from './artifacts';

/**
 * Interactive Mermaid flowchart view of an assistant answer: converts the
 * markdown hierarchy (headings -> branches, items/paragraphs/code -> leaves)
 * into a sanitized flowchart TD / LR diagram rendered via lazy-loaded Mermaid.
 */
export default function AnswerGraph({ text }) {
  const [direction, setDirection] = useState('TD');
  const nodes = useMemo(() => buildAnswerGraph(text || ''), [text]);
  const definition = useMemo(() => answerGraphToMermaid(nodes, direction), [nodes, direction]);

  if (!nodes.length || !definition) return null;

  const directionToggle = (
    <button
      type="button"
      className="md-graph-dir"
      aria-label={direction === 'TD' ? 'Afficher horizontalement' : 'Afficher verticalement'}
      title={direction === 'TD' ? 'Passer en horizontal (LR)' : 'Passer en vertical (TD)'}
      onClick={() => setDirection((d) => (d === 'TD' ? 'LR' : 'TD'))}
    >
      {direction === 'TD' ? 'TD' : 'LR'}
    </button>
  );

  return (
    <div className="md-graph" role="region" aria-label="Graphe de la réponse">
      <MermaidArtifact code={definition} title="Structure de la réponse" headerExtra={directionToggle} />
    </div>
  );
}
