import { useMemo, useState } from 'react';
import { FiActivity, FiAlertCircle, FiAlertTriangle, FiCheck, FiCopy, FiInfo, FiZap } from 'react-icons/fi';
import CitationLink from '../components/CitationLink';
import AnswerGraph from './AnswerGraph';
import { ArtifactRenderer, FileReference } from './artifacts';
import { groupFileParagraphs, isSafeMarkdownUrl, isSafeReaderAssetUrl, parseMarkdownBlocks } from './markdownParse';

const ALERT_META = {
  note: { label: 'Note', Icon: FiInfo },
  tip: { label: 'Astuce', Icon: FiZap },
  important: { label: 'Important', Icon: FiAlertCircle },
  warning: { label: 'Attention', Icon: FiAlertTriangle },
  caution: { label: 'Prudence', Icon: FiAlertTriangle },
};

function CodeBlock({ lang, text }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard denials
    }
  };
  return (
    <div className="md-code-block">
      <div className="md-code-head">
        <span className="md-code-lang">{lang || 'code'}</span>
        <button type="button" className="md-code-copy" aria-label="Copier le code" onClick={copy}>
          {copied ? <><FiCheck aria-hidden="true" /> Copié</> : <><FiCopy aria-hidden="true" /> Copier</>}
        </button>
      </div>
      <pre className="md-pre">
        <code className="md-code">{text}</code>
      </pre>
    </div>
  );
}

// Citation markers ([S1], [S2], ...) are swapped for a private-use sentinel
// before Markdown parsing, then swapped back for CitationLink chips while
// the parsed tokens are rendered. Parsing the whole message once keeps a
// chip in-flow inside its paragraph/list item (as before), instead of
// splitting the message into fragments that each become their own block.
// Sentinel characters are stripped from the source first, so they can
// never collide with real message content. Inside code spans, fenced code
// and link labels the marker is restored as plain "[S1]" text.
const SENTINEL_START = '\uE000';
const SENTINEL_END = '\uE001';
const SENTINEL_MARKER = /^\uE000(S\d+)\uE001$/;
const SENTINEL_ANYWHERE = /\uE000(S\d+)\uE001/g;
const CITATION_MARKER = /\[S\d+\]/g;

function restoreCitationMarkers(value) {
  return String(value || '').replace(SENTINEL_ANYWHERE, '[$1]');
}

export function MarkdownText({ text, className, onToggleTask }) {
  const blocks = useMemo(() => groupFileParagraphs(parseMarkdownBlocks(text || '')), [text]);
  return (
    <div className={className ? `md-body ${className}` : 'md-body'}>
      {renderBlocks(blocks, null, onToggleTask)}
    </div>
  );
}

export function AssistantMessageBody({ message, citations, onCitation, onToggleTask }) {
  const [graphOpen, setGraphOpen] = useState(false);
  const [copiedAll, setCopiedAll] = useState(false);
  const rawText = typeof message === 'string'
    ? message
    : message?.text ?? message?.content ?? '';
  const citationList = dedupeCitations(
    Array.isArray(citations) ? citations : message?.citations,
  );
  const byId = new Map(citationList.map((citation) => [String(citation.citationId), citation]));

  const source = String(rawText || '').replace(/[\uE000\uE001]/g, '');
  const markedText = source.replace(CITATION_MARKER, (marker) => (
    `${SENTINEL_START}${marker.slice(1, -1)}${SENTINEL_END}`
  ));
  // No manual memo here: the marked source is derived per render and the
  // React compiler already memoizes the parse when it can preserve it.
  const blocks = groupFileParagraphs(parseMarkdownBlocks(markedText));

  // Preserve the previous ReaderAssistant semantics exactly: a marker with
  // a known citationId renders as a compact CitationLink chip in place; an
  // unknown [S<digits>] marker renders as the unverified-citation span.
  // Only [S<digits>] markers are special, so ordinary Markdown links and
  // bracketed text are never mistaken for citations.
  const citationForId = (id, key) => {
    const citation = byId.get(id);
    if (citation) {
      return <CitationLink key={key} citation={citation} onOpen={onCitation} compact />;
    }
    // No citations at all: the marker is just model text (the answer often
    // contains [S1]… with an empty evidence table) — never flag it as an
    // error. With citations present, an unknown id is worth flagging.
    if (citationList.length === 0) {
      return <span key={key}>[{id}]</span>;
    }
    return <span key={key} className="reader-unverified-citation">[citation non vérifiée]</span>;
  };

  // No references footer: citations stay visible only as the inline
  // [Sn] chips in the answer text (and in each surface's own chip list).
  return (
    <div className="md-body">
      {renderBlocks(blocks, citationForId, onToggleTask)}
      {source.trim() && (
        <div className="md-answer-actions">
          <button
            type="button"
            className="md-graph-button"
            aria-expanded={graphOpen}
            aria-label={graphOpen ? 'Masquer le graphe de cette réponse' : 'Afficher le graphe de cette réponse'}
            onClick={() => setGraphOpen((open) => !open)}
          >
            <FiActivity aria-hidden="true" />
            {graphOpen ? 'Masquer le graphe' : 'Graphe'}
          </button>
          <button
            type="button"
            className="md-graph-button"
            aria-label="Copier la réponse"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(source);
                setCopiedAll(true);
                setTimeout(() => setCopiedAll(false), 1800);
              } catch {
                // Ignore clipboard denials
              }
            }}
          >
            {copiedAll ? <><FiCheck aria-hidden="true" /> Copié</> : <><FiCopy aria-hidden="true" /> Copier</>}
          </button>
        </div>
      )}
      {graphOpen && <AnswerGraph text={source} />}
    </div>
  );
}

