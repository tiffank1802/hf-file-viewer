import { Fragment, useMemo } from 'react';
import CitationLink from '../components/CitationLink';
import { ArtifactRenderer, FileReference } from './artifacts';
import { isSafeMarkdownUrl, parseMarkdownBlocks } from './markdownParse';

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
  const blocks = useMemo(() => parseMarkdownBlocks(text || ''), [text]);
  return (
    <div className={className ? `md-body ${className}` : 'md-body'}>
      {renderBlocks(blocks, null, onToggleTask)}
    </div>
  );
}

export function AssistantMessageBody({ message, citations, onCitation, onToggleTask }) {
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
  // Memoized on the marked source: during streaming only the growing
  // message re-parses, sibling messages keep their cached blocks.
  const blocks = useMemo(() => parseMarkdownBlocks(markedText), [markedText]);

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
    return <span key={key} className="reader-unverified-citation">[citation non vérifiée]</span>;
  };

  return (
    <div className="md-body">
      {renderBlocks(blocks, citationForId, onToggleTask)}
      {citationList.length > 0 && (
        <div className="md-refs">
          {'Références : '}
          {citationList.map((citation, index) => (
            <Fragment key={citation.citationId}>
              <span className="md-ref-item">{referenceLabel(citation)}</span>
              {index < citationList.length - 1 ? ' · ' : ''}
            </Fragment>
          ))}
        </div>
      )}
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

// Symbolic reference only: "[S1] p. 12". The locator comes from the page,
// falling back to a short label/title. Citation text/quotes are never used.
function referenceLabel(citation) {
  const id = String(citation?.citationId || '');
  const locator = citationLocator(citation);
  return locator ? `[${id}] ${locator}` : `[${id}]`;
}

function citationLocator(citation) {
  const page = Number(citation?.page);
  if (Number.isFinite(page) && page > 0) return `p. ${page}`;
  return shortText(citation?.label) || shortText(citation?.title);
}

function shortText(value) {
  const raw = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!raw) return '';
  const chars = Array.from(raw);
  return chars.length <= 48 ? raw : `${chars.slice(0, 47).join('')}…`;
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
        return (
          <pre key={key} className="md-pre">
            <code className="md-code">{restoreCitationMarkers(block.text)}</code>
          </pre>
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
      case 'blockquote':
        return (
          <blockquote key={key}>
            {renderInlineTokens(block.inline, citationForId, key)}
          </blockquote>
        );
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
