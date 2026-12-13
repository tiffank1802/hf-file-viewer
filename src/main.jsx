import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import AuthProvider from './contexts/AuthContext.jsx';
import { isTauriRuntime, openExternalUrl } from './utils/runtime.js';
import { applyTheme, getStoredThemePreference } from './theme.js';
import './index.css';

// Apply the stored (or system) theme before first paint; the inline script in
// index.html already did this to avoid a flash — this call is the source of truth.
applyTheme(getStoredThemePreference());

if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  const colorSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const onSystemThemeChange = () => {
    if ((getStoredThemePreference() ?? 'system') === 'system') applyTheme();
  };
  if (typeof colorSchemeQuery.addEventListener === 'function') {
    colorSchemeQuery.addEventListener('change', onSystemThemeChange);
  } else if (typeof colorSchemeQuery.addListener === 'function') {
    colorSchemeQuery.addListener(onSystemThemeChange);
  }
}

if (typeof document !== 'undefined' && isTauriRuntime()) {
  document.documentElement.classList.add('is-tauri');
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    const isExternalTarget = anchor.getAttribute('target') === '_blank';
    const isDownload = anchor.hasAttribute('download');
    if ((isExternalTarget || isDownload) && /^https?:\/\//i.test(href)) {
      event.preventDefault();
      void openExternalUrl(href);
    }
  });
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <AuthProvider>
      <App />
    </AuthProvider>
  </StrictMode>,
);
