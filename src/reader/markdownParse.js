// Pure, dependency-free parser for a deliberately small Markdown subset.
//
// Supported blocks: ATX headings (# to ###), paragraphs, unordered and
// ordered lists, fenced code, blockquotes, thematic breaks, and artifact
// fences (```chart / ```svg / ```html, see parseMarkdownBlocks).
// Supported inline tokens: strong (**/__), emphasis (*/_), code spans,
// links, hard line breaks, and file references ({type:'file'} from an
// explicit [[file:path]] marker, a bucket-file link destination, or a
// conservative bare-path match inside plain text). Nested emphasis inside
// strong (and the reverse) is handled for one level of type alternation;
// deeper or same-type nesting degrades gracefully instead of failing.
// Unclosed markers are kept as literal text. Citation markers such as
// [S1] are intentionally NOT parsed here; the renderer layer owns them.
//
// List item shape (v2): every item is an object
//   { task: null, inline: [...] }                    // ordinary item
//   { task: true, checked: boolean, inline: [...] }  // `- [ ] ` / `- [x] `
//                                                    // (`*` bullet likewise)
// `checked` is only present on task items. Ordered items are never tasks.

// Only http(s), mailto, and root-relative URLs may become links.
// Anything containing whitespace/control characters or a backslash, a
// protocol-relative URL, or any other scheme is unsafe. The raw value is
// checked as written (no trimming), so surrounding whitespace rejects it.
export function isSafeMarkdownUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return false;
  if (/[\s\\]/.test(url)) return false;
  for (const char of url) {
    const code = char.codePointAt(0);
    if (code < 0x20 || code === 0x7f) return false;
    // Private-use sentinel chars (citation swapping in the renderer) must
    // never end up percent-encoded inside a live href either.
    if (code >= 0xe000 && code <= 0xf8ff) return false;
  }
  if (url.startsWith('//')) return false;
  if (url.startsWith('/')) return true;
  const lower = url.toLowerCase();
  if (lower.startsWith('https://')) return url.length > 'https://'.length;
  if (lower.startsWith('http://')) return url.length > 'http://'.length;
  if (lower.startsWith('mailto:')) return url.length > 'mailto:'.length;
  return false;
}

// ---------------------------------------------------------------------------
// File references, chart specs, and SVG sanitizing (pure helpers shared by
// the tokenizer below and the artifacts renderer in artifacts.jsx).
// ---------------------------------------------------------------------------

const KNOWN_FILE_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx',
  'odt', 'ods', 'odp', 'csv', 'txt', 'md', 'html', 'htm',
  'epub', 'zip', 'png', 'jpg', 'jpeg', 'svg', 'json', 'tex', 'adoc',
]);

const MAX_FILE_PATH_RUNES = 1024;

function hasControlOrSentinel(value) {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code < 0x20 || code === 0x7f) return true;
    // Private-use sentinel chars (citation swapping in the renderer).
    if (code >= 0xe000 && code <= 0xf8ff) return true;
  }
  return false;
}

function hasDotDotSegment(path) {
  return path.split('/').some((segment) => segment === '..');
}

// Shared safety floor for every file path shape: non-empty, bounded,
// no backslash / control / sentinel characters, no `..` segment.
function isUsableFilePath(path) {
  return typeof path === 'string'
    && path !== ''
    && Array.from(path).length <= MAX_FILE_PATH_RUNES
    && !path.includes('\\')
    && !hasControlOrSentinel(path)
    && !hasDotDotSegment(path);
}

function hasKnownFileExtension(path) {
  const last = path.split('/').pop() || '';
  const dot = last.lastIndexOf('.');
  if (dot <= 0 || dot === last.length - 1) return false;
  return KNOWN_FILE_EXTENSIONS.has(last.slice(dot + 1).toLowerCase());
}

// Returns the bucket path for a link destination that targets a file in
// the bucket, or null when the destination is not such a target (the
// caller then falls back to the ordinary safe-link / literal handling).
function bucketFilePathFromUrl(url) {
  if (typeof url !== 'string' || url === '' || url.includes('\\') || hasControlOrSentinel(url)) {
    return null;
  }
  if (url.startsWith('/api/file?path=') || url.startsWith('/read?path=')) {
    try {
      const query = url.slice(url.indexOf('?') + 1).split('#', 1)[0];
      const path = new URLSearchParams(query).get('path');
      return path && isUsableFilePath(path) ? path : null;
    } catch {
      return null;
    }
  }
  // Relative bucket paths only: root-relative destinations stay ordinary
  // links, and any scheme (https:, mailto:, ...) stays out of this branch.
  if (url.startsWith('/') || url.includes('?') || url.includes('#')) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url)) return null;
  if (!isUsableFilePath(url) || !hasKnownFileExtension(url)) return null;
  return url;
}

