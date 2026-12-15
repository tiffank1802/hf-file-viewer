import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FiArrowRight,
  FiChevronDown,
  FiChevronUp,
  FiCheckSquare,
  FiCircle,
  FiClipboard,
  FiCopy,
  FiDownload,
  FiEdit3,
  FiExternalLink,
  FiGrid,
  FiImage,
  FiLink,
  FiList,
  FiMaximize,
  FiMousePointer,
  FiMove,
  FiPenTool,
  FiSearch,
  FiSquare,
  FiTag,
  FiTrash2,
  FiType,
  FiX,
  FiZoomIn,
  FiZoomOut,
} from 'react-icons/fi';
import { MarkdownText } from '../reader/markdownText.jsx';
import * as markdownParse from '../reader/markdownParse.js';
// Namespace import: the rich-interaction helpers (withTags, alignElements,
// duplicateElements, findInCanvas, table/link element types) land in
// canvasModel in parallel. Reading them through the namespace lets this
// file use them once present and fall back to the local adapters below
// until then, instead of failing the build on a missing named export.
import * as canvasModel from './canvasModel.js';
import {
  RIBBON_TABS,
  RIBBON_TAB_STORAGE_KEY,
  groupsForTab,
  isValidRibbonTabId,
  readRibbonCollapsed,
  ribbonGroupStateKey,
  toggleRibbonGroup,
} from './ribbonModel.js';

const {
  clampZoom,
  createElement,
  currentPageIndexAtCenter,
  nextZ,
  pageAtPoint,
  pageRelForPoint,
  pageRelRect,
  panToCenterElement,
  screenToCanvas,
  sortByZ,
  stripPdfPageImages,
} = canvasModel;

/**
 * Infinite-canvas workspace.
 *
 * Interaction model:
 * - World div is transformed with translate(pan) scale(zoom); the dot
 *   grid is a viewport background whose size/position derive from
 *   zoom/pan (no backdrop-filter on the world, study §3.2).
 * - Pan: hand tool, space held, or middle mouse button on the empty
 *   world. Plain wheel pans (scrolls through PDF pages); Ctrl/Cmd+wheel
 *   or pinch zooms to the cursor (non-passive listener).
 * - Pinch: a basic two-pointer gesture (distance ratio zooms around
 *   the start midpoint's canvas point; midpoint drift pans). It is
 *   intentionally minimal — no rotation anywhere in this MVP.
 * - Elements drag by their body, resize by the bottom-right handle
 *   (min 40), delete with Delete/Backspace or the eraser tool,
 *   double-click edits text/sticky.
 *
 * Props: canvas {id,title,documentPath,elements}, onChange(elements)
 * (parent applies state immediately and debounces persistence),
 * onNotice?(message), readOnly?, loadPdfPageImage?(pageIndex) ->
 * Promise<dataURL>. pdf-page elements merged into canvas.elements by
 * the parent render here as locked backdrops (pointer-events: none,
 * loaded lazily near the viewport); every onChange emission strips
 * their images via stripPdfPageImages so dataURLs are never persisted.
 * All rendering is plain React text — no innerHTML.
 */

const WORLD_SIZE = 8000;
const MAX_IMAGE_BYTES = 256 * 1024;
const COLOR_CHOICES = [
  ['#ffd60a', 'Jaune'],
  ['#34c759', 'Vert'],
  ['#0a84ff', 'Bleu'],
  ['#ff375f', 'Rose'],
  ['#bf5af2', 'Violet'],
  ['#8e8e93', 'Gris'],
];

// Ribbon item icons keyed by action id (ribbonModel). Actions without
// an entry render their label only (background choices, the bold
// glyph, and the colour palette, which renders the dots themselves).
const RIBBON_ACTION_ICONS = {
  select: FiMousePointer,
  hand: FiMove,
  eraser: FiTrash2,
  text: FiType,
  sticky: FiSquare,
  task: FiCheckSquare,
  insertTask: FiCheckSquare,
  copy: FiCopy,
  paste: FiClipboard,
  duplicate: FiCopy,
  delete: FiTrash2,
  find: FiSearch,
  formatBullet: FiList,
  formatBold: null,
  shapeRect: FiSquare,
  shapeEllipse: FiCircle,
  shapeArrow: FiArrowRight,
  table: FiGrid,
  link: FiLink,
  image: FiImage,
  inkPen: FiPenTool,
  inkHighlighter: FiEdit3,
  pageRailToggle: FiGrid,
  zoomReset: FiZoomIn,
  zoomOut: FiZoomOut,
  zoomIn: FiZoomIn,
  fitPage: FiMaximize,
  clearFind: FiX,
  exportJson: FiDownload,
  tagList: FiTag,
};

function ribbonStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    // Storage access can throw (blocked cookies, private mode); the
    // ribbon then simply does not persist its tab/group state.
    return null;
  }
}

function initialRibbonTabId() {
  try {
    const stored = ribbonStorage()?.getItem(RIBBON_TAB_STORAGE_KEY);
    return isValidRibbonTabId(stored) ? stored : 'home';
  } catch {
    return 'home';
  }
}

function withAlpha(hex, alpha) {
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex)) return hex;
  const value = Math.round(alpha * 255).toString(16).padStart(2, '0');
  return `${hex}${value}`;
}

function positiveMod(value, size) {
  return ((value % size) + size) % size;
}

// --- Rich-element helpers ---------------------------------------------------
// The canvas model (agent A) provides withTags/alignElements/
// distributeElements/duplicateElements/findInCanvas and the table/link
// element factories. Each adapter below prefers the model export when it
// exists and otherwise falls back to a small local implementation with the
// same contract, so the workspace works before and after that file lands.

const TABLE_MAX_ROWS = 20;
const TABLE_MAX_COLS = 10;

