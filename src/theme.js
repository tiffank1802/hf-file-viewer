// Theme preference handling (light / dark / system).
// Dependency-free and side-effect-free at import time so it stays unit-testable in Node.

export const THEME_STORAGE_KEY = 'enise-theme';
export const THEME_CHANGE_EVENT = 'enise-theme-change';

const VALID_PREFERENCES = new Set(['light', 'dark', 'system']);

function isValidPreference(value) {
  return VALID_PREFERENCES.has(value);
}

function systemPrefersDark() {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    if (typeof globalThis.matchMedia === 'function') {
      return globalThis.matchMedia('(prefers-color-scheme: dark)').matches;
    }
  } catch {
    return false;
  }
  return false;
}

// Pure resolution: explicit light/dark win; anything else (system, null,
// undefined, invalid values) falls back to the OS preference.
export function resolveTheme(preference, systemDark) {
  if (preference === 'light' || preference === 'dark') return preference;
  const dark = typeof systemDark === 'boolean' ? systemDark : systemPrefersDark();
  return dark ? 'dark' : 'light';
}

export function getStoredThemePreference() {
  try {
    if (typeof localStorage === 'undefined') return null;
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    return isValidPreference(stored) ? stored : null;
  } catch {
    return null;
  }
}

// Applies the theme to <html data-theme="...">. When a valid preference is
// explicitly passed it is persisted; lower-level callers may omit it to
// re-resolve from storage (e.g. after an OS color-scheme change).
export function applyTheme(preference) {
  const hasExplicitPreference = preference !== undefined && preference !== null;
  const effectivePreference = isValidPreference(preference)
    ? preference
    : hasExplicitPreference
      ? 'system'
      : (getStoredThemePreference() ?? 'system');

  if (isValidPreference(preference)) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(THEME_STORAGE_KEY, preference);
      }
    } catch {
      // Storage unavailable (private mode, quota): theme still applies.
    }
  }

  const theme = resolveTheme(effectivePreference);

  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.theme = theme;
  }

  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent(THEME_CHANGE_EVENT, {
      detail: { preference: effectivePreference, theme },
    }));
  }

  return theme;
}