function isValidBareFilePath(path) {
  if (!isUsableFilePath(path)) return false;
  const segments = path.split('/');
  if (segments.length < 2) return false;
  for (const segment of segments) {
    const runes = Array.from(segment).length;
    if (runes < 1 || runes > 120 || segment === '.' || segment === '..') return false;
  }
  const last = segments[segments.length - 1];
  return last.lastIndexOf('.') > 0;
}

function isBarePathBoundary(char) {
  return char !== undefined
    && (/\s/.test(char) || char === '(' || char === '[' || char === '«' || char === '"' || char === "'" || char === '’');
}

// Split a plain-text run into text/file tokens. A candidate must start at
// the run start or right after a boundary character (space, (, [, «, ",
// ') — or right after a single leading '/' that itself follows such a
// boundary (the slash is consumed, not part of the path). The boundary
// rule is what keeps bare URLs (https://host/dir/file.pdf) and the inside
// of longer words from being detected. Rejected candidates are skipped
// wholesale: every sub-path inside the same run inherits the same invalid
// context, so advancing to the candidate end is both safe and efficient.
function splitBareFilePaths(value) {
  if (!value) return [];
  if (!value.includes('/')) return [{ type: 'text', value }];
  const pattern = /(?:[\p{L}\p{N}_.\-~%+@]{1,120}\/)+[\p{L}\p{N}_.\-~%+@]{1,120}\.(?:pdf|docx|doc|pptx|ppt|xlsx|xls|odt|ods|odp|csv|txt|md|html|htm|epub|zip|png|jpe?g|svg|json|tex|adoc)(?![\p{L}\p{N}_])/giu;
  const tokens = [];
  let cursor = 0;
  let match;
  while ((match = pattern.exec(value)) !== null) {
    const path = match[0];
    const start = match.index;
    const end = start + path.length;
    let effectiveStart = start;
    let boundaryOk = false;
    if (start === 0) {
      boundaryOk = true;
    } else {
      const previous = value[start - 1];
      if (isBarePathBoundary(previous)) {
        boundaryOk = true;
      } else if (previous === '/') {
        if (start - 1 === 0 || isBarePathBoundary(value[start - 2])) {
          boundaryOk = true;
          effectiveStart = start - 1;
        }
      }
    }
    if (!boundaryOk || !isValidBareFilePath(path)) {
      pattern.lastIndex = end;
      continue;
    }
    if (effectiveStart > cursor) tokens.push({ type: 'text', value: value.slice(cursor, effectiveStart) });
    tokens.push({ type: 'file', path });
    cursor = end;
  }
  if (cursor < value.length) tokens.push({ type: 'text', value: value.slice(cursor) });
  return tokens.length > 0 ? tokens : [{ type: 'text', value }];
}

function parseFileMarkerAt(text, start) {
  if (text.slice(start, start + 7).toLowerCase() !== '[[file:') return null;
  const close = text.indexOf(']]', start + 7);
  if (close === -1) return null;
  const path = text.slice(start + 7, close).trim();
  return {
    path: path && isUsableFilePath(path) ? path : null,
    end: close + 2,
  };
}

const CHART_TYPES = new Set(['bar', 'line', 'pie']);

/**
 * Validate a chart artifact body (JSON text). Returns
 * { ok: true, spec: { type, data: [{label, value}] } } with the type
 * defaulted to 'bar', or { ok: false, error } when the JSON is invalid,
 * the shape is wrong, or a point is not {label: string, value: finite
 * number >= 0} within 1..12 points.
 */
export function parseChartSpec(code) {
  let parsed;
  try {
    parsed = JSON.parse(typeof code === 'string' ? code : JSON.stringify(code ?? null));
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid chart JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Chart spec must be an object' };
  }
  const typeValue = parsed.type ?? 'bar';
  if (typeof typeValue !== 'string') {
    return { ok: false, error: 'Chart type must be bar, line or pie' };
  }
  const type = typeValue.trim().toLowerCase();
  if (!CHART_TYPES.has(type)) {
    return { ok: false, error: 'Chart type must be bar, line or pie' };
  }
  if (!Array.isArray(parsed.data) || parsed.data.length < 1 || parsed.data.length > 12) {
    return { ok: false, error: 'Chart data must contain 1 to 12 points' };
  }
  const data = [];
  for (const point of parsed.data) {
    if (!point || typeof point !== 'object' || Array.isArray(point)
      || typeof point.label !== 'string'
      || typeof point.value !== 'number' || !Number.isFinite(point.value) || point.value < 0) {
      return { ok: false, error: 'Each chart point needs a string label and a finite non-negative value' };
    }
    data.push({ label: point.label, value: point.value });
  }
  return { ok: true, spec: { type, data } };
}

