/**
 * Word-like ribbon model for the notes canvas.
 *
 * Pure data + storage helpers: tabs, collapsible groups and the action
 * ids the workspace dispatches. Rendering (icons, pressed/disabled
 * states) lives in CanvasWorkspace; this module only describes what
 * exists and where. Every item action must be listed in
 * IMPLEMENTED_ACTIONS — validated at module load so a typo fails fast
 * instead of rendering a dead button.
 */

export const RIBBON_TAB_STORAGE_KEY = 'enise-ribbon-tab';
export const RIBBON_GROUPS_STORAGE_KEY = 'enise-ribbon-groups';
export const DEFAULT_RIBBON_TAB_ID = 'home';

export const RIBBON_TABS = [
  { id: 'home', label: 'Accueil' },
  { id: 'insert', label: 'Insertion' },
  { id: 'draw', label: 'Dessin' },
  { id: 'layout', label: 'Mise en page' },
  { id: 'review', label: 'Révision' },
  { id: 'view', label: 'Affichage' },
];

/**
 * Action ids the workspace actually handles. Items may only reference
 * ids from this set; the load-time check below enforces it.
 */
export const IMPLEMENTED_ACTIONS = new Set([
  'select',
  'hand',
  'eraser',
  'text',
  'sticky',
  'task',
  'copy',
  'paste',
  'duplicate',
  'delete',
  'find',
  'formatBold',
  'formatBullet',
  'palette',
  'shapeRect',
  'shapeEllipse',
  'shapeArrow',
  'table',
  'link',
  'image',
  'inkPen',
  'inkHighlighter',
  'background',
  'pageRailToggle',
  'zoomReset',
  'zoomOut',
  'zoomIn',
  'fitPage',
  'insertTask',
  'clearFind',
  'exportJson',
  'tagList',
]);

const item = (id, label, action, extra = {}) => ({ id, label, action, ...extra });

export const RIBBON_GROUPS = {
  home: [
    {
      id: 'tools',
      label: 'Outils',
      items: [
        item('select', 'Sélection', 'select', { icon: 'mouse-pointer' }),
        item('hand', 'Déplacer', 'hand', { icon: 'move' }),
        item('eraser', 'Gomme', 'eraser', { icon: 'trash' }),
      ],
    },
    {
      id: 'text',
      label: 'Texte',
      items: [
        item('text', 'Texte', 'text', { icon: 'type' }),
        item('sticky', 'Post-it', 'sticky', { icon: 'square' }),
        item('task', 'Case à cocher', 'task', { icon: 'check-square' }),
      ],
    },
    {
      id: 'clipboard',
      label: 'Presse-papiers',
      items: [
        item('copy', 'Copier', 'copy', { icon: 'copy' }),
        item('paste', 'Coller', 'paste', { icon: 'clipboard' }),
        item('duplicate', 'Dupliquer', 'duplicate', { icon: 'copy' }),
        item('delete', 'Supprimer', 'delete', { icon: 'trash' }),
      ],
    },
    {
      id: 'edition',
      label: 'Édition',
      items: [
        item('find', 'Rechercher', 'find', { icon: 'search' }),
        item('formatBold', 'Gras', 'formatBold'),
        item('formatBullet', 'Puces', 'formatBullet', { icon: 'list' }),
        item('palette', 'Couleurs', 'palette'),
      ],
    },
  ],
  insert: [
    {
      id: 'shapes',
      label: 'Formes',
      items: [
        item('shapeRect', 'Rectangle', 'shapeRect', { icon: 'square' }),
        item('shapeEllipse', 'Ellipse', 'shapeEllipse', { icon: 'circle' }),
        item('shapeArrow', 'Flèche', 'shapeArrow', { icon: 'arrow-right' }),
      ],
    },
    {
      id: 'blocks',
      label: 'Blocs',
      items: [
        item('table', 'Tableau', 'table', { icon: 'grid' }),
        item('link', 'Lien', 'link', { icon: 'link' }),
        item('image', 'Image', 'image', { icon: 'image' }),
      ],
    },
  ],
  draw: [
    {
      id: 'stylo',
      label: 'Stylo',
      items: [
        item('inkPen', 'Stylo', 'inkPen', { icon: 'pen-tool' }),
        item('inkHighlighter', 'Surligneur', 'inkHighlighter', { icon: 'edit' }),
      ],
    },
    {
      id: 'couleurs',
      label: 'Couleurs',
      items: [
        item('palette', 'Couleurs', 'palette'),
      ],
    },
  ],
  layout: [
    {
      id: 'fond',
      label: 'Fond',
      items: [
        item('bgBlank', 'Aucun', 'background', { value: 'blank' }),
        item('bgDots', 'Points', 'background', { value: 'dots' }),
        item('bgGrid', 'Grille', 'background', { value: 'grid' }),
        item('bgLines', 'Lignes', 'background', { value: 'lines' }),
      ],
    },
    {
      id: 'pages',
      label: 'Pages',
      items: [
        item('pageRailToggle', 'Pages', 'pageRailToggle', { icon: 'grid' }),
      ],
    },
    {
      id: 'zoom',
      label: 'Zoom',
      items: [
        item('zoomReset', '100 %', 'zoomReset', { icon: 'zoom-in' }),
      ],
    },
  ],
  review: [
    {
      id: 'revision',
      label: 'Révision',
      items: [
        item('insertTask', 'Case à cocher', 'insertTask', { icon: 'check-square' }),
        item('clearFind', 'Effacer la recherche', 'clearFind', { icon: 'x' }),
        item('exportJson', 'Exporter la note', 'exportJson', { icon: 'download' }),
      ],
    },
    {
      id: 'verification',
      label: 'Vérification',
      items: [
        item('tagList', 'Étiquettes', 'tagList', { icon: 'tag' }),
      ],
    },
  ],
  view: [
    {
      id: 'zoom',
      label: 'Zoom',
      items: [
        item('zoomOut', 'Zoom −', 'zoomOut', { icon: 'zoom-out' }),
        item('zoomIn', 'Zoom +', 'zoomIn', { icon: 'zoom-in' }),
        item('zoomReset', '100 %', 'zoomReset', { icon: 'zoom-in' }),
      ],
    },
    {
      id: 'navigation',
      label: 'Navigation',
      items: [
        item('fitPage', 'Page 1', 'fitPage', { icon: 'maximize' }),
        item('pageRailToggle', 'Pages', 'pageRailToggle', { icon: 'grid' }),
      ],
    },
  ],
};