function finiteNumber(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function makeNewElementId() {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
    try {
      return cryptoObject.randomUUID();
    } catch {
      // Fall through to the timestamp/counter fallback below.
    }
  }
  makeNewElementId.counter = (makeNewElementId.counter || 0) + 1;
  return `el-${Date.now().toString(36)}-${makeNewElementId.counter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function cloneElementData(element) {
  try {
    return JSON.parse(JSON.stringify(element));
  } catch {
    return { ...element };
  }
}

function shiftedElementPosition(element, nextX, nextY) {
  const dx = nextX - finiteNumber(element?.x);
  const dy = nextY - finiteNumber(element?.y);
  const next = { ...element, x: nextX, y: nextY };
  if (element?.type === 'ink' && Array.isArray(element.points)) {
    next.points = element.points.map((point) => ({
      x: finiteNumber(point?.x) + dx,
      y: finiteNumber(point?.y) + dy,
    }));
  }
  return next;
}

function normalizeTableRows(rows) {
  const fallbackRow = () => Array.from({ length: 3 }, () => '');
  if (!Array.isArray(rows) || rows.length === 0) {
    return [fallbackRow(), fallbackRow(), fallbackRow()];
  }
  return rows.slice(0, TABLE_MAX_ROWS).map((row) => {
    if (Array.isArray(row)) {
      const cells = row.slice(0, TABLE_MAX_COLS).map((cell) => (
        typeof cell === 'string' ? cell : (cell == null ? '' : String(cell))
      ));
      return cells.length ? cells : [''];
    }
    return [typeof row === 'string' ? row : (row == null ? '' : String(row))];
  });
}

function localExtractTags(sourceText) {
  const text = String(sourceText ?? '');
  const tags = [];
  const seen = new Set();
  const pattern = /#([\p{L}\p{N}_][\p{L}\p{N}_-]*)/gu;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const tag = match[1].replace(/-+$/, '');
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tags.push(tag);
    }
  }
  return tags;
}

function dedupeTagList(tags) {
  const seen = new Set();
  const clean = [];
  for (const raw of tags) {
    const tag = String(raw ?? '').replace(/^#/, '').trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      clean.push(tag);
    }
  }
  return clean;
}

function extractTagsFromElement(element) {
  if (!element || typeof element !== 'object') return localExtractTags(element ?? '');
  const pieces = [
    typeof element.text === 'string' ? element.text : '',
    typeof element.title === 'string' ? element.title : '',
    typeof element.caption === 'string' ? element.caption : '',
  ];
  if (Array.isArray(element.rows)) {
    for (const row of normalizeTableRows(element.rows)) pieces.push(...row);
  }
  const joined = pieces.join('\n');
  if (typeof canvasModel.extractTags === 'function') {
    for (const candidate of [joined, element]) {
      try {
        const result = canvasModel.extractTags(candidate);
        if (Array.isArray(result) && result.length) {
          const tags = dedupeTagList(result);
          if (tags.length) return tags;
        }
      } catch {
        // Try the next calling form, then the local extractor.
      }
    }
  }
  return localExtractTags(joined);
}

function withTagsForElement(element) {
  if (!element || typeof element !== 'object') return element;
  try {
    const result = typeof canvasModel.withTags === 'function'
      ? canvasModel.withTags(element)
      : null;
    if (result && typeof result === 'object' && !Array.isArray(result)) return result;
  } catch {
    // Fall through to the local tag refresh below.
  }
  return { ...element, tags: extractTagsFromElement(element) };
}

function localAlignElements(elements, ids, mode) {
  const list = Array.isArray(elements) ? elements : [];
  const idSet = new Set(ids || []);
  const selected = list.filter((element) => idSet.has(element?.id));
  if (selected.length < 2) return [...list];
  const targetX = Math.min(...selected.map((element) => finiteNumber(element.x)));
  const targetY = Math.min(...selected.map((element) => finiteNumber(element.y)));
  return list.map((element) => {
    if (!idSet.has(element?.id)) return element;
    return mode === 'top'
      ? shiftedElementPosition(element, finiteNumber(element.x), targetY)
      : shiftedElementPosition(element, targetX, finiteNumber(element.y));
  });
}

// The model alignment/distribution helpers move an ink element's bbox
// (x/y) but not its absolute points, which are what actually paints.
// Rebuild targeted ink points from their source points + the applied
// delta so strokes follow their box; a no-op when already in sync.
function syncInkPoints(element, source) {
  if (
    element?.type !== 'ink' || source?.type !== 'ink'
    || !Array.isArray(source.points) || !source.points.length
  ) return element;
  const dx = finiteNumber(element.x) - finiteNumber(source.x);
  const dy = finiteNumber(element.y) - finiteNumber(source.y);
  const expected = source.points.map((point) => ({
    x: finiteNumber(point?.x) + dx,
    y: finiteNumber(point?.y) + dy,
  }));
  const current = Array.isArray(element.points) ? element.points : [];
  const alreadySynced = current.length === expected.length
    && current.every((point, index) => (
      finiteNumber(point?.x) === expected[index].x && finiteNumber(point?.y) === expected[index].y
    ));
  return alreadySynced ? element : { ...element, points: expected };
}

function syncTargetedInkPoints(resultElements, sourceElements, ids) {
  const sourceById = new Map(
    (Array.isArray(sourceElements) ? sourceElements : [])
      .filter((element) => element && typeof element === 'object')
      .map((element) => [element.id, element]),
  );
  const idSet = new Set(ids || []);
  return (resultElements || []).map((element) => (
    idSet.has(element?.id)
      ? syncInkPoints(element, sourceById.get(element.id))
      : element
  ));
}

function alignElementsAdapter(elements, ids, mode) {
  try {
    const result = typeof canvasModel.alignElements === 'function'
      ? canvasModel.alignElements(elements, ids, mode)
      : null;
    if (Array.isArray(result)) return syncTargetedInkPoints(result, elements, ids);
    if (Array.isArray(result?.elements)) {
      return syncTargetedInkPoints(result.elements, elements, ids);
    }
  } catch {
    // Fall through to the local alignment below.
  }
  return localAlignElements(elements, ids, mode);
}

function localDistributeElements(elements, ids, axis) {
  const list = Array.isArray(elements) ? elements : [];
  const idSet = new Set(ids || []);
  const vertical = axis === 'y' || axis === 'vertical';
  const selected = list
    .filter((element) => idSet.has(element?.id))
    .sort((a, b) => {
      const centerA = finiteNumber(a[vertical ? 'y' : 'x']) + finiteNumber(a[vertical ? 'h' : 'w']) / 2;
      const centerB = finiteNumber(b[vertical ? 'y' : 'x']) + finiteNumber(b[vertical ? 'h' : 'w']) / 2;
      return centerA - centerB;
    });
  if (selected.length < 3) return [...list];
  const centerOf = (element) => finiteNumber(element[vertical ? 'y' : 'x'])
    + finiteNumber(element[vertical ? 'h' : 'w']) / 2;
  const first = centerOf(selected[0]);
  const last = centerOf(selected[selected.length - 1]);
  const step = (last - first) / (selected.length - 1);
  const centerById = new Map(selected.map((element, index) => [element.id, first + step * index]));
  return list.map((element) => {
    if (!centerById.has(element?.id)) return element;
    const center = centerById.get(element.id);
    return vertical
      ? shiftedElementPosition(element, finiteNumber(element.x), center - finiteNumber(element.h) / 2)
      : shiftedElementPosition(element, center - finiteNumber(element.w) / 2, finiteNumber(element.y));
  });
}

function distributeElementsAdapter(elements, ids, axis) {
  try {
    const result = typeof canvasModel.distributeElements === 'function'
      ? canvasModel.distributeElements(elements, ids, axis)
      : null;
    if (Array.isArray(result)) return syncTargetedInkPoints(result, elements, ids);
    if (Array.isArray(result?.elements)) {
      return syncTargetedInkPoints(result.elements, elements, ids);
    }
  } catch {
    // Fall through to the local distribution below.
  }
  return localDistributeElements(elements, ids, axis);
}

function localDuplicateElements(sourceElements, ids, dx = 28, dy = 28) {
  const list = Array.isArray(sourceElements) ? sourceElements : [];
  const idSet = new Set(ids || []);
  const baseZ = list.reduce((max, element) => Math.max(max, finiteNumber(element?.z)), 0);
  const copies = list
    .filter((element) => idSet.has(element?.id))
    .map((element, index) => {
      const copy = cloneElementData(element);
      copy.id = makeNewElementId();
      copy.z = baseZ + 1 + index;
      return shiftedElementPosition(copy, finiteNumber(copy.x) + dx, finiteNumber(copy.y) + dy);
    });
  return { elements: [...list, ...copies], newIds: copies.map((copy) => copy.id), copies };
}

function duplicateElementsAdapter(sourceElements, ids, dx = 28, dy = 28) {
  const list = Array.isArray(sourceElements) ? sourceElements : [];
  let result = null;
  let newIds = null;
  try {
    const raw = typeof canvasModel.duplicateElements === 'function'
      ? canvasModel.duplicateElements(list, ids, () => makeNewElementId())
      : null;
    if (Array.isArray(raw)) {
      result = raw;
    } else if (raw && typeof raw === 'object') {
      if (Array.isArray(raw.elements)) result = raw.elements;
      else if (Array.isArray(raw.copies)) result = raw.copies;
      newIds = raw.newIds || raw.newIDs || raw.ids || null;
    }
  } catch {
    result = null;
  }
  if (!result) return localDuplicateElements(list, ids, dx, dy);

  const sourceIds = new Set(list.map((element) => element?.id));
  const resultIds = new Set(result.filter(Boolean).map((element) => element.id));
  if (!Array.isArray(newIds) || !newIds.length) {
    newIds = result.filter((element) => element && !sourceIds.has(element.id)).map((element) => element.id);
  } else {
    newIds = newIds.filter((id) => resultIds.has(id));
  }
  if (!newIds.length) return localDuplicateElements(list, ids, dx, dy);

  // The model helper already offsets its copies by (+30/+30); force the
  // requested (+dx/+dy) placement relative to each source instead, so the
  // duplicate button lands at +28 while paste lands at +30. Ink points are
  // then rebuilt from the source points (the helper moves only the bbox).
  let adjusted = result;
  const sourceByNewId = new Map();
  newIds.forEach((newId, index) => {
    const source = list.find((element) => element?.id === (ids || [])[index])
      ?? list.find((element) => element?.id === newId);
    if (!source) return;
    sourceByNewId.set(newId, source);
    const target = adjusted.find((element) => element?.id === newId);
    if (!target) return;
    const desiredX = finiteNumber(source.x) + dx;
    const desiredY = finiteNumber(source.y) + dy;
    if (target.x === desiredX && target.y === desiredY) return;
    adjusted = adjusted.map((element) => (
      element?.id === newId ? { ...element, x: desiredX, y: desiredY } : element
    ));
  });
  adjusted = adjusted.map((element) => (
    sourceByNewId.has(element?.id)
      ? syncInkPoints(element, sourceByNewId.get(element.id))
      : element
  ));
  return {
    elements: adjusted,
    newIds,
    copies: adjusted.filter((element) => newIds.includes(element?.id)),
  };
}

function findInCanvasAdapter(elements, query) {
  const list = Array.isArray(elements) ? elements : [];
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return [];
  try {
    const result = typeof canvasModel.findInCanvas === 'function'
      ? canvasModel.findInCanvas(list, query)
      : null;
    if (result != null) {
      const entries = result instanceof Set ? [...result] : (Array.isArray(result) ? result : null);
      if (entries) {
        const ids = entries
          .map((entry) => (typeof entry === 'string' ? entry : entry?.id))
          .filter((id) => typeof id === 'string' && list.some((element) => element?.id === id));
        return [...new Set(ids)];
      }
    }
  } catch {
    // Fall through to the local search below.
  }
  return list
    .filter((element) => {
      if (!element || typeof element !== 'object') return false;
      const pieces = [
        element.text,
        element.title,
        element.url,
        element.caption,
        ...(Array.isArray(element.tags) ? element.tags : []),
      ];
      if (Array.isArray(element.rows)) {
        for (const row of normalizeTableRows(element.rows)) pieces.push(...row);
      }
      return pieces.some((piece) => typeof piece === 'string' && piece.toLowerCase().includes(needle));
    })
    .map((element) => element.id);
}

function normalizeSpecialCreatedElement(created, type) {
  if (!created || typeof created !== 'object') return created;
  if (type === 'table') {
    const isTable = created.type === 'table';
    return {
      ...created,
      type: 'table',
      w: isTable && finiteNumber(created.w) > 0 ? created.w : 320,
      h: isTable && finiteNumber(created.h) > 0 ? created.h : 160,
      rows: Array.isArray(created.rows) && created.rows.length
        ? normalizeTableRows(created.rows)
        : normalizeTableRows(null),
    };
  }
  if (type === 'link') {
    const isLink = created.type === 'link';
    return {
      ...created,
      type: 'link',
      w: isLink && finiteNumber(created.w) > 0 ? created.w : 280,
      h: isLink && finiteNumber(created.h) > 0 ? created.h : 110,
      url: typeof created.url === 'string' && created.url ? created.url : 'https://',
      title: typeof created.title === 'string' ? created.title : '',
    };
  }
  return created;
}

function readLinkInfo(url) {
  const raw = typeof url === 'string' ? url : '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { valid: false, host: '' };
    }
    return { valid: true, host: parsed.host };
  } catch {
    return { valid: false, host: '' };
  }
}

// Markdown editing helpers: prefer markdownParse exports when present,
// otherwise use the small local implementations below (same contracts).

function normalizeFormatResult(result, originalText, start, end) {
  if (typeof result === 'string') {
    return result ? { text: result, selStart: start, selEnd: end } : null;
  }
  if (!result || typeof result !== 'object') return null;
  const text = result.text ?? result.value ?? result.newText;
  if (typeof text !== 'string') return null;
  return {
    text,
    selStart: finiteNumber(result.selStart ?? result.selectionStart ?? result.start, start),
    selEnd: finiteNumber(result.selEnd ?? result.selectionEnd ?? result.end, end),
  };
}

function callFormatHelper(helper, text, start, end, marker, validate) {
  if (typeof helper !== 'function') return null;
  try {
    const normalized = normalizeFormatResult(helper(text, start, end, marker), text, start, end);
    // Only accept a plausible edit: a helper called with the wrong shape
    // (or one that throws on this input) must never overwrite the text
    // with garbage — the local fallback below handles those cases.
    if (normalized && validate(normalized)) return normalized;
  } catch {
    // Fall through to the local fallback.
  }
  return null;
}

function selectionWithinText(result) {
  return Number.isFinite(result.selStart) && Number.isFinite(result.selEnd)
    && result.selStart >= 0 && result.selEnd >= result.selStart
    && result.selEnd <= result.text.length;
}

function localApplyMarkdownWrap(text, start, end, marker) {
  const value = String(text ?? '');
  const safeStart = Math.min(Math.max(0, start), value.length);
  const safeEnd = Math.min(Math.max(safeStart, end), value.length);
  const selected = value.slice(safeStart, safeEnd);
  const before = value.slice(0, safeStart);
  const after = value.slice(safeEnd);
  if (!selected) {
    return {
      text: `${before}${marker}${marker}${after}`,
      selStart: safeStart + marker.length,
      selEnd: safeStart + marker.length,
    };
  }
  return {
    text: `${before}${marker}${selected}${marker}${after}`,
    selStart: safeStart + marker.length,
    selEnd: safeEnd + marker.length,
  };
}

function applyMarkdownWrapAdapter(text, start, end, marker) {
  const value = String(text ?? '');
  return callFormatHelper(
    markdownParse.applyMarkdownWrap,
    value,
    start,
    end,
    marker,
    // A wrap adds the marker twice (or removes it twice when unwrapping).
    (result) => selectionWithinText(result)
      && Math.abs(result.text.length - value.length) === marker.length * 2,
  ) || localApplyMarkdownWrap(value, start, end, marker);
}

function lineIndexAtOffset(lines, offset) {
  let remaining = Math.max(0, offset);
  for (let index = 0; index < lines.length; index += 1) {
    if (remaining <= lines[index].length) return index;
    remaining -= lines[index].length + 1;
  }
  return lines.length - 1;
}

function localToggleListPrefix(text, start, end, prefix) {
  const value = String(text ?? '');
  const lines = value.split('\n');
  const firstLine = lineIndexAtOffset(lines, start);
  const lastLine = lineIndexAtOffset(lines, end > start ? end - 1 : end);
  let firstDelta = 0;
  let totalDelta = 0;
  const nextLines = lines.map((line, index) => {
    if (index < firstLine || index > lastLine) return line;
    const indent = (line.match(/^\s*/) || [''])[0];
    const content = line.slice(indent.length);
    let nextContent;
    if (prefix === '- [ ] ') {
      if (/^[-*+]\s+\[(?: |x|X)\]\s+/.test(content)) {
        nextContent = content.replace(/^([- *+]\s*)\[(?: |x|X)\]\s+/, '$1');
        if (!nextContent.startsWith('- ') && !nextContent.startsWith('* ') && !nextContent.startsWith('+ ')) {
          nextContent = `- ${nextContent}`;
        }
      } else if (/^[-*+]\s+/.test(content)) {
        nextContent = content.replace(/^([- *+]\s+)/, '$1[ ] ');
        nextContent = nextContent.replace(/^([- *+])([^-*+ ])/, '$1 $2');
        if (!/\[ \]/.test(nextContent)) nextContent = content.replace(/^([-*+]\s+)/, '$1[ ] ');
      } else {
        nextContent = `- [ ] ${content}`;
      }
    } else if (/^[-*+]\s+\[(?: |x|X)\]\s+/.test(content)) {
      nextContent = content.replace(/^[-*+]\s+\[(?: |x|X)\]\s+/, '');
    } else if (content.startsWith(prefix.trimEnd())) {
      nextContent = content.slice(prefix.trim().length + (content[prefix.trim().length] === ' ' ? 1 : 0));
      if (prefix.trim().length > 1) nextContent = content.slice(2);
    } else {
      nextContent = `${prefix}${content}`;
    }
    const nextLine = `${indent}${nextContent}`;
    const delta = nextLine.length - line.length;
    if (index === firstLine) firstDelta = delta;
    totalDelta += delta;
    return nextLine;
  });
  return {
    text: nextLines.join('\n'),
    selStart: Math.max(0, start + firstDelta),
    selEnd: Math.max(Math.max(0, start + firstDelta), end + totalDelta),
  };
}

// The model toggleListPrefix is a plain prepend/remove: turning a plain
// bullet (« - item ») into a task (« À cocher ») would yield the garbled
// « - [ ] - item », and removing the bullet from a task would leave a
// stray « [ ] … ». Clean those two shapes up; correct output is untouched.
function sanitizeListPrefixResult(result, prefix) {
  if (!result || typeof result.text !== 'string') return result;
  let lines = result.text.split('\n');
  if (prefix === '- [ ] ') {
    lines = lines.map((line) => line
      .replace(/^(\s*[-*+]\s+\[ \] )[-*+] \[(?: |x|X)\] /, '$1')
      .replace(/^(\s*[-*+]\s+\[ \] )[-*+] /, '$1'));
  } else if (prefix === '- ') {
    lines = lines.map((line) => line.replace(/^(\s*)\[(?: |x|X)\]\s+/, '$1'));
  } else {
    return result;
  }
  const text = lines.join('\n');
  if (text === result.text) return result;
  const selStart = Math.min(Math.max(0, result.selStart), text.length);
  const selEnd = Math.max(selStart, Math.min(Math.max(0, result.selEnd), text.length));
  return { ...result, text, selStart, selEnd };
}

function toggleListPrefixAdapter(text, start, end, prefix) {
  const value = String(text ?? '');
  const result = callFormatHelper(
    markdownParse.toggleListPrefix,
    value,
    start,
    end,
    prefix,
    (candidate) => selectionWithinText(candidate)
      && candidate.text.split('\n').length === value.split('\n').length
      && (candidate.text.length - value.length) % prefix.length === 0,
  ) || localToggleListPrefix(value, start, end, prefix);
  return sanitizeListPrefixResult(result, prefix);
}

function localToggleMarkdownTask(text, taskIndex, checked) {
  const lines = String(text ?? '').split('\n');
  let seen = 0;
  const nextLines = lines.map((line) => {
    const match = line.match(/^(\s*[-*+]\s+)\[([ xX])\](.*)$/);
    if (!match) return line;
    const currentIndex = seen;
    seen += 1;
    if (currentIndex !== taskIndex) return line;
    const nextChecked = checked === undefined ? match[2].toLowerCase() !== 'x' : Boolean(checked);
    return `${match[1]}[${nextChecked ? 'x' : ' '}]${match[3]}`;
  });
  return nextLines.join('\n');
}

function toggleMarkdownTaskAdapter(text, taskIndex, checked) {
  const value = String(text ?? '');
  const fallback = localToggleMarkdownTask(value, taskIndex, checked);
  if (typeof markdownParse.toggleMarkdownTask === 'function') {
    try {
      const result = markdownParse.toggleMarkdownTask(value, taskIndex, checked);
      // An unchanged result is only trustworthy when the task already
      // carried the requested state (the fallback agrees).
      if (typeof result === 'string' && (result !== value || fallback === value)) return result;
    } catch {
      // Fall through to the local fallback below.
    }
  }
  return fallback;
}

/**
 * Locked PDF page backdrop. The page image loads only when the page
 * nears the viewport (600px margin around the viewport element);
 * until then a white placeholder shows the French page label. The
 * whole backdrop ignores pointer events, so drawing/selecting works
 * straight over the page. Rendered before the ink layer in the world
 * so strokes paint above the paper.
 */
function PdfPageImage({ element, style, loadPdfPageImage, viewportRef }) {
  const hostRef = useRef(null);
  const loadedForRef = useRef(null);
  const pageIndex = Number.isInteger(element.pageIndex) && element.pageIndex >= 0
    ? element.pageIndex
    : 0;
  const [nearViewport, setNearViewport] = useState(false);
  const [src, setSrc] = useState(
    typeof element.src === 'string' && element.src ? element.src : null,
  );

  useEffect(() => {
    if (typeof element.src === 'string' && element.src) setSrc(element.src);
  }, [element.src]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof IntersectionObserver === 'undefined') {
      setNearViewport(true);
      return undefined;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setNearViewport(true);
        observer.disconnect();
      }
    }, { root: viewportRef?.current ?? null, rootMargin: '600px', threshold: 0 });
    observer.observe(host);
    return () => observer.disconnect();
  }, [pageIndex, viewportRef]);

  useEffect(() => {
    if (!nearViewport) return undefined;
    const loader = loadPdfPageImage;
    if (typeof loader !== 'function') return undefined;
    if (loadedForRef.current?.pageIndex === pageIndex && loadedForRef.current?.loader === loader) {
      return undefined;
    }
    loadedForRef.current = { pageIndex, loader };
    let active = true;
    Promise.resolve()
      .then(() => loader(pageIndex))
      .then((url) => {
        if (active && typeof url === 'string' && url) setSrc(url);
      })
      .catch(() => {
        // Keep the placeholder; clearing the marker allows a retry
        // the next time the loader identity or visibility changes.
        if (active) loadedForRef.current = null;
      });
    return () => {
      active = false;
    };
  }, [loadPdfPageImage, nearViewport, pageIndex]);

  return (
    <div
      ref={hostRef}
      className="pdf-page-element"
      style={{ ...style, pointerEvents: 'none' }}
      aria-label={`Page ${pageIndex + 1}`}
    >
      {src ? (
        <img src={src} alt="" draggable={false} />
      ) : (
        <div className="pdf-page-label">{`Page ${pageIndex + 1}`}</div>
      )}
    </div>
  );
}

export default function CanvasWorkspace({
  canvas,
  onChange,
  onNotice,
  readOnly = false,
  loadPdfPageImage,
  initialPdfPageIndex = 0,
  background,
  backgroundPattern,
  // Optional: when the parent owns background persistence (NotesApp
  // does), it passes this callback and the ribbon "Mise en page" tab
  // gains its Fond group. Without it the group stays hidden.
  onBackgroundChange,
}) {
  const viewportRef = useRef(null);
  const fileInputRef = useRef(null);
  const dragRef = useRef(null);
  const pointersRef = useRef(new Map());
  const pinchRef = useRef(null);
  const panRef = useRef({ x: 32, y: 32 });
  const zoomRef = useRef(1);
  const elementsRef = useRef(Array.isArray(canvas?.elements) ? canvas.elements : []);
  // Selection refs mirror state synchronously so window-level keyboard and
  // pointer handlers never act on a stale closure.
  const selectedIdRef = useRef(null);
  const selectedIdsRef = useRef(new Set());
  const clipboardRef = useRef([]);
  const editingTextareaRef = useRef(null);
  const findOpenRef = useRef(false);
  const ribbonTabRefs = useRef(new Map());

  const [tool, setTool] = useState('select');
  const [shapeKind, setShapeKind] = useState('rect');
  const [color, setColor] = useState(null);
  const [inkStyle, setInkStyle] = useState('pen');
  const [selectedId, setSelectedId] = useState(null);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [editingId, setEditingId] = useState(null);
  const [pan, setPan] = useState({ x: 32, y: 32 });
  const [zoom, setZoom] = useState(1);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [panning, setPanning] = useState(false);
  const [draftPoints, setDraftPoints] = useState(null);
  const [viewportSize, setViewportSize] = useState({ w: 0, h: 0 });
  const [findOpen, setFindOpenState] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findIndex, setFindIndex] = useState(0);
  const [activeRibbonTab, setActiveRibbonTab] = useState(initialRibbonTabId);
  const [ribbonCollapsed, setRibbonCollapsed] = useState(
    () => readRibbonCollapsed(ribbonStorage()),
  );
  const [showPageRail, setShowPageRail] = useState(true);
  const [hasClipboard, setHasClipboard] = useState(false);

  const resolvedBackground = ['blank', 'dots', 'grid', 'lines'].includes(backgroundPattern ?? background)
    ? (backgroundPattern ?? background)
    : 'dots';

  const applySelection = useCallback((ids, primaryId) => {
    const next = new Set(ids || []);
    const primary = primaryId != null && next.has(primaryId)
      ? primaryId
      : (next.size ? [...next].at(-1) : null);
    selectedIdsRef.current = next;
    selectedIdRef.current = primary;
    setSelectedIds(new Set(next));
    setSelectedId(primary);
  }, []);

  const selectSingle = useCallback((id) => {
    applySelection(id ? [id] : [], id ?? null);
  }, [applySelection]);

  const selectIds = useCallback((ids) => {
    const clean = [...new Set((ids || []).filter(Boolean))];
    applySelection(clean, clean.length ? clean[clean.length - 1] : null);
  }, [applySelection]);

  const toggleSelectionId = useCallback((id) => {
    const next = new Set(selectedIdsRef.current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    const primary = next.has(id)
      ? id
      : (selectedIdRef.current && next.has(selectedIdRef.current)
        ? selectedIdRef.current
        : ([...next].at(-1) ?? null));
    applySelection(next, primary);
  }, [applySelection]);

  const setFindOpen = useCallback((open) => {
    findOpenRef.current = Boolean(open);
    setFindOpenState(Boolean(open));
  }, []);

  const canvasId = canvas?.id ?? null;
  const elements = useMemo(
    () => (Array.isArray(canvas?.elements) ? canvas.elements : []),
    [canvas],
  );
  // Backdrop pages ride inside the merged elements array (the parent
  // owns the layout); creation handlers tag new elements with the
  // page they were created on.
  const pdfPages = useMemo(
    () => elements.filter((element) => element?.type === 'pdf-page'),
    [elements],
  );

  useEffect(() => {
    elementsRef.current = elements;
  }, [elements]);

  // Persist the active ribbon tab (validated against the tab ids).
  useEffect(() => {
    try {
      ribbonStorage()?.setItem(RIBBON_TAB_STORAGE_KEY, activeRibbonTab);
    } catch {
      // Best-effort: a blocked storage must not break the canvas.
    }
  }, [activeRibbonTab]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return undefined;
    const update = () => setViewportSize({ w: viewport.clientWidth, h: viewport.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  const currentPdfPageIndex = useMemo(
    () => currentPageIndexAtCenter(pdfPages, pan, zoom, viewportSize),
    [pdfPages, pan, zoom, viewportSize],
  );

  // Central emit point: every mutation funnels through here, so
  // pdf-page images are stripped before the parent can persist them.
  const updateElements = useCallback((next) => {
    const stripped = stripPdfPageImages(next);
    elementsRef.current = stripped;
    onChange?.(stripped);
  }, [onChange]);

  const updateElement = useCallback((id, patch) => {
    updateElements(elementsRef.current.map((item) => (
      item.id === id ? { ...item, ...patch } : item
    )));
  }, [updateElements]);

  const deleteElements = useCallback((ids) => {
    const idSet = new Set((ids || []).filter(Boolean));
    if (!idSet.size) return;
    // Backdrop pages are locked: they can never be deleted from here.
    const deletable = new Set(
      elementsRef.current
        .filter((item) => idSet.has(item?.id) && item.type !== 'pdf-page')
        .map((item) => item.id),
    );
    if (!deletable.size) return;
    updateElements(elementsRef.current.filter((item) => !deletable.has(item.id)));
    const remaining = [...selectedIdsRef.current].filter((id) => !deletable.has(id));
    applySelection(
      remaining,
      selectedIdRef.current && !deletable.has(selectedIdRef.current)
        ? selectedIdRef.current
        : (remaining.at(-1) ?? null),
    );
    setEditingId((current) => (current && deletable.has(current) ? null : current));
  }, [applySelection, updateElements]);

  const deleteElement = useCallback((id) => {
    deleteElements([id]);
  }, [deleteElements]);

  /**
   * Tag a freshly created element with its containing PDF page:
   * {pdfPageIndex, rel} where rel is the normalized point, or the
   * normalized rect when a final bbox (shape/ink) is supplied.
   * Elements created off-page keep no page metadata.
   */
  function withCreationPageMeta(element, rectCanvas = null) {
    const anchorPoint = rectCanvas
      ? { x: rectCanvas.x, y: rectCanvas.y }
      : { x: element.x, y: element.y };
    const page = pageAtPoint(pdfPages, anchorPoint);
    if (!page || !Number.isInteger(page.pageIndex) || page.pageIndex < 0) return element;
    return {
      ...element,
      pdfPageIndex: page.pageIndex,
      rel: rectCanvas ? pageRelRect(page, rectCanvas) : pageRelForPoint(page, anchorPoint),
    };
  }

  // A new canvas starts from a fresh view with nothing selected.
  useEffect(() => {
    panRef.current = { x: 32, y: 32 };
    zoomRef.current = 1;
    dragRef.current = null;
    pinchRef.current = null;
    pointersRef.current.clear();
    setPan({ x: 32, y: 32 });
    setZoom(1);
    selectSingle(null);
    setEditingId(null);
    setDraftPoints(null);
    setPanning(false);
    setFindOpen(false);
    setFindQuery('');
    setFindIndex(0);
    clipboardRef.current = [];
    setHasClipboard(false);
  }, [canvasId, selectSingle, setFindOpen]);

  const applyView = useCallback((nextPan, nextZoom) => {
    panRef.current = nextPan;
    zoomRef.current = nextZoom;
    setPan(nextPan);
    setZoom(nextZoom);
  }, []);

  /** Zoom keeping the canvas point under `screenPoint` fixed on screen. */
  const zoomAtPoint = useCallback((screenPoint, nextZoom, basePan, baseZoom) => {
    const fromPan = basePan ?? panRef.current;
    const fromZoom = baseZoom ?? zoomRef.current;
    const clamped = clampZoom(nextZoom);
    const canvasPoint = screenToCanvas(screenPoint, { pan: fromPan, zoom: fromZoom });
    applyView({
      x: screenPoint.x - canvasPoint.x * clamped,
      y: screenPoint.y - canvasPoint.y * clamped,
    }, clamped);
  }, [applyView]);

  const goToPdfPage = useCallback((index) => {
    if (!pdfPages.length) return;
    const clamped = Math.min(pdfPages.length - 1, Math.max(0, Math.round(index)));
    const page = pdfPages.find((el) => el.pageIndex === clamped) || pdfPages[clamped];
    const viewport = viewportRef.current;
    if (!page || !viewport) return;
    const nextPan = panToCenterElement({
      viewport: { w: viewport.clientWidth, h: viewport.clientHeight },
      zoom: zoomRef.current,
      element: page,
    });
    if (nextPan) applyView(nextPan, zoomRef.current);
  }, [applyView, pdfPages]);

  // Deep-link ?page=N: center that page once the layout exists (once per
  // canvas+page target; later pan/zoom stays user-controlled).
  const initialPageAppliedRef = useRef(null);
  useEffect(() => {
    const target = Math.round(initialPdfPageIndex) - 1;
    if (!(target > 0) || !pdfPages.length) return;
    const key = `${canvasId}:${target}`;
    if (initialPageAppliedRef.current === key) return;
    initialPageAppliedRef.current = key;
    goToPdfPage(target);
  }, [canvasId, goToPdfPage, initialPdfPageIndex, pdfPages.length]);

  // Plain wheel pans the world (this is how PDF pages scroll by);
  // Ctrl/Cmd+wheel (incl. trackpad pinch) zooms to the cursor.
  // Non-passive so the page itself never scrolls instead.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return undefined;
    const onWheel = (event) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) {
        const screenPoint = { x: event.clientX - rect.left, y: event.clientY - rect.top };
        const factor = Math.exp(-event.deltaY * 0.0015);
        zoomAtPoint(screenPoint, zoomRef.current * factor);
        return;
      }
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      applyView({
        x: panRef.current.x - event.deltaX * unit,
        y: panRef.current.y - event.deltaY * unit,
      }, zoomRef.current);
    };
    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onWheel);
  }, [applyView, zoomAtPoint]);

  useEffect(() => {
    const isTypingTarget = (target) => target instanceof HTMLElement && (
      target.matches('input, textarea, select') || target.isContentEditable
    );
    const onKeyDown = (event) => {
      if (event.code === 'Space' && !isTypingTarget(event.target)) {
        event.preventDefault();
        setSpaceHeld(true);
        return;
      }
      const typing = isTypingTarget(event.target) || Boolean(editingId);
      const comboKey = (event.metaKey || event.ctrlKey) && !event.altKey
        ? event.key.toLowerCase()
        : null;
      if (comboKey === 'f') {
        // Find in canvas: never hijack the browser find bar while typing.
        if (typing) return;
        event.preventDefault();
        setFindOpen(true);
        return;
      }
      if (comboKey === 'c') {
        if (typing) return;
        const copied = elementsRef.current
          .filter((item) => item && selectedIdsRef.current.has(item.id) && item.type !== 'pdf-page')
          .map(cloneElementData);
        if (copied.length) {
          event.preventDefault();
          clipboardRef.current = copied;
          setHasClipboard(true);
        }
        return;
      }
      if (comboKey === 'v') {
        if (typing || readOnly || !clipboardRef.current.length) return;
        event.preventDefault();
        const snapshot = clipboardRef.current.map(cloneElementData);
        const duplicated = duplicateElementsAdapter(
          snapshot,
          snapshot.map((item) => item.id),
          30,
          30,
        );
        const copies = (duplicated.copies || [])
          .filter((item) => item && typeof item === 'object');
        if (copies.length) {
          const baseZ = nextZ(elementsRef.current);
          updateElements([
            ...elementsRef.current,
            ...copies.map((item, index) => ({ ...item, z: baseZ + index })),
          ]);
          selectIds(duplicated.newIds);
        }
        return;
      }
      if (typing) return;
      if ((event.key === 'Delete' || event.key === 'Backspace') && !readOnly && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const ids = [...selectedIdsRef.current];
        if (ids.length) {
          event.preventDefault();
          deleteElements(ids);
          return;
        }
      }
      if (event.key === 'PageDown' || event.key === 'PageUp') {
        const pages = elementsRef.current.filter((el) => el?.type === 'pdf-page');
        if (pages.length) {
          event.preventDefault();
          const vp = viewportRef.current;
          const current = vp
            ? currentPageIndexAtCenter(pages, panRef.current, zoomRef.current, { w: vp.clientWidth, h: vp.clientHeight })
            : null;
          goToPdfPage((current ?? -1) + (event.key === 'PageDown' ? 1 : -1));
        }
        return;
      }
      if (event.key === 'Escape') {
        if (findOpenRef.current) setFindOpen(false);
        else selectSingle(null);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'v') setTool('select');
      else if (key === 'h') setTool('hand');
      else if (key === 't' && !readOnly) setTool('text');
      else if (key === 'd' && !readOnly) setTool('ink');
    };
    const onKeyUp = (event) => {
      if (event.code === 'Space') setSpaceHeld(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [deleteElements, editingId, goToPdfPage, readOnly, selectIds, selectSingle, setFindOpen, updateElements]);

  function viewportPoint(event) {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function canvasCenterPoint() {
    const rect = viewportRef.current?.getBoundingClientRect();
    const screenPoint = rect
      ? { x: rect.width / 2, y: rect.height / 2 }
      : { x: 0, y: 0 };
    return screenToCanvas(screenPoint, { pan: panRef.current, zoom: zoomRef.current });
  }

  function capturePointer(event, target = event.currentTarget) {
    try {
      target?.setPointerCapture?.(event.pointerId);
    } catch {
      // Pointer already released; drag tracking simply ends sooner.
    }
  }

  function beginPinch() {
    const points = [...pointersRef.current.values()];
    const center = {
      x: (points[0].x + points[1].x) / 2,
      y: (points[0].y + points[1].y) / 2,
    };
    pinchRef.current = {
      startDistance: Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y) || 1,
      startZoom: zoomRef.current,
      startPan: { ...panRef.current },
      centerCanvas: screenToCanvas(center, { pan: panRef.current, zoom: zoomRef.current }),
    };
    dragRef.current = null;
    setDraftPoints(null);
    setPanning(false);
  }

  function updatePinch() {
    const pinch = pinchRef.current;
    const points = [...pointersRef.current.values()];
    if (!pinch || points.length < 2) return;
    const center = {
      x: (points[0].x + points[1].x) / 2,
      y: (points[0].y + points[1].y) / 2,
    };
    const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y) || 1;
    const nextZoom = clampZoom(pinch.startZoom * (distance / pinch.startDistance));
    applyView({
      x: center.x - pinch.centerCanvas.x * nextZoom,
      y: center.y - pinch.centerCanvas.y * nextZoom,
    }, nextZoom);
  }

  function onViewportPointerDown(event) {
    const screenPoint = viewportPoint(event);
    pointersRef.current.set(event.pointerId, screenPoint);
    if (pointersRef.current.size >= 2) {
      event.preventDefault();
      capturePointer(event);
      beginPinch();
      return;
    }

    const wantsPan = event.button === 1 || tool === 'hand' || spaceHeld;
    if (wantsPan) {
      dragRef.current = {
        kind: 'pan',
        pointerId: event.pointerId,
        startScreen: screenPoint,
        startPan: { ...panRef.current },
      };
      setPanning(true);
      capturePointer(event);
      return;
    }
    if (readOnly) return;

    const canvasPoint = screenToCanvas(screenPoint, { pan: panRef.current, zoom: zoomRef.current });

    if (tool === 'ink') {
      const points = [{ x: canvasPoint.x, y: canvasPoint.y }];
      dragRef.current = { kind: 'ink', pointerId: event.pointerId, points };
      setDraftPoints(points);
      capturePointer(event);
      return;
    }

    if (
      tool === 'text' || tool === 'sticky' || tool === 'shape'
      || tool === 'table' || tool === 'link'
    ) {
      const created = createElement(tool, canvasPoint, {
        z: nextZ(elementsRef.current),
        ...(color ? { color } : {}),
        ...(tool === 'shape' ? { shapeKind } : {}),
        ...(tool === 'link' ? { url: 'https://', title: '' } : {}),
      });
      // Until the model factory knows table/link, createElement falls back
      // to a text element; normalizeSpecialCreatedElement fixes the type
      // and defaults either way without overwriting a proper factory row.
      const normalized = (tool === 'table' || tool === 'link')
        ? normalizeSpecialCreatedElement(created, tool)
        : created;
      const element = tool === 'shape'
        ? withCreationPageMeta(normalized, { x: normalized.x, y: normalized.y, w: normalized.w, h: normalized.h })
        : withCreationPageMeta(normalized);
      updateElements([...elementsRef.current, element]);
      selectSingle(element.id);
      setTool('select');
      if (tool === 'text' || tool === 'sticky' || tool === 'table' || tool === 'link') {
        setEditingId(element.id);
      }
      return;
    }

    // Select tool on empty world: plain click deselects.
    selectSingle(null);
    setEditingId(null);
  }

  function onElementPointerDown(event, element) {
    if (readOnly) return;
    // A task checkbox inside Markdown text must receive the click: never
    // start a drag (nor capture the pointer to this element, which would
    // retarget the click away from the checkbox).
    if (event.target instanceof HTMLInputElement && event.target.type === 'checkbox') {
      event.stopPropagation();
      if (event.shiftKey) toggleSelectionId(element.id);
      else selectSingle(element.id);
      return;
    }
    // Hand tool / space pan even when the gesture starts on an element:
    // let the viewport handler own it (it also registers the pointer
    // for pinch tracking).
    if (tool === 'hand' || spaceHeld) return;
    pointersRef.current.set(event.pointerId, viewportPoint(event));
    event.stopPropagation();
    if (pointersRef.current.size >= 2) {
      event.preventDefault();
      capturePointer(event);
      beginPinch();
      return;
    }
    if (tool === 'eraser' && !event.shiftKey) {
      selectSingle(element.id);
      deleteElement(element.id);
      return;
    }
    if (event.shiftKey) {
      // Shift+click only toggles membership; it never starts a drag, so a
      // selection can be built (or trimmed) without moving anything.
      toggleSelectionId(element.id);
      return;
    }
    if (selectedIdsRef.current.has(element.id) && selectedIdsRef.current.size > 1) {
      // Pointer down on a member of a multi-selection keeps the group so
      // the drag below moves every member; a plain click elsewhere (or
      // on an unselected element) collapses back to a single selection.
      applySelection(selectedIdsRef.current, element.id);
    } else {
      selectSingle(element.id);
    }
    if (tool === 'eraser') {
      deleteElement(element.id);
      return;
    }
    // Creation/drawing tools only place new content on the empty world.
    if (tool !== 'select') return;
    if (editingId === element.id) return;
    const movingIds = (selectedIdsRef.current.has(element.id) && selectedIdsRef.current.size > 1)
      ? [...selectedIdsRef.current]
      : [element.id];
    const origins = {};
    for (const item of elementsRef.current) {
      if (movingIds.includes(item?.id) && item.type !== 'pdf-page') {
        origins[item.id] = {
          x: finiteNumber(item.x),
          y: finiteNumber(item.y),
          type: item.type,
          points: item.type === 'ink' && Array.isArray(item.points)
            ? item.points.map((point) => ({ x: finiteNumber(point?.x), y: finiteNumber(point?.y) }))
            : null,
        };
      }
    }
    if (!origins[element.id]) {
      origins[element.id] = { x: finiteNumber(element.x), y: finiteNumber(element.y), type: element.type, points: null };
    }
    dragRef.current = {
      kind: 'move',
      pointerId: event.pointerId,
      id: element.id,
      startScreen: viewportPoint(event),
      origX: element.x,
      origY: element.y,
      origins,
    };
    capturePointer(event);
  }

  function onResizePointerDown(event, element) {
    if (readOnly) return;
    pointersRef.current.set(event.pointerId, viewportPoint(event));
    event.stopPropagation();
    event.preventDefault();
    if (pointersRef.current.size >= 2) {
      capturePointer(event);
      beginPinch();
      return;
    }
    // Resize only ever applies to the primary selection.
    selectSingle(element.id);
    dragRef.current = {
      kind: 'resize',
      pointerId: event.pointerId,
      id: element.id,
      startScreen: viewportPoint(event),
      origW: element.w,
      origH: element.h,
    };
    capturePointer(event);
  }

  function onViewportPointerMove(event) {
    const screenPoint = viewportPoint(event);
    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, screenPoint);
    }
    if (pinchRef.current && pointersRef.current.size >= 2) {
      updatePinch();
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    if (drag.kind === 'pan') {
      applyView({
        x: drag.startPan.x + (screenPoint.x - drag.startScreen.x),
        y: drag.startPan.y + (screenPoint.y - drag.startScreen.y),
      }, zoomRef.current);
      return;
    }
    if (drag.kind === 'move') {
      const zoomNow = zoomRef.current;
      const dx = (screenPoint.x - drag.startScreen.x) / zoomNow;
      const dy = (screenPoint.y - drag.startScreen.y) / zoomNow;
      if (drag.origins && Object.keys(drag.origins).length) {
        // Every origin was captured at dragstart, so a multi-selection
        // moves rigidly by the same delta (ink points included: their
        // coordinates are absolute, unlike the element bbox).
        updateElements(elementsRef.current.map((item) => {
          const origin = drag.origins[item?.id];
          if (!origin) return item;
          const next = { ...item, x: origin.x + dx, y: origin.y + dy };
          if (origin.type === 'ink' && Array.isArray(origin.points)) {
            next.points = origin.points.map((point) => ({ x: point.x + dx, y: point.y + dy }));
          }
          return next;
        }));
      } else {
        updateElement(drag.id, {
          x: drag.origX + dx,
          y: drag.origY + dy,
        });
      }
      return;
    }
    if (drag.kind === 'resize') {
      const zoomNow = zoomRef.current;
      updateElement(drag.id, {
        w: Math.max(40, drag.origW + (screenPoint.x - drag.startScreen.x) / zoomNow),
        h: Math.max(40, drag.origH + (screenPoint.y - drag.startScreen.y) / zoomNow),
      });
      return;
    }
    if (drag.kind === 'ink') {
      const point = screenToCanvas(screenPoint, { pan: panRef.current, zoom: zoomRef.current });
      const last = drag.points.at(-1);
      if (!last || Math.hypot(point.x - last.x, point.y - last.y) > 2) {
        drag.points = [...drag.points, { x: point.x, y: point.y }];
        setDraftPoints(drag.points);
      }
    }
  }

  function endPointer(event) {
    pointersRef.current.delete(event.pointerId);
    if (pinchRef.current) {
      if (pointersRef.current.size < 2) pinchRef.current = null;
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (drag.kind === 'pan') setPanning(false);
    if (drag.kind === 'ink') {
      setDraftPoints(null);
      if (drag.points.length >= 2 && !readOnly) {
        const created = createElement('ink', drag.points[0], {
          points: drag.points,
          z: nextZ(elementsRef.current),
          ...(color ? { color } : {}),
          inkStyle,
        });
        const inked = created && typeof created === 'object'
          ? { ...created, inkStyle: typeof created.inkStyle === 'string' ? created.inkStyle : inkStyle }
          : created;
        const element = withCreationPageMeta(inked, {
          x: inked.x, y: inked.y, w: inked.w, h: inked.h,
        });
        updateElements([...elementsRef.current, element]);
        selectSingle(element.id);
      }
    }
  }

  function onElementDoubleClick(event, element) {
    if (readOnly) return;
    if (
      element.type !== 'text' && element.type !== 'sticky'
      && element.type !== 'link' && element.type !== 'table'
    ) return;
    event.stopPropagation();
    selectSingle(element.id);
    setTool('select');
    setEditingId(element.id);
  }

  function onTextChange(element, text) {
    updateElement(element.id, { text });
  }

  /** Recompute stored tags for one element and emit through the central path. */
  function refreshElementTags(elementId) {
    const current = elementsRef.current.find((item) => item?.id === elementId);
    if (!current || current.type === 'pdf-page') return;
    const tagged = withTagsForElement(current);
    if (!tagged || tagged === current) return;
    updateElements(elementsRef.current.map((item) => (item.id === elementId ? tagged : item)));
  }

  /** Leaving edit mode is the commit point: stored tags refresh here. */
  function commitEditing(elementId) {
    if (!readOnly) refreshElementTags(elementId);
    setEditingId(null);
  }

  function toggleTaskInElement(element, taskIndex, checked) {
    if (readOnly || !element) return;
    const current = elementsRef.current.find((item) => item?.id === element.id) || element;
    const nextText = toggleMarkdownTaskAdapter(
      typeof current.text === 'string' ? current.text : '',
      taskIndex,
      checked,
    );
    if (typeof nextText !== 'string') return;
    updateElements(elementsRef.current.map((item) => (
      item.id === element.id ? withTagsForElement({ ...item, text: nextText }) : item
    )));
  }

  function getSelectedElementIds() {
    return elementsRef.current
      .filter((item) => item && selectedIdsRef.current.has(item.id) && item.type !== 'pdf-page')
      .map((item) => item.id);
  }

  function handleDuplicateSelection() {
    if (readOnly) return;
    const ids = getSelectedElementIds();
    if (!ids.length) return;
    const duplicated = duplicateElementsAdapter(elementsRef.current, ids, 28, 28);
    if (!duplicated?.elements?.length || !duplicated?.newIds?.length) return;
    updateElements(duplicated.elements);
    selectIds(duplicated.newIds);
  }

  function handleAlignSelection(mode) {
    if (readOnly) return;
    const ids = getSelectedElementIds();
    if (ids.length < 2) return;
    const next = alignElementsAdapter(elementsRef.current, ids, mode);
    if (Array.isArray(next)) updateElements(next);
  }

  function handleDistributeSelection() {
    if (readOnly) return;
    const ids = getSelectedElementIds();
    if (ids.length < 3) return;
    const next = distributeElementsAdapter(elementsRef.current, ids, 'x');
    if (Array.isArray(next)) updateElements(next);
  }

  function handleDeleteSelection() {
    if (readOnly) return;
    deleteElements(getSelectedElementIds());
  }

  function goToFindMatchAt(ids, index) {
    if (!ids?.length) return;
    const wrapped = ((index % ids.length) + ids.length) % ids.length;
    setFindIndex(wrapped);
    const element = elementsRef.current.find((item) => item?.id === ids[wrapped]);
    if (!element) return;
    const viewport = viewportRef.current;
    if (viewport) {
      const nextPan = panToCenterElement({
        viewport: { w: viewport.clientWidth, h: viewport.clientHeight },
        zoom: zoomRef.current,
        element,
      });
      if (nextPan) applyView(nextPan, zoomRef.current);
    }
    selectSingle(element.id);
  }

  function stepFind(direction) {
    const ids = findInCanvasAdapter(elementsRef.current, findQuery);
    if (!ids.length) return;
    const current = Math.min(Math.max(findIndex, 0), ids.length - 1);
    goToFindMatchAt(ids, current + direction);
  }

  function restoreTextareaSelection(result) {
    const node = editingTextareaRef.current;
    if (!node || !result) return;
    const restore = () => {
      try {
        node.focus({ preventScroll: true });
        node.setSelectionRange(result.selStart, result.selEnd);
      } catch {
        // The textarea may be unmounted (read-only flip); selection restore
        // is best-effort and never blocks the edit already applied.
      }
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
    else restore();
  }

  function applyTextFormatting(element, kind) {
    if (readOnly || !element) return;
    const current = elementsRef.current.find((item) => item?.id === element.id) || element;
    const text = typeof current.text === 'string' ? current.text : '';
    const node = editingTextareaRef.current;
    const start = node && typeof node.selectionStart === 'number' ? node.selectionStart : text.length;
    const end = node && typeof node.selectionEnd === 'number' ? node.selectionEnd : text.length;
    let result = null;
    if (kind === 'bold') result = applyMarkdownWrapAdapter(text, start, end, '**');
    else if (kind === 'italic') result = applyMarkdownWrapAdapter(text, start, end, '*');
    else if (kind === 'code') result = applyMarkdownWrapAdapter(text, start, end, '`');
    else if (kind === 'list') result = toggleListPrefixAdapter(text, start, end, '- ');
    else if (kind === 'task') result = toggleListPrefixAdapter(text, start, end, '- [ ] ');
    else if (kind === 'link') {
      const selected = text.slice(start, end).trim() || 'label';
      const insertion = `[${selected}](https://)`;
      const urlStart = start + selected.length + 3;
      result = {
        text: `${text.slice(0, start)}${insertion}${text.slice(end)}`,
        selStart: urlStart,
        selEnd: urlStart + 'https://'.length,
      };
    }
    if (!result || typeof result.text !== 'string') return;
    onTextChange(element, result.text);
    restoreTextareaSelection(result);
  }

  function updateTableCell(element, rowIndex, colIndex, value) {
    if (readOnly || !element) return;
    const current = elementsRef.current.find((item) => item?.id === element.id) || element;
    const rows = normalizeTableRows(current.rows).map((row, rowIdx) => (
      rowIdx === rowIndex
        ? row.map((cell, colIdx) => (colIdx === colIndex ? value : cell))
        : row
    ));
    updateElement(element.id, { rows });
  }

  function updateTableRows(element, nextRows) {
    if (readOnly || !element) return;
    updateElement(element.id, { rows: normalizeTableRows(nextRows) });
  }

  function handleImageFile(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || readOnly) return;
    const center = canvasCenterPoint();
    if (file.size >= MAX_IMAGE_BYTES) {
      const created = createElement('text', center, {
        z: nextZ(elementsRef.current),
        text: 'Image trop volumineuse',
      });
      const element = withCreationPageMeta(created);
      updateElements([...elementsRef.current, element]);
      selectSingle(element.id);
      onNotice?.('Image trop volumineuse : 256 Ko maximum. Une note a été ajoutée à la place.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const created = createElement('image', {
        x: center.x - 110,
        y: center.y - 80,
      }, {
        z: nextZ(elementsRef.current),
        src: String(reader.result || ''),
      });
      const element = withCreationPageMeta(created);
      updateElements([...elementsRef.current, element]);
      selectSingle(element.id);
      setTool('select');
    };
    reader.readAsDataURL(file);
  }

  function pickColor(nextColor) {
    setColor(nextColor);
    if (readOnly || !selectedId) return;
    updateElement(selectedId, { color: nextColor });
  }

  const zoomByFactor = useCallback((factor) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    const center = rect ? { x: rect.width / 2, y: rect.height / 2 } : { x: 0, y: 0 };
    zoomAtPoint(center, zoomRef.current * factor);
  }, [zoomAtPoint]);

  const resetView = useCallback(() => {
    applyView({ x: 32, y: 32 }, 1);
  }, [applyView]);

  const openImagePicker = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleZoom100 = useCallback(() => {
    zoomByFactor(1 / zoomRef.current);
  }, [zoomByFactor]);

  // --- Ribbon actions -----------------------------------------------------
  // Formatting buttons only apply while a text/sticky element is being
  // edited (the same context as the per-element format bar).
  const editingElement = elements.find((item) => item.id === editingId) ?? null;
  const canFormatText = !readOnly && Boolean(editingId)
    && (editingElement?.type === 'text' || editingElement?.type === 'sticky');
  const hasSelection = elements.some(
    (item) => item && selectedIds.has(item.id) && item.type !== 'pdf-page',
  );

  function activateShapeKind(kind) {
    setShapeKind(kind);
    setTool('shape');
  }

  function handleCopySelection() {
    const copied = elementsRef.current
      .filter((item) => item && selectedIdsRef.current.has(item.id) && item.type !== 'pdf-page')
      .map(cloneElementData);
    if (!copied.length) return;
    clipboardRef.current = copied;
    setHasClipboard(true);
  }

  function handlePasteClipboard() {
    if (readOnly || !clipboardRef.current.length) return;
    const snapshot = clipboardRef.current.map(cloneElementData);
    const duplicated = duplicateElementsAdapter(
      snapshot,
      snapshot.map((item) => item.id),
      30,
      30,
    );
    const copies = (duplicated.copies || []).filter((item) => item && typeof item === 'object');
    if (!copies.length) return;
    const baseZ = nextZ(elementsRef.current);
    updateElements([
      ...elementsRef.current,
      ...copies.map((item, index) => ({ ...item, z: baseZ + index })),
    ]);
    selectIds(duplicated.newIds);
  }

  function handleInsertTask() {
    if (readOnly) return;
    // While editing text, a checklist line is a formatting operation;
    // otherwise it creates a seeded checklist block at the centre.
    if (canFormatText && editingElement) {
      applyTextFormatting(editingElement, 'task');
      return;
    }
    const center = canvasCenterPoint();
    const created = createElement('text', { x: center.x - 110, y: center.y - 32 }, {
      z: nextZ(elementsRef.current),
      text: '- [ ] ',
    });
    const element = withCreationPageMeta(created);
    updateElements([...elementsRef.current, element]);
    selectSingle(element.id);
    setTool('select');
    setEditingId(element.id);
  }

  function handleExportJson() {
    try {
      const payload = {
        title: typeof canvas?.title === 'string' ? canvas.title : '',
        elements: stripPdfPageImages(elementsRef.current),
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const date = new Date().toISOString().slice(0, 10);
      const safeTitle = String(canvas?.title || '')
        .trim()
        .replace(/[\\/:*?"<>|]+/g, '-')
        .replace(/\s+/g, '-')
        .replace(/^-+|-+$/g, '') || 'note';
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${safeTitle}-${date}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      onNotice?.('Note exportée en JSON.');
    } catch {
      onNotice?.('Export JSON impossible dans ce navigateur.');
    }
  }

  function handleTagList() {
    const seen = new Set();
    const tags = [];
    for (const element of elementsRef.current) {
      if (!element || element.type === 'pdf-page') continue;
      for (const tag of extractTagsFromElement(element)) {
        const key = tag.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          tags.push(tag);
        }
      }
    }
    onNotice?.(tags.length
      ? `${tags.length} étiquette(s) dans cette note : ${tags.map((tag) => `#${tag}`).join(', ')}`
      : 'Aucune étiquette dans cette note.');
  }

  function selectRibbonTab(tabId) {
    if (isValidRibbonTabId(tabId)) setActiveRibbonTab(tabId);
  }

  function handleToggleRibbonGroup(tabId, groupId) {
    const storage = ribbonStorage();
    setRibbonCollapsed(toggleRibbonGroup(storage ?? ribbonCollapsed, tabId, groupId));
  }

  function handleRibbonTabKeyDown(event) {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const ids = RIBBON_TABS.map((tab) => tab.id);
    const currentIndex = ids.indexOf(resolveActiveRibbonTab());
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % ids.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + ids.length) % ids.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = ids.length - 1;
    selectRibbonTab(ids[nextIndex]);
    ribbonTabRefs.current.get(ids[nextIndex])?.focus();
  }

  function resolveActiveRibbonTab() {
    return isValidRibbonTabId(activeRibbonTab) ? activeRibbonTab : 'home';
  }

  function ribbonItemState(entry) {
    let pressed;
    switch (entry.action) {
      case 'select': pressed = tool === 'select'; break;
      case 'hand': pressed = tool === 'hand'; break;
      case 'eraser': pressed = tool === 'eraser'; break;
      case 'text': pressed = tool === 'text'; break;
      case 'sticky': pressed = tool === 'sticky'; break;
      case 'shapeRect': pressed = tool === 'shape' && shapeKind === 'rect'; break;
      case 'shapeEllipse': pressed = tool === 'shape' && shapeKind === 'ellipse'; break;
      case 'shapeArrow': pressed = tool === 'shape' && shapeKind === 'arrow'; break;
      case 'table': pressed = tool === 'table'; break;
      case 'link': pressed = tool === 'link'; break;
      case 'inkPen': pressed = tool === 'ink' && inkStyle === 'pen'; break;
      case 'inkHighlighter': pressed = tool === 'ink' && inkStyle === 'highlighter'; break;
      case 'background': pressed = resolvedBackground === entry.value; break;
      case 'pageRailToggle': pressed = showPageRail; break;
      default: pressed = undefined; break;
    }

    let disabled = false;
    if (entry.action === 'formatBold' || entry.action === 'formatBullet') {
      disabled = !canFormatText;
    } else if (entry.action === 'copy') {
      disabled = !hasSelection;
    } else if (entry.action === 'paste') {
      disabled = readOnly || !hasClipboard;
    } else if (entry.action === 'duplicate' || entry.action === 'delete') {
      disabled = readOnly || !hasSelection;
    } else if (entry.action === 'clearFind') {
      disabled = !findOpen && !findQuery;
    } else if (entry.action === 'fitPage') {
      disabled = !pdfPages.length;
    } else if (entry.action === 'background') {
      disabled = typeof onBackgroundChange !== 'function';
    } else if ([
      'text', 'sticky', 'task', 'insertTask', 'eraser',
      'shapeRect', 'shapeEllipse', 'shapeArrow', 'table', 'link', 'image',
      'inkPen', 'inkHighlighter',
    ].includes(entry.action)) {
      disabled = readOnly;
    }
    return { pressed, disabled };
  }

  function handleRibbonAction(entry) {
    switch (entry.action) {
      case 'select': setTool('select'); break;
      case 'hand': setTool('hand'); break;
      case 'eraser': if (!readOnly) setTool('eraser'); break;
      case 'text': if (!readOnly) setTool('text'); break;
      case 'sticky': if (!readOnly) setTool('sticky'); break;
      case 'task':
      case 'insertTask': handleInsertTask(); break;
      case 'copy': handleCopySelection(); break;
      case 'paste': handlePasteClipboard(); break;
      case 'duplicate': handleDuplicateSelection(); break;
      case 'delete': handleDeleteSelection(); break;
      case 'find': setFindOpen(true); break;
      case 'formatBold':
        if (canFormatText && editingElement) applyTextFormatting(editingElement, 'bold');
        break;
      case 'formatBullet':
        if (canFormatText && editingElement) applyTextFormatting(editingElement, 'list');
        break;
      case 'shapeRect': if (!readOnly) activateShapeKind('rect'); break;
      case 'shapeEllipse': if (!readOnly) activateShapeKind('ellipse'); break;
      case 'shapeArrow': if (!readOnly) activateShapeKind('arrow'); break;
      case 'table': if (!readOnly) setTool('table'); break;
      case 'link': if (!readOnly) setTool('link'); break;
      case 'image': if (!readOnly) openImagePicker(); break;
      case 'inkPen':
        setInkStyle('pen');
        if (!readOnly) setTool('ink');
        break;
      case 'inkHighlighter':
        setInkStyle('highlighter');
        if (!readOnly) setTool('ink');
        break;
      case 'background': onBackgroundChange?.(entry.value); break;
      case 'pageRailToggle': setShowPageRail((current) => !current); break;
      case 'zoomReset': handleZoom100(); break;
      case 'zoomOut': zoomByFactor(1 / 1.2); break;
      case 'zoomIn': zoomByFactor(1.2); break;
      case 'fitPage': goToPdfPage(0); break;
      case 'clearFind':
        setFindQuery('');
        setFindIndex(0);
        setFindOpen(false);
        break;
      case 'exportJson': handleExportJson(); break;
      case 'tagList': handleTagList(); break;
      default: break;
    }
  }

  const selectedElement = elements.find((item) => item.id === selectedId) ?? null;
  const activeColor = selectedElement?.color ?? color;
  // One shared cell for every background pattern: 28px at zoom 1, offset by
  // the pan modulo the cell so the pattern stays glued to the world.
  const gridStep = Math.max(28 * zoom, 1);
  const inkStroke = color || '#14251f';
  const sorted = sortByZ(elements);

  const findMatchIds = useMemo(
    () => (findOpen && findQuery.trim() ? findInCanvasAdapter(elements, findQuery) : []),
    [elements, findOpen, findQuery],
  );
  const findMatchIdSet = useMemo(() => new Set(findMatchIds), [findMatchIds]);
  const activeFindIndex = findMatchIds.length
    ? Math.min(Math.max(findIndex, 0), findMatchIds.length - 1)
    : 0;

  // Cycling through matches resets whenever the query (or the canvas under
  // it) changes; the clamp above keeps the counter valid in between.
  useEffect(() => {
    setFindIndex(0);
  }, [elements, findQuery]);

  const viewportBackgroundStyle = (() => {
    const offsetX = `${positiveMod(pan.x, gridStep)}px`;
    const offsetY = `${positiveMod(pan.y, gridStep)}px`;
    const size = `${gridStep}px ${gridStep}px`;
    const lineColor = 'var(--notes-dot, rgba(20, 37, 31, 0.18))';
    if (resolvedBackground === 'blank') {
      return { backgroundImage: 'none', backgroundSize: size, backgroundPosition: `${offsetX} ${offsetY}` };
    }
    if (resolvedBackground === 'grid') {
      return {
        backgroundImage: `linear-gradient(to right, ${lineColor} 1px, transparent 1px), linear-gradient(to bottom, ${lineColor} 1px, transparent 1px)`,
        backgroundSize: size,
        backgroundPosition: `${offsetX} ${offsetY}`,
      };
    }
    if (resolvedBackground === 'lines') {
      return {
        backgroundImage: `linear-gradient(to bottom, ${lineColor} 1px, transparent 1px)`,
        backgroundSize: size,
        backgroundPosition: `${offsetX} ${offsetY}`,
      };
    }
    return {
      backgroundImage: 'radial-gradient(circle, var(--notes-dot, rgba(20, 37, 31, 0.18)) 1px, transparent 1.5px)',
      backgroundSize: size,
      backgroundPosition: `${offsetX} ${offsetY}`,
    };
  })();

  function renderTags(element) {
    const tags = Array.isArray(element?.tags)
      ? element.tags.map((tag) => String(tag ?? '')).filter(Boolean)
      : [];
    if (!tags.length) return null;
    return (
      <div className="notes-tags">
        {tags.map((tag, index) => (
          <span key={`${tag}-${index}`} className="notes-tag">
            {tag.startsWith('#') ? tag : `#${tag}`}
          </span>
        ))}
      </div>
    );
  }

  function renderRibbonPalette() {
    return (
      <div className="notes-palette notes-ribbon-palette" role="group" aria-label="Couleurs">
        {COLOR_CHOICES.map(([value, name]) => (
          <button
            key={value}
            type="button"
            className="notes-color-dot"
            style={{ backgroundColor: value }}
            aria-label={name}
            aria-pressed={activeColor === value}
            title={name}
            disabled={readOnly}
            onClick={() => pickColor(value)}
          />
        ))}
      </div>
    );
  }

  function renderRibbonItem(entry) {
    const { pressed, disabled } = ribbonItemState(entry);
    const Icon = RIBBON_ACTION_ICONS[entry.action] ?? null;
    return (
      <button
        key={entry.id}
        type="button"
        className="notes-ribbon-item"
        aria-pressed={pressed}
        aria-label={entry.label}
        title={entry.label}
        disabled={disabled}
        onPointerDown={(event) => {
          // Formatting the text being edited must not blur its
          // textarea first (that would commit the edit and disable
          // the button before the click lands) — same guard as the
          // per-element format bar.
          if (
            canFormatText
            && ['formatBold', 'formatBullet', 'task', 'insertTask'].includes(entry.action)
          ) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onClick={() => handleRibbonAction(entry)}
      >
        {Icon ? (
          <Icon aria-hidden="true" />
        ) : entry.action === 'formatBold' ? (
          <span className="notes-ribbon-item-glyph" aria-hidden="true"><strong>B</strong></span>
        ) : null}
        <span>{entry.label}</span>
      </button>
    );
  }

  function renderElementBody(element) {
    const isEditing = editingId === element.id && !readOnly;
    const isPrimarySelected = selectedId === element.id;
    if (element.type === 'text' || element.type === 'sticky') {
      if (isEditing) {
        const formatButtons = [
          ['Gras', 'bold'],
          ['Italique', 'italic'],
          ['Code', 'code'],
          ['Puces', 'list'],
          ['À cocher', 'task'],
          ['Lien', 'link'],
        ];
        return (
          <>
            <div
              className="notes-format-bar"
              onPointerDown={(event) => event.stopPropagation()}
            >
              {formatButtons.map(([label, kind]) => (
                <button
                  key={kind}
                  type="button"
                  className="notes-format-button"
                  aria-label={label}
                  title={label}
                  onPointerDown={(event) => {
                    // Keep the textarea (and its selection) alive: blurring
                    // here would unmount this bar before the click lands.
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                  onClick={() => applyTextFormatting(element, kind)}
                >
                  {label}
                </button>
              ))}
            </div>
            <textarea
              ref={editingTextareaRef}
              className="notes-element-textarea"
              value={element.text || ''}
              placeholder="Écrire…"
              aria-label={element.type === 'sticky' ? 'Contenu du post-it' : 'Contenu du texte'}
              autoFocus
              onChange={(event) => onTextChange(element, event.target.value)}
              onPointerDown={(event) => event.stopPropagation()}
              onBlur={() => commitEditing(element.id)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') event.currentTarget.blur();
              }}
            />
          </>
        );
      }
      return (
        <>
          {element.text ? (
            <MarkdownText
              text={element.text}
              className="notes-element-text"
              onToggleTask={readOnly
                ? undefined
                : (taskIndex, checked) => toggleTaskInElement(element, taskIndex, checked)}
            />
          ) : (
            <div className="notes-element-text">
              <span className="notes-element-placeholder">Texte…</span>
            </div>
          )}
          {renderTags(element)}
        </>
      );
    }
    if (element.type === 'table') {
      const rows = normalizeTableRows(element.rows);
      const columnCount = rows[0]?.length || 0;
      const editableCells = !readOnly && (isEditing || isPrimarySelected);
      return (
        <>
          <table className="notes-table" aria-label="Tableau">
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, colIndex) => (
                    <td key={colIndex}>
                      {editableCells ? (
                        <textarea
                          rows={1}
                          value={cell}
                          aria-label={`Cellule ${rowIndex + 1}, ${colIndex + 1}`}
                          onChange={(event) => updateTableCell(element, rowIndex, colIndex, event.target.value)}
                          onPointerDown={(event) => event.stopPropagation()}
                          onBlur={() => refreshElementTags(element.id)}
                        />
                      ) : (cell || '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {isPrimarySelected && !readOnly ? (
            <div
              className="notes-table-actions"
              onPointerDown={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                aria-label="+ Ligne"
                title="+ Ligne"
                disabled={rows.length >= TABLE_MAX_ROWS}
                onClick={(event) => {
                  event.stopPropagation();
                  updateTableRows(element, [...rows, Array.from({ length: columnCount || 3 }, () => '')]);
                }}
              >
                + Ligne
              </button>
              <button
                type="button"
                aria-label="+ Colonne"
                title="+ Colonne"
                disabled={columnCount >= TABLE_MAX_COLS}
                onClick={(event) => {
                  event.stopPropagation();
                  updateTableRows(element, rows.map((row) => [...row, '']));
                }}
              >
                + Colonne
              </button>
              <button
                type="button"
                aria-label="Supprimer ligne"
                title="Supprimer ligne"
                disabled={rows.length <= 1}
                onClick={(event) => {
                  event.stopPropagation();
                  updateTableRows(element, rows.slice(0, -1));
                }}
              >
                Supprimer ligne
              </button>
              <button
                type="button"
                aria-label="Supprimer colonne"
                title="Supprimer colonne"
                disabled={columnCount <= 1}
                onClick={(event) => {
                  event.stopPropagation();
                  updateTableRows(element, rows.map((row) => row.slice(0, -1)));
                }}
              >
                Supprimer colonne
              </button>
            </div>
          ) : null}
        </>
      );
    }
    if (element.type === 'link') {
      const url = typeof element.url === 'string' ? element.url : '';
      const title = typeof element.title === 'string' ? element.title : '';
      const showEditor = !readOnly && (isPrimarySelected || isEditing);
      if (showEditor) {
        return (
          <div
            className="notes-link-editor"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <label>
              <span>URL</span>
              <input
                type="text"
                inputMode="url"
                value={url}
                placeholder="https://"
                aria-label="URL du lien"
                autoFocus={isEditing}
                onChange={(event) => updateElement(element.id, { url: event.target.value })}
                onPointerDown={(event) => event.stopPropagation()}
                onBlur={() => refreshElementTags(element.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') event.currentTarget.blur();
                }}
              />
            </label>
            <label>
              <span>Titre</span>
              <input
                type="text"
                value={title}
                placeholder="Titre du lien"
                aria-label="Titre du lien"
                onChange={(event) => updateElement(element.id, { title: event.target.value })}
                onPointerDown={(event) => event.stopPropagation()}
                onBlur={() => refreshElementTags(element.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') event.currentTarget.blur();
                }}
              />
            </label>
          </div>
        );
      }
      const info = readLinkInfo(url);
      if (!info.valid) {
        return (
          <div className="notes-link-card" title={url || undefined}>
            <span>Lien invalide</span>
          </div>
        );
      }
      return (
        <a
          className="notes-link-card"
          href={url}
          target="_blank"
          rel="noreferrer noopener"
          onClick={(event) => event.stopPropagation()}
        >
          <FiExternalLink aria-hidden="true" />
          <span>{title || url}</span>
          {info.host ? <span>{info.host}</span> : null}
        </a>
      );
    }
    if (element.type === 'shape' && element.shapeKind === 'arrow') {
      const stroke = element.color || '#0a84ff';
      const midY = Math.max(element.h / 2, 1);
      return (
        <svg
          className="notes-shape-arrow"
          width="100%"
          height="100%"
          viewBox={`0 0 ${Math.max(element.w, 1)} ${Math.max(element.h, 1)}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <line x1="4" y1={midY} x2={Math.max(element.w - 14, 5)} y2={midY} stroke={stroke} strokeWidth="3" strokeLinecap="round" />
          <polyline
            points={`${Math.max(element.w - 16, 4)},${Math.max(midY - 8, 1)} ${Math.max(element.w - 2, 6)},${midY} ${Math.max(element.w - 16, 4)},${Math.min(midY + 8, Math.max(element.h - 1, 2))}`}
            fill="none"
            stroke={stroke}
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    }
    if (element.type === 'shape') {
      return null;
    }
    if (element.type === 'image') {
      return (
        <figure className="notes-element-figure">
          {element.src ? <img src={element.src} alt={element.caption || ''} draggable={false} /> : null}
          {element.caption ? <figcaption>{element.caption}</figcaption> : null}
        </figure>
      );
    }
    return null;
  }

  function elementStyle(element) {
    const style = {
      left: element.x,
      top: element.y,
      width: Math.max(element.w || 0, element.type === 'ink' ? 0 : 1),
      height: Math.max(element.h || 0, element.type === 'ink' ? 0 : 1),
      zIndex: element.z || 0,
    };
    if (element.type === 'sticky') {
      style.backgroundColor = element.color || '#ffd60a';
    }
    if (element.type === 'text' && element.color) {
      style.color = element.color;
    }
    if (element.type === 'shape' && element.shapeKind !== 'arrow') {
      const stroke = element.color || '#0a84ff';
      style.border = `2px solid ${stroke}`;
      // Imported highlights carry fillOpacity (0.35); plain shapes keep
      // the historical 0.18 wash.
      const fillOpacity = Number.isFinite(element.fillOpacity)
        ? Math.min(1, Math.max(0, element.fillOpacity))
        : 0.18;
      style.backgroundColor = withAlpha(stroke, fillOpacity);
    }
    if (element.status === 'needs-review') {
      style.opacity = 0.55;
    }
    return style;
  }

  // The Fond group only exists when the parent accepts background
  // changes; without onBackgroundChange its items are filtered out.
  const visibleRibbonGroups = groupsForTab(activeRibbonTab)
    .map((group) => ({
      ...group,
      items: group.items.filter(
        (entry) => entry.action !== 'background' || typeof onBackgroundChange === 'function',
      ),
    }))
    .filter((group) => group.items.length > 0);

  return (
    <div className="notes-canvas-shell">
      <div
        ref={viewportRef}
        className="notes-canvas-viewport"
        role="region"
        aria-label="Canvas de notes"
        data-tool={tool}
        data-background={resolvedBackground}
        data-panning={panning || undefined}
        onPointerDown={onViewportPointerDown}
        onPointerMove={onViewportPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        style={viewportBackgroundStyle}
      >
        <div
          className="notes-world"
          style={{
            width: WORLD_SIZE,
            height: WORLD_SIZE,
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          }}
        >
          {sorted.filter((element) => element.type === 'pdf-page').map((element) => (
            <PdfPageImage
              key={element.id}
              element={element}
              style={elementStyle(element)}
              loadPdfPageImage={loadPdfPageImage}
              viewportRef={viewportRef}
            />
          ))}

          <svg
            className="notes-ink-layer"
            width={WORLD_SIZE}
            height={WORLD_SIZE}
            viewBox={`0 0 ${WORLD_SIZE} ${WORLD_SIZE}`}
            aria-hidden="true"
          >
            {sorted.filter((element) => element.type === 'ink').map((element) => {
              const points = Array.isArray(element.points) ? element.points : [];
              const isHighlighter = element.inkStyle === 'highlighter';
              const isFindMatch = findMatchIdSet.has(element.id);
              const isMultiSelected = selectedIds.has(element.id) && selectedId !== element.id;
              return (
                <g
                  key={element.id}
                  className={[
                    isMultiSelected ? 'is-multi-selected' : '',
                    isFindMatch ? 'is-find-match' : '',
                  ].filter(Boolean).join(' ') || undefined}
                >
                  <polyline
                    points={points.map((point) => `${point.x},${point.y}`).join(' ')}
                    fill="none"
                    stroke={element.color || '#14251f'}
                    strokeWidth={isHighlighter ? 14 : 3}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{
                      pointerEvents: 'stroke',
                      cursor: readOnly ? 'default' : 'pointer',
                      opacity: isHighlighter
                        ? 0.35
                        : (element.status === 'needs-review' ? 0.55 : 1),
                    }}
                    onPointerDown={(event) => onElementPointerDown(event, element)}
                  />
                  {points.length === 1 ? (
                    <circle cx={points[0].x} cy={points[0].y} r={isHighlighter ? 7 : 2} fill={element.color || '#14251f'} opacity={isHighlighter ? 0.35 : 1} />
                  ) : null}
                </g>
              );
            })}
            {draftPoints && draftPoints.length > 0 ? (
              <polyline
                points={draftPoints.map((point) => `${point.x},${point.y}`).join(' ')}
                fill="none"
                stroke={inkStroke}
                strokeWidth={inkStyle === 'highlighter' ? 14 : 3}
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity={inkStyle === 'highlighter' ? 0.35 : 1}
              />
            ) : null}
          </svg>

          {sorted.filter((element) => element.type !== 'ink' && element.type !== 'pdf-page').map((element) => {
            const isSelected = selectedId === element.id;
            const isMultiSelected = selectedIds.has(element.id) && !isSelected;
            const isFindMatch = findMatchIdSet.has(element.id);
            const className = [
              'notes-element',
              `notes-element--${element.type}`,
              element.type === 'shape' ? `notes-element--shape-${element.shapeKind || 'rect'}` : '',
              isSelected ? 'is-selected' : '',
              isMultiSelected ? 'is-multi-selected' : '',
              isFindMatch ? 'is-find-match' : '',
            ].filter(Boolean).join(' ');
            return (
              <div
                key={element.id}
                className={className}
                style={elementStyle(element)}
                onPointerDown={(event) => onElementPointerDown(event, element)}
                onDoubleClick={(event) => onElementDoubleClick(event, element)}
              >
                {renderElementBody(element)}
                {isSelected && !readOnly ? (
                  <button
                    type="button"
                    className="notes-resize-handle"
                    aria-label="Redimensionner l’élément"
                    title="Redimensionner"
                    onPointerDown={(event) => onResizePointerDown(event, element)}
                    onClick={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => event.stopPropagation()}
                  />
                ) : null}
              </div>
            );
          })}

          {selectedElement?.type === 'ink' ? (
            <div
              className="notes-ink-selection"
              aria-hidden="true"
              style={{
                left: selectedElement.x,
                top: selectedElement.y,
                width: Math.max(selectedElement.w, 1),
                height: Math.max(selectedElement.h, 1),
                zIndex: (selectedElement.z || 0) + 1,
              }}
            />
          ) : null}
        </div>

        {showPageRail && pdfPages.length > 0 && (
          <div className="notes-page-rail" aria-label="Pages du PDF">
            <button
              type="button"
              aria-label="Page précédente"
              title="Page précédente"
              disabled={(currentPdfPageIndex ?? 0) <= 0}
              onClick={() => goToPdfPage((currentPdfPageIndex ?? 0) - 1)}
            >
              <FiChevronUp aria-hidden="true" />
            </button>
            <span className="notes-page-rail-label">
              {(currentPdfPageIndex ?? 0) + 1} / {pdfPages.length}
            </span>
            <button
              type="button"
              aria-label="Page suivante"
              title="Page suivante"
              disabled={(currentPdfPageIndex ?? 0) >= pdfPages.length - 1}
              onClick={() => goToPdfPage((currentPdfPageIndex ?? 0) + 1)}
            >
              <FiChevronDown aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {findOpen ? (
        <div className="notes-find-bar" role="search" aria-label="Rechercher dans le canvas">
          <input
            className="notes-find-input"
            type="text"
            value={findQuery}
            placeholder="Rechercher dans le canvas…"
            aria-label="Rechercher dans le canvas"
            autoFocus
            onChange={(event) => {
              const value = event.target.value;
              setFindQuery(value);
              setFindIndex(0);
              const ids = findInCanvasAdapter(elementsRef.current, value);
              if (ids.length) goToFindMatchAt(ids, 0);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setFindOpen(false);
                event.currentTarget.blur();
              } else if (event.key === 'Enter') {
                event.preventDefault();
                stepFind(event.shiftKey ? -1 : 1);
              }
            }}
          />
          <span aria-live="polite">
            {findMatchIds.length ? `${activeFindIndex + 1}/${findMatchIds.length}` : '0/0'}
          </span>
          <button
            type="button"
            aria-label="Résultat précédent"
            title="Résultat précédent"
            disabled={!findMatchIds.length}
            onClick={() => stepFind(-1)}
          >
            <FiChevronUp aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Résultat suivant"
            title="Résultat suivant"
            disabled={!findMatchIds.length}
            onClick={() => stepFind(1)}
          >
            <FiChevronDown aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Fermer la recherche"
            title="Fermer la recherche"
            onClick={() => setFindOpen(false)}
          >
            <FiX aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {!readOnly && selectedIds.size > 1 ? (
        <div className="notes-selection-bar" role="toolbar" aria-label="Actions sur la sélection">
          <button type="button" className="notes-selection-button" onClick={handleDuplicateSelection}>
            Dupliquer
          </button>
          <button type="button" className="notes-selection-button" onClick={() => handleAlignSelection('left')}>
            Aligner à gauche
          </button>
          <button type="button" className="notes-selection-button" onClick={() => handleAlignSelection('top')}>
            Aligner en haut
          </button>
          <button type="button" className="notes-selection-button" onClick={handleDistributeSelection}>
            Répartir
          </button>
          <button type="button" className="notes-selection-button" onClick={handleDeleteSelection}>
            Supprimer
          </button>
        </div>
      ) : null}

      <div className={`notes-ribbon notes-toolbar${findOpen ? ' is-find-open' : ''}`} role="toolbar" aria-label="Ruban de notes">
        <div
          className="notes-ribbon-tabs"
          role="tablist"
          aria-label="Onglets du ruban"
          onKeyDown={handleRibbonTabKeyDown}
        >
          {RIBBON_TABS.map((tab) => (
            <button
              key={tab.id}
              ref={(node) => {
                if (node) ribbonTabRefs.current.set(tab.id, node);
                else ribbonTabRefs.current.delete(tab.id);
              }}
              id={`notes-ribbon-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={resolveActiveRibbonTab() === tab.id}
              aria-controls="notes-ribbon-panel"
              tabIndex={resolveActiveRibbonTab() === tab.id ? 0 : -1}
              className="notes-ribbon-tab"
              onClick={() => selectRibbonTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div
          className="notes-ribbon-body"
          id="notes-ribbon-panel"
          role="tabpanel"
          aria-labelledby={`notes-ribbon-tab-${resolveActiveRibbonTab()}`}
        >
          <div className="notes-ribbon-groups">
            {visibleRibbonGroups.map((group) => {
              const stateKey = ribbonGroupStateKey(activeRibbonTab, group.id);
              const collapsed = ribbonCollapsed[stateKey] === true;
              const itemsId = `notes-ribbon-group-${activeRibbonTab}-${group.id}`;
              return (
                <div key={group.id} className="notes-ribbon-group">
                  <button
                    type="button"
                    className="notes-ribbon-group-head"
                    aria-expanded={!collapsed}
                    aria-controls={itemsId}
                    onClick={() => handleToggleRibbonGroup(activeRibbonTab, group.id)}
                  >
                    <span>{group.label}</span>
                    <FiChevronDown aria-hidden="true" />
                  </button>
                  {!collapsed ? (
                    <div className="notes-ribbon-group-items" id={itemsId}>
                      {group.items.map((entry) => (
                        entry.action === 'palette' ? (
                          <div key={entry.id} className="notes-ribbon-palette-wrap">
                            {renderRibbonPalette()}
                          </div>
                        ) : renderRibbonItem(entry)
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="notes-file-input"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleImageFile}
      />

      <div className="notes-zoom-controls" aria-label="Zoom du canvas">
        <button type="button" aria-label="Zoomer moins" title="Zoomer moins" onClick={() => zoomByFactor(1 / 1.2)}>
          <FiZoomOut aria-hidden="true" />
        </button>
        <button
          type="button"
          className="notes-zoom-level"
          aria-label="Zoom à 100 %"
          title="Zoom à 100 %"
          onClick={handleZoom100}
        >
          {Math.round(zoom * 100)} %
        </button>
        <button type="button" aria-label="Zoomer plus" title="Zoomer plus" onClick={() => zoomByFactor(1.2)}>
          <FiZoomIn aria-hidden="true" />
        </button>
        <button type="button" aria-label="Réinitialiser la vue" title="Réinitialiser la vue" onClick={resetView}>
          <FiMaximize aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