// SVG sanitizing allowlists. Tags are matched on the lowercased local
// name; attributes are matched on their exact (case-sensitive) name.
const SVG_ALLOWED_TAGS = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline',
  'polygon', 'text', 'tspan', 'title', 'desc', 'defs',
  'lineargradient', 'radialgradient', 'stop',
]);

const SVG_ALLOWED_ATTRIBUTES = new Set([
  'd', 'fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-opacity',
  'stroke-linecap', 'stroke-linejoin', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
  'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height', 'points', 'transform',
  'viewBox', 'opacity', 'font-size', 'font-family', 'text-anchor',
  'dominant-baseline', 'stop-color', 'stop-opacity', 'offset',
  'gradientUnits', 'id', 'href', 'xlink:href',
]);

function removeSvgAttribute(element, attribute) {
  if (attribute.namespaceURI && attribute.localName) {
    element.removeAttributeNS(attribute.namespaceURI, attribute.localName);
  } else {
    element.removeAttribute(attribute.name);
  }
}

function sanitizeSvgElement(element) {
  for (const attribute of Array.from(element.attributes || [])) {
    const name = attribute.name;
    const value = attribute.value ?? '';
    if (name.toLowerCase().startsWith('on')) {
      removeSvgAttribute(element, attribute);
      continue;
    }
    if (name === 'href' || name === 'xlink:href') {
      // Internal fragment references only (#grad, #shape, ...).
      if (!value.startsWith('#')) removeSvgAttribute(element, attribute);
      continue;
    }
    if (name === 'id') {
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(value)) removeSvgAttribute(element, attribute);
      continue;
    }
    if (!SVG_ALLOWED_ATTRIBUTES.has(name)) {
      removeSvgAttribute(element, attribute);
      continue;
    }
    // url(...) paints are only safe for internal references: url(#id).
    if (/url\(/i.test(value) && !/^url\(\s*['"]?#[A-Za-z0-9_-]+['"]?\s*\)$/i.test(value.trim())) {
      removeSvgAttribute(element, attribute);
    }
  }
  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === 1) {
      const tag = (child.localName || child.tagName || '').toLowerCase();
      if (!SVG_ALLOWED_TAGS.has(tag)) {
        // Disallowed element: drop it together with its whole subtree.
        child.remove();
      } else {
        sanitizeSvgElement(child);
      }
    } else if (child.nodeType !== 3) {
      // Comments, processing instructions, CDATA, ... are dropped;
      // plain text nodes (inside text/tspan/title/desc) are kept.
      child.remove();
    }
  }
}

/**
 * Sanitize an SVG document string against the tag/attribute allowlists
 * above. Fails closed: without DOMParser/XMLSerializer (e.g. Node), on
 * unparsable input, or when the root element is not <svg>, the result is
 * { ok: false } and callers render the original code as plain text.
 */
export function sanitizeSvgMarkup(code) {
  if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') {
    return { ok: false };
  }
  const source = String(code ?? '');
  if (!source.trim()) return { ok: false };
  try {
    const document = new DOMParser().parseFromString(source, 'image/svg+xml');
    const root = document.documentElement;
    if (!root || (root.localName || '').toLowerCase() !== 'svg') return { ok: false };
    if (document.getElementsByTagName('parsererror').length > 0) return { ok: false };
    sanitizeSvgElement(root);
    if (!root.getAttribute('xmlns')) {
      root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    }
    const svg = new XMLSerializer().serializeToString(root);
    return svg ? { ok: true, svg } : { ok: false };
  } catch {
    return { ok: false };
  }
}

export function tokenizeInline(text) {
  return tokenizeInternal(String(text ?? ''), { allowStrong: true, allowEmphasis: true, depth: 0 });
}