function dedupeCitations(citations) {
  if (!Array.isArray(citations)) return [];
  const seen = new Map();
  for (const citation of citations) {
    const id = String(citation?.citationId || '');
    if (!id.trim() || seen.has(id)) continue;
    seen.set(id, citation);
  }
  return [...seen.values()];
}

function renderBlocks(blocks, citationForId, onToggleTask, taskCounter = { value: 0 }) {
  return blocks.map((block, index) => {
    const key = `block-${index}`;
    switch (block.type) {
      case 'paragraph':
        return (
          <p key={key} className="md-p">
            {renderInlineTokens(block.inline, citationForId, key)}
          </p>
        );
      case 'file-group':
        return (
          <div key={key} className="md-file-list">
            {block.items.map((item, itemIndex) => (
              <FileReference key={`${key}-${itemIndex}`} path={item.path} label={item.label} />
            ))}
          </div>
        );
      case 'heading': {
        const Tag = `h${block.level}`;
        return <Tag key={key}>{renderInlineTokens(block.inline, citationForId, key)}</Tag>;
      }
      case 'list': {
        const Tag = block.ordered ? 'ol' : 'ul';
        return (
          <Tag key={key} className="md-list">
            {block.items.map((item, itemIndex) => {
              // v2 items are {task, checked?, inline}; tolerate the legacy
              // bare token-array shape defensively.
              const isTaskItem = !Array.isArray(item) && item && (item.task === true || item.type === 'task');
              const inline = Array.isArray(item) ? item : item?.inline;
              const taskIndex = isTaskItem ? taskCounter.value : null;
              if (isTaskItem) taskCounter.value += 1;
              return (
                <li
                  key={`${key}-${itemIndex}`}
                  className={isTaskItem ? 'md-li md-task' : 'md-li'}
                >
                  {isTaskItem && (
                    <input
                      type="checkbox"
                      className="md-task-box"
                      checked={Boolean(item.checked)}
                      disabled={!onToggleTask}
                      onChange={(event) => onToggleTask?.(taskIndex, event.target.checked)}
                    />
                  )}
                  {renderInlineTokens(inline, citationForId, `${key}-${itemIndex}`)}
                </li>
              );
            })}
          </Tag>
        );
      }
      case 'code':
        return <CodeBlock key={key} lang={block.lang} text={restoreCitationMarkers(block.text)} />;
      case 'table':
        return (
          <div key={key} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {(block.headers || []).map((cell, ci) => (
                    <th key={`${key}-h-${ci}`}>{renderInlineTokens(cell, citationForId, `${key}-h-${ci}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(block.rows || []).map((row, ri) => (
                  <tr key={`${key}-r-${ri}`}>
                    {row.map((cell, ci) => (
                      <td key={`${key}-r-${ri}-${ci}`}>{renderInlineTokens(cell, citationForId, `${key}-r-${ri}-${ci}`)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'artifact':
        return (
          <ArtifactRenderer
            key={key}
            kind={block.kind}
            code={block.code}
            title={block.title}
          />
        );
      case 'blockquote': {
        const meta = block.alert ? ALERT_META[block.alert] : null;
        if (meta) {
          const { label, Icon } = meta;
          return (
            <div key={key} className={`md-alert is-${block.alert}`} role="note">
              <div className="md-alert-title"><Icon aria-hidden="true" /> {label}</div>
              <div className="md-alert-body">{renderInlineTokens(block.inline, citationForId, key)}</div>
            </div>
          );
        }
        return (
          <blockquote key={key}>
            {renderInlineTokens(block.inline, citationForId, key)}
          </blockquote>
        );
      }
      case 'hr':
        return <hr key={key} />;
      default:
        return null;
    }
  });
}

function renderInlineTokens(tokens, citationForId, keyPrefix) {
  return (tokens || []).map((token, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (token.type) {
      case 'text':
        return citationForId
          ? renderTextWithCitations(token.value, citationForId, key)
          : token.value;
      case 'break':
        return <br key={key} />;
      case 'strong':
        return <strong key={key}>{renderInlineTokens(token.children, citationForId, key)}</strong>;
      case 'emphasis':
        return <em key={key}>{renderInlineTokens(token.children, citationForId, key)}</em>;
      case 'code':
        return (
          <code key={key} className="md-code">
            {restoreCitationMarkers(token.value)}
          </code>
        );
      case 'file':
        return (
          <FileReference
            key={key}
            path={token.path}
            label={token.label ? restoreCitationMarkers(token.label) : undefined}
          />
        );
      case 'image':
        if (isSafeReaderAssetUrl(token.url)) {
          const alt = restoreCitationMarkers(token.alt || 'Figure du document');
          return (
            <figure key={key} className="md-doc-figure">
              <img src={token.url} alt={alt} loading="lazy" decoding="async" />
              {token.alt ? <figcaption>{alt}</figcaption> : null}
            </figure>
          );
        }
        return restoreCitationMarkers(`![${token.alt}](${token.url})`);
      case 'link':
        // The parser only emits safe URLs; re-checking here keeps the
        // renderer safe even if a token is constructed elsewhere.
        if (isSafeMarkdownUrl(token.url)) {
          return (
            <a
              key={key}
              className="md-link"
              href={token.url}
              target="_blank"
              rel="noreferrer noopener"
            >
              {restoreCitationMarkers(token.label)}
            </a>
          );
        }
        return restoreCitationMarkers(`[${token.label}](${token.url})`);
      default:
        return null;
    }
  });
}

function renderTextWithCitations(value, citationForId, keyPrefix) {
  return String(value || '')
    .split(/(\uE000S\d+\uE001)/)
    .map((part, index) => {
      const match = part.match(SENTINEL_MARKER);
      if (!match) return part;
      return citationForId(match[1], `${keyPrefix}-${index}`);
    });
}