export function isValidRibbonTabId(tabId) {
  return RIBBON_TABS.some((tab) => tab.id === tabId);
}

/** Resolve an unknown tab id to the default ('home') tab. */
export function resolveRibbonTabId(tabId) {
  return isValidRibbonTabId(tabId) ? tabId : DEFAULT_RIBBON_TAB_ID;
}

/** Groups for a tab; unknown tab ids fall back to the home tab. */
export function groupsForTab(tabId) {
  return RIBBON_GROUPS[resolveRibbonTabId(tabId)];
}

export function ribbonGroupStateKey(tabId, groupId) {
  if (groupId == null && typeof tabId === 'string' && tabId.includes(':')) {
    return tabId;
  }
  return `${tabId}:${groupId}`;
}

/** Keep only `{ "tab:group": true }` entries from an untrusted value. */
function normalizeCollapsedState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const clean = {};
  for (const [key, collapsed] of Object.entries(value)) {
    if (collapsed === true && typeof key === 'string' && key.includes(':')) {
      clean[key] = true;
    }
  }
  return clean;
}

/**
 * Read collapsed-group state from a storage object.
 *
 * Accepts a localStorage-like `{ getItem, setItem }` (the value is JSON
 * under `storageKey`) or a plain state object. Any failure (missing
 * storage, throwing getter, corrupt JSON) yields `{}` — collapsed
 * groups are a view preference, never worth crashing the canvas.
 */
export function readRibbonCollapsed(storage, storageKey = RIBBON_GROUPS_STORAGE_KEY) {
  if (!storage) return {};
  try {
    if (typeof storage.getItem === 'function') {
      const raw = storage.getItem(storageKey);
      if (raw == null) return {};
      if (typeof raw === 'string') {
        if (!raw.trim()) return {};
        return normalizeCollapsedState(JSON.parse(raw));
      }
      return normalizeCollapsedState(raw);
    }
    return normalizeCollapsedState(storage);
  } catch {
    return {};
  }
}

/**
 * Toggle one group's collapsed state and return the next state object.
 *
 * With a localStorage-like storage, the new state is persisted there
 * (best-effort) and read back fresh, so concurrent writes stay
 * consistent. With a plain state object, a toggled copy is returned
 * and the input is left untouched. Also accepts a prebuilt
 * `"tab:group"` key as the second argument.
 */
export function toggleRibbonGroup(
  storage,
  tabId,
  groupId,
  storageKey = RIBBON_GROUPS_STORAGE_KEY,
) {
  const key = groupId == null
    ? ribbonGroupStateKey(tabId)
    : ribbonGroupStateKey(tabId, groupId);
  const current = readRibbonCollapsed(storage, storageKey);
  const next = { ...current };
  if (next[key]) delete next[key];
  else next[key] = true;
  try {
    if (storage && typeof storage.setItem === 'function') {
      storage.setItem(storageKey, JSON.stringify(next));
    }
  } catch {
    // Persistence is best-effort; the returned state still applies.
  }
  return next;
}

/**
 * Flat, render-ready item list for a tab, in group/item definition
 * order. Each entry carries its tab/group context alongside the item.
 */
export function flattenRibbonItems(tabId) {
  const resolvedTabId = resolveRibbonTabId(tabId);
  return groupsForTab(resolvedTabId).flatMap((group) => (
    group.items.map((entry) => ({
      ...entry,
      tabId: resolvedTabId,
      groupId: group.id,
      groupLabel: group.label,
    }))
  ));
}

// Load-time validation: a group item pointing at an unimplemented
// action would render a button that does nothing — refuse to load.
for (const [tabId, groups] of Object.entries(RIBBON_GROUPS)) {
  if (!isValidRibbonTabId(tabId)) {
    throw new Error(`Ribbon model: groups defined for unknown tab "${tabId}"`);
  }
  for (const group of groups) {
    for (const entry of group.items) {
      if (!IMPLEMENTED_ACTIONS.has(entry.action)) {
        throw new Error(
          `Ribbon model: item "${entry.id}" in tab "${tabId}" uses unimplemented action "${entry.action}"`,
        );
      }
    }
  }
}