function tokenizeInternal(text, { allowStrong, allowEmphasis, depth }) {
  const tokens = [];
  // Plain text is buffered in segments: literal link/marker source is
  // kept out of bare-path detection (allowBare: false) while still
  // merging with neighbouring text into a single text token on flush.
  let bufferParts = [];
  let i = 0;

  const appendBuffer = (value, allowBare = true) => {
    if (!value) return;
    const last = bufferParts[bufferParts.length - 1];
    if (last && last.allowBare === allowBare) last.value += value;
    else bufferParts.push({ value, allowBare });
  };

  const flush = () => {
    if (bufferParts.length === 0) return;
    const flushed = [];
    const pushText = (value) => {
      if (!value) return;
      const last = flushed[flushed.length - 1];
      if (last?.type === 'text') last.value += value;
      else flushed.push({ type: 'text', value });
    };
    for (const part of bufferParts) {
      if (!part.allowBare) {
        pushText(part.value);
        continue;
      }
      for (const token of splitBareFilePaths(part.value)) {
        if (token.type === 'text') pushText(token.value);
        else flushed.push(token);
      }
    }
    tokens.push(...flushed);
    bufferParts = [];
  };

  while (i < text.length) {
    const char = text[i];

    // A single newline (LF, CRLF, or CR) is a break inside a paragraph;
    // blank lines are handled by the block parser.
    if (char === '\n' || char === '\r') {
      flush();
      tokens.push({ type: 'break' });
      i += char === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }

    // Inline code: `code` and ``code`` spans keep their content literal.
    // Bare paths are never detected inside them (they are not text tokens).
    if (char === '`') {
      if (text.startsWith('``', i)) {
        const end = text.indexOf('``', i + 2);
        const content = end === -1 ? '' : text.slice(i + 2, end);
        if (end !== -1 && content.trim() !== '') {
          flush();
          tokens.push({ type: 'code', value: stripCodeSpanPadding(content) });
          i = end + 2;
          continue;
        }
        appendBuffer('``');
        i += 2;
        continue;
      }
      const end = text.indexOf('`', i + 1);
      const content = end === -1 ? '' : text.slice(i + 1, end);
      if (end !== -1 && content.trim() !== '') {
        flush();
        tokens.push({ type: 'code', value: content });
        i = end + 1;
        continue;
      }
      appendBuffer(char);
      i += 1;
      continue;
    }

    // Strong emphasis (**bold** / __bold__), checked before emphasis.
    const strongMarker = allowStrong && depth < 32
      ? (text.startsWith('**', i) ? '**' : text.startsWith('__', i) ? '__' : null)
      : null;
    if (strongMarker) {
      const contentStart = i + 2;
      const end = text.indexOf(strongMarker, contentStart);
      const content = end === -1 ? '' : text.slice(contentStart, end);
      if (end !== -1 && content.trim() !== '') {
        flush();
        tokens.push({
          type: 'strong',
          // One level: nested emphasis/code/links are parsed, nested
          // strong markers inside are left literal.
          children: tokenizeInternal(content, { allowStrong: false, allowEmphasis, depth: depth + 1 }),
        });
        i = end + 2;
        continue;
      }
      appendBuffer(strongMarker);
      i += 2;
      continue;
    }

    // Emphasis (*italic* / _italic_).
    if (allowEmphasis && depth < 32 && (char === '*' || char === '_') && canOpenEmphasis(text, i, char)) {
      const end = findEmphasisClose(text, i + 1, char);
      const content = end === -1 ? '' : text.slice(i + 1, end);
      if (end !== -1 && content.trim() !== '') {
        flush();
        tokens.push({
          type: 'emphasis',
          children: tokenizeInternal(content, { allowStrong, allowEmphasis: false, depth: depth + 1 }),
        });
        i = end + 1;
        continue;
      }
    }

    // Inline document images ![alt](url): strict whitelist /api/reader/asset? only.
    if (char === '!' && text[i + 1] === '[') {
      const img = parseImageAt(text, i);
      if (img) {
        if (isSafeReaderAssetUrl(img.url)) {
          flush();
          tokens.push({ type: 'image', alt: img.alt, url: img.url });
        } else {
          appendBuffer(text.slice(i, img.end), false);
        }
        i = img.end;
        continue;
      }
    }

    // File markers [[file:path]] and links [label](url). A bucket-file
    // destination becomes a file token; any other safe destination stays
    // a link; unsafe destinations stay as the literal source (kept out
    // of bare-path detection so a path inside one is never re-detected).
    if (char === '[') {
      const fileMarker = parseFileMarkerAt(text, i);
      if (fileMarker) {
        if (fileMarker.path !== null) {
          flush();
          tokens.push({ type: 'file', path: fileMarker.path });
        } else {
          appendBuffer(text.slice(i, fileMarker.end), false);
        }
        i = fileMarker.end;
        continue;
      }
      const link = parseLinkAt(text, i);
      if (link) {
        if (link.label !== '') {
          const filePath = bucketFilePathFromUrl(link.url);
          if (filePath !== null) {
            flush();
            tokens.push({ type: 'file', path: filePath, label: link.label });
          } else if (isSafeMarkdownUrl(link.url)) {
            flush();
            tokens.push({ type: 'link', label: link.label, url: link.url });
          } else {
            appendBuffer(text.slice(i, link.end), false);
          }
        } else {
          appendBuffer(text.slice(i, link.end), false);
        }
        i = link.end;
        continue;
      }
      appendBuffer(char);
      i += 1;
      continue;
    }

    appendBuffer(char);
    i += 1;
  }

  flush();
  return tokens;
}

function stripCodeSpanPadding(content) {
  // CommonMark trims one leading/trailing space from `` code `` spans.
  return content.length > 1 && content.startsWith(' ') && content.endsWith(' ') && content.trim() !== ''
    ? content.slice(1, -1)
    : content;
}

