// Pure, dependency-free parser for a deliberately small Markdown subset.
//
// Supported blocks: ATX headings (# to ###), paragraphs, unordered and
// ordered lists, fenced code, blockquotes, and thematic breaks.
// Supported inline tokens: strong (**/__), emphasis (*/_), code spans,
// links, and hard line breaks. Nested emphasis inside strong (and the
// reverse) is handled for one level of type alternation; deeper or
// same-type nesting degrades gracefully instead of failing.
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

export function tokenizeInline(text) {
  return tokenizeInternal(String(text ?? ''), { allowStrong: true, allowEmphasis: true, depth: 0 });
}

function tokenizeInternal(text, { allowStrong, allowEmphasis, depth }) {
  const tokens = [];
  let buffer = '';
  let i = 0;

  const flush = () => {
    if (buffer) {
      tokens.push({ type: 'text', value: buffer });
      buffer = '';
    }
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
        buffer += '``';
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
      buffer += char;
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
      buffer += strongMarker;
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

    // Links: [label](url). Unsafe destinations stay as the literal source.
    if (char === '[') {
      const link = parseLinkAt(text, i);
      if (link) {
        if (link.label !== '' && isSafeMarkdownUrl(link.url)) {
          flush();
          tokens.push({ type: 'link', label: link.label, url: link.url });
        } else {
          buffer += text.slice(i, link.end);
        }
        i = link.end;
        continue;
      }
      buffer += char;
      i += 1;
      continue;
    }

    buffer += char;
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

    // Fenced code: content is literal, no inline parsing inside.
    if (matchFence(line)) {
      i += 1;
      const codeLines = [];
      while (i < lines.length && !matchFence(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // closing fence
      blocks.push({ type: 'code', text: codeLines.join('\n') });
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
      blocks.push({ type: 'blockquote', inline: tokenizeInline(quoteLines.join('\n').trim()) });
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
    while (i < lines.length && lines[i].trim() !== '' && !startsBlock(lines[i])) {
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