function canOpenEmphasis(text, index, marker) {
  if (marker !== '_') return true;
  // Underscore emphasis must not trigger inside a word (snake_case).
  const previous = index === 0 ? '' : text[index - 1];
  return !/[A-Za-z0-9_]/.test(previous);
}

function findEmphasisClose(text, from, marker) {
  let index = text.indexOf(marker, from);
  while (index !== -1) {
    // Skip doubled markers (** / __): they belong to a strong span.
    const doubled = text[index + 1] === marker || text[index - 1] === marker;
    if (!doubled) {
      if (marker === '_') {
        const next = index + 1 >= text.length ? '' : text[index + 1];
        if (/[A-Za-z0-9_]/.test(next)) {
          index = text.indexOf(marker, index + 1);
          continue;
        }
      }
      return index;
    }
    index = text.indexOf(marker, index + 1);
  }
  return -1;
}

export function isSafeReaderAssetUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('/api/reader/asset?')) return false;
  if (hasControlOrSentinel(url)) return false;
  if (url.includes('..') || url.includes('\\')) return false;
  return true;
}

function parseImageAt(text, start) {
  if (text[start] !== '!' || text[start + 1] !== '[') return null;
  const altEnd = text.indexOf(']', start + 2);
  if (altEnd === -1 || text[altEnd + 1] !== '(') return null;
  const urlEnd = text.indexOf(')', altEnd + 2);
  if (urlEnd === -1) return null;
  return {
    alt: text.slice(start + 2, altEnd),
    url: text.slice(altEnd + 2, urlEnd).trim(),
    end: urlEnd + 1,
  };
}

function parseLinkAt(text, start) {
  const labelEnd = text.indexOf(']', start + 1);
  if (labelEnd === -1 || text[labelEnd + 1] !== '(') return null;
  const urlEnd = text.indexOf(')', labelEnd + 2);
  if (urlEnd === -1) return null;
  return {
    label: text.slice(start + 1, labelEnd),
    url: text.slice(labelEnd + 2, urlEnd),
    end: urlEnd + 1,
  };
}

function matchFence(line) {
  return /^\s*```/.test(line);
}

// Split a fence info string into its first word (lowercased) and the
// remaining title text, clipped to 80 runes. The first word decides
// whether the fence is an artifact (chart/svg/html) or plain code.
function parseFenceInfo(line) {
  const match = line.match(/^\s*```+\s*(.*?)\s*$/);
  if (!match) return { kind: '', title: '' };
  const info = match[1].trim();
  if (!info) return { kind: '', title: '' };
  const firstSpace = info.search(/\s/);
  const firstWord = firstSpace === -1 ? info : info.slice(0, firstSpace);
  const rest = firstSpace === -1 ? '' : info.slice(firstSpace + 1).trim();
  return {
    kind: firstWord.toLowerCase(),
    title: Array.from(rest).slice(0, 80).join(''),
  };
}

const ARTIFACT_FENCE_KINDS = new Set(['chart', 'svg', 'html', 'mermaid']);

const ALERT_MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:\n|$)/i;

function isTableSeparatorLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function splitTableRow(line) {
  let trimmed = String(line || '').trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

function startsTable(lines, index) {
  if (index + 1 >= lines.length) return false;
  if (!lines[index].includes('|')) return false;
  return isTableSeparatorLine(lines[index + 1]);
}

function matchHeading(line) {
  const match = line.match(/^\s{0,3}(#{1,3})(?!#)(?:\s+(.*?)\s*|\s*)$/);
  if (!match) return null;
  return { level: match[1].length, content: match[2] || '' };
}

function matchHr(line) {
  return /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line);
}

function matchBlockquote(line) {
  const match = line.match(/^\s{0,3}>\s?(.*)$/);
  return match ? match[1] : null;
}

function matchListItem(line) {
  const unordered = line.match(/^\s{0,3}([-+*])\s+(.*)$/);
  if (unordered) {
    const content = unordered[2];
    // Task items: only `-`/`*` bullets (`+` stays an ordinary item).
    if (unordered[1] === '-' || unordered[1] === '*') {
      const task = content.match(/^\[([ xX])\](?:\s+(.*)|\s*)$/);
      if (task) {
        return {
          ordered: false,
          content: task[2] || '',
          task: true,
          checked: task[1].toLowerCase() === 'x',
        };
      }
    }
    return { ordered: false, content, task: null };
  }
  const ordered = line.match(/^\s{0,3}\d{1,9}[.)]\s+(.*)$/);
  if (ordered) return { ordered: true, content: ordered[1], task: null };
  return null;
}

function startsBlock(line) {
  return matchFence(line) || matchHeading(line) || matchHr(line)
    || matchBlockquote(line) !== null || matchListItem(line) !== null;
}

export const MAX_MARKDOWN_CHARS = 64000;

/** Inline tokens -> plain text (graph labels carry the FULL text). */
function inlineToPlain(tokens) {
  if (!Array.isArray(tokens)) return '';
  let out = '';
  for (const token of tokens) {
    switch (token?.type) {
      case 'text':
      case 'code':
        out += token.value ?? '';
        break;
      case 'strong':
      case 'emphasis':
        out += inlineToPlain(token.children);
        break;
      case 'link':
        out += token.label ? `${token.label}` : (token.url ?? '');
        break;
      case 'file':
        out += token.label || token.path || '';
        break;
      case 'break':
        out += ' ';
        break;
      default:
        break;
    }
  }
  return out.trim();
}

/**
 * Sanitize a node label before embedding it in a Mermaid flowchart node.
 * Neutralizes quotes, brackets, braces, parens, angle brackets, pipes, and
 * newlines so untrusted markdown can never break or inject Mermaid syntax.
 */
export function sanitizeMermaidLabel(text, maxChars = 120) {
  const cleaned = String(text ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\\/g, ' ')
    .replace(/"/g, "'")
    .replace(/[`#]/g, '')
    .replace(/[[\]{}()<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '…';
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : cleaned;
}

/**
 * Convert a hierarchical answer tree (from buildAnswerGraph) into a valid
 * Mermaid flowchart definition with strict label sanitization and styling.
 */
export function answerGraphToMermaid(nodes, direction = 'TD') {
  const list = Array.isArray(nodes) ? nodes : [];
  if (!list.length) return '';
  const dir = direction === 'LR' ? 'LR' : 'TD';
  const lines = [
    `flowchart ${dir}`,
    '  classDef heading fill:#e8f1fb,stroke:#2563eb,stroke-width:1.5px,color:#0f172a,font-weight:bold',
    '  classDef item fill:#f8fafc,stroke:#94a3b8,stroke-width:1px,color:#0f172a',
    '  classDef paragraph fill:#f1f5f9,stroke:#cbd5e1,stroke-width:1px,color:#1e293b',
    '  classDef code fill:#ecfdf5,stroke:#059669,stroke-width:1px,color:#064e3b',
  ];
  const walk = (node, parentId) => {
    const id = String(node?.id || 'n').replace(/[^A-Za-z0-9_]/g, '_') || 'n';
    const label = sanitizeMermaidLabel(node?.text);
    const kind = ['heading', 'item', 'paragraph', 'code'].includes(node?.type) ? node.type : 'item';
    if (kind === 'heading') {
      lines.push(`  ${id}["${label}"]:::heading`);
    } else if (kind === 'code') {
      lines.push(`  ${id}["${label}"]:::code`);
    } else {
      lines.push(`  ${id}("${label}"):::${kind}`);
    }
    if (parentId) {
      lines.push(`  ${parentId} --> ${id}`);
    }
    for (const child of Array.isArray(node?.children) ? node.children : []) {
      walk(child, id);
    }
  };
  for (const root of list) {
    walk(root, null);
  }
  return lines.join('\n');
}

/**
 * Hierarchical structure of an answer for the graph view: headings become
 * branches (by level), list items / paragraphs / code become leaves under
 * the current heading. Labels keep the whole text (the view wraps and
 * zooms, it never clips). Artifacts and file groups are skipped.
 */
export function buildAnswerGraph(text) {
  const roots = [];
  const stack = [];
  let seq = 0;
  const push = (node) => {
    const entry = { ...node, id: `g${seq}`, children: [] };
    seq += 1;
    if (entry.type === 'heading') {
      while (stack.length && stack[stack.length - 1].level >= entry.level) stack.pop();
      const parent = stack[stack.length - 1] || null;
      if (parent) parent.node.children.push(entry);
      else roots.push(entry);
      stack.push({ level: entry.level, node: entry });
      return;
    }
    const parent = stack[stack.length - 1] || null;
    if (parent) parent.node.children.push(entry);
    else roots.push(entry);
  };
  for (const block of parseMarkdownBlocks(text || '')) {
    if (block.type === 'heading') {
      push({ type: 'heading', level: block.level, text: inlineToPlain(block.inline) });
    } else if (block.type === 'list') {
      for (const item of block.items) {
        push({ type: 'item', text: inlineToPlain(Array.isArray(item) ? item : item?.inline) });
      }
    } else if (block.type === 'paragraph' || block.type === 'blockquote') {
      const value = inlineToPlain(block.inline);
      if (value) push({ type: 'paragraph', text: value });
    } else if (block.type === 'code') {
      push({ type: 'code', text: String(block.text || '').slice(0, 2000) });
    }
  }
  return roots;
}

/**
 * Groups runs of consecutive paragraphs made only of file tokens into one
 * {type:'file-group', items:[{path,label}]} block, so a list of documents
 * renders as a compact list instead of one chip per isolated line.
 * A single file paragraph is left untouched.
 */
export function groupFileParagraphs(blocks) {
  const out = [];
  let runItems = [];
  let runParagraphs = 0;
  const flush = () => {
    if (runParagraphs >= 2) out.push({ type: 'file-group', items: runItems });
    else if (runParagraphs === 1) out.push(runItems[0].block);
    runItems = [];
    runParagraphs = 0;
  };
  for (const block of Array.isArray(blocks) ? blocks : []) {
    const inline = block?.type === 'paragraph' ? block.inline : null;
    const fileOnly = Array.isArray(inline) && inline.length > 0
      && inline.every((token) => token?.type === 'file');
    if (!fileOnly) {
      flush();
      out.push(block);
      continue;
    }
    runParagraphs += 1;
    for (const token of inline) runItems.push({ block, path: token.path, label: token.label });
  }
  flush();
  return out;
}

export function parseMarkdownBlocks(text) {
  // Hard input cap: assistant/annotation texts are far below this in
  // practice; the cap bounds worst-case parse time on hostile input.
  const lines = String(text ?? '').slice(0, MAX_MARKDOWN_CHARS).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // Fenced code: content is literal, no inline parsing inside. When
    // the info string's first word (lowercased) is chart/svg/html, the
    // fence becomes an artifact block instead; every other fence keeps
    // the plain code block shape.
    if (matchFence(line)) {
      const fenceInfo = parseFenceInfo(line);
      i += 1;
      const codeLines = [];
      while (i < lines.length && !matchFence(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // closing fence
      const code = codeLines.join('\n');
      if (ARTIFACT_FENCE_KINDS.has(fenceInfo.kind)) {
        blocks.push({ type: 'artifact', kind: fenceInfo.kind, title: fenceInfo.title, code });
      } else {
        blocks.push(fenceInfo.kind ? { type: 'code', lang: fenceInfo.kind, text: code } : { type: 'code', text: code });
      }
      continue;
    }

    if (startsTable(lines, i)) {
      const headers = splitTableRow(lines[i]).map((cell) => tokenizeInline(cell));
      i += 2; // header + separator
      const rows = [];
      while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|') && !startsBlock(lines[i])) {
        const rawCells = splitTableRow(lines[i]);
        const normalized = headers.map((_, colIdx) => tokenizeInline(rawCells[colIdx] ?? ''));
        rows.push(normalized);
        i += 1;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    const heading = matchHeading(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading.level, inline: tokenizeInline(heading.content) });
      i += 1;
      continue;
    }

    if (matchHr(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (matchBlockquote(line) !== null) {
      const quoteLines = [];
      while (i < lines.length) {
        const content = matchBlockquote(lines[i]);
        if (content === null) break;
        quoteLines.push(content);
        i += 1;
      }
      const joined = quoteLines.join('\n').trim();
      const alertMatch = joined.match(ALERT_MARKER_RE);
      if (alertMatch) {
        const alert = alertMatch[1].toLowerCase();
        const body = joined.slice(alertMatch[0].length).trim();
        blocks.push({ type: 'blockquote', alert, inline: tokenizeInline(body) });
      } else {
        blocks.push({ type: 'blockquote', inline: tokenizeInline(joined) });
      }
      continue;
    }

    const firstItem = matchListItem(line);
    if (firstItem) {
      const items = [];
      while (i < lines.length) {
        const item = matchListItem(lines[i]);
        if (!item || item.ordered !== firstItem.ordered) break;
        const inline = tokenizeInline(item.content.trim());
        items.push(item.task
          ? { task: true, checked: Boolean(item.checked), inline }
          : { task: null, inline });
        i += 1;
      }
      blocks.push({ type: 'list', ordered: firstItem.ordered, items });
      continue;
    }

    // Paragraph: consecutive lines that do not start another block.
    // A single newline becomes a break token; a blank line ends it.
    const paragraphLines = [];
    while (i < lines.length && lines[i].trim() !== '' && !startsBlock(lines[i]) && !startsTable(lines, i)) {
      paragraphLines.push(lines[i]);
      i += 1;
    }
    if (paragraphLines.length === 0) {
      // Defensive: startsBlock disagreed with the dispatch above.
      paragraphLines.push(line);
      i += 1;
    }
    blocks.push({ type: 'paragraph', inline: tokenizeInline(paragraphLines.join('\n').trim()) });
  }

  return blocks;
}

/**
 * Rewrite the marker of the nth task line (0-based) in `text`.
 * A task line matches /^\\s*[-*] \\[( |x|X)\\]/ per line; the bracket is
 * rewritten to [x] when `checked` is true, [ ] otherwise. Out-of-range
 * or invalid indexes return the text unchanged.
 */
export function toggleMarkdownTask(text, taskIndex, checked) {
  const source = String(text ?? '');
  if (!Number.isInteger(taskIndex) || taskIndex < 0) return source;
  const marker = checked ? 'x' : ' ';
  const lines = source.split('\n');
  let seen = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^(\s*[-*+] \[)([ xX])(\].*)$/);
    if (!match) continue;
    if (seen === taskIndex) {
      lines[index] = `${match[1]}${marker}${match[3]}`;
      return lines.join('\n');
    }
    seen += 1;
  }
  return source;
}

function clampTextIndex(value, length) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(length, Math.max(0, Math.trunc(number)));
}

/**
 * Wrap the selection [start, end) with `marker` on both sides. When the
 * content is already wrapped with that marker (markers just outside
 * the selection, or included in it), unwrap it instead. Indices are
 * clamped to the text; the returned selection covers the inner
 * content (without the markers).
 */
export function applyMarkdownWrap(text, start, end, marker) {
  const source = String(text ?? '');
  let selStart = clampTextIndex(start, source.length);
  let selEnd = clampTextIndex(end, source.length);
  if (selStart > selEnd) [selStart, selEnd] = [selEnd, selStart];
  const wrap = typeof marker === 'string' ? marker : String(marker ?? '');
  if (!wrap) return { text: source, selStart, selEnd };
  const selected = source.slice(selStart, selEnd);
  const before = selStart >= wrap.length ? source.slice(selStart - wrap.length, selStart) : '';
  const after = source.slice(selEnd, selEnd + wrap.length);
  if (before === wrap && after === wrap) {
    const unwrapped = `${source.slice(0, selStart - wrap.length)}${source.slice(selStart, selEnd)}${source.slice(selEnd + wrap.length)}`;
    return { text: unwrapped, selStart: selStart - wrap.length, selEnd: selEnd - wrap.length };
  }
  // Also unwrap when the selection itself includes the markers.
  if (selected.length >= wrap.length * 2 && selected.startsWith(wrap) && selected.endsWith(wrap)) {
    const innerStart = selStart + wrap.length;
    const innerEnd = selEnd - wrap.length;
    const unwrapped = `${source.slice(0, selStart)}${source.slice(innerStart, innerEnd)}${source.slice(selEnd)}`;
    // The inner content now starts where the selection started.
    return { text: unwrapped, selStart, selEnd: selStart + (innerEnd - innerStart) };
  }
  const wrapped = `${source.slice(0, selStart)}${wrap}${source.slice(selStart, selEnd)}${wrap}${source.slice(selEnd)}`;
  return { text: wrapped, selStart: selStart + wrap.length, selEnd: selEnd + wrap.length };
}

/**
 * Toggle a line prefix (default '- ') on every line touched by the
 * selection [start, end): lines already starting with the prefix lose
 * it, the others gain it. The returned selection is approximate — it is
 * remapped through the insertions/removals before it.
 */
export function toggleListPrefix(text, start, end, prefix = '- ') {
  const source = String(text ?? '');
  const actualPrefix = prefix == null ? '- ' : String(prefix);
  let selStart = clampTextIndex(start, source.length);
  let selEnd = clampTextIndex(end, source.length);
  if (selStart > selEnd) [selStart, selEnd] = [selEnd, selStart];
  if (!actualPrefix) return { text: source, selStart, selEnd };

  const lines = source.split('\n');
  const offsets = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  const deltas = lines.map((line, index) => {
    const lineStart = offsets[index];
    const lineEnd = lineStart + line.length;
    const touched = selStart === selEnd
      ? lineStart <= selStart && selStart <= lineEnd
      : (lineStart < selEnd && lineEnd > selStart) || (lineStart >= selStart && lineStart < selEnd);
    if (!touched) return 0;
    return line.startsWith(actualPrefix) ? -actualPrefix.length : actualPrefix.length;
  });
  const nextLines = lines.map((line, index) => {
    if (deltas[index] > 0) return `${actualPrefix}${line}`;
    if (deltas[index] < 0) return line.slice(actualPrefix.length);
    return line;
  });
  const nextText = nextLines.join('\n');

  const mapPosition = (position) => {
    let mapped = position;
    for (let index = 0; index < lines.length; index += 1) {
      const delta = deltas[index];
      if (!delta) continue;
      const lineStart = offsets[index];
      if (delta > 0) {
        if (lineStart <= position) mapped += delta;
      } else if (position >= lineStart - delta) {
        mapped += delta;
      } else if (position > lineStart) {
        mapped += lineStart - position;
      }
    }
    return Math.min(nextText.length, Math.max(0, mapped));
  };

  let nextStart = mapPosition(selStart);
  let nextEnd = mapPosition(selEnd);
  if (nextStart > nextEnd) [nextStart, nextEnd] = [nextEnd, nextStart];
  return { text: nextText, selStart: nextStart, selEnd: nextEnd };
}
