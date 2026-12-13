import { useEffect, useRef, useState } from 'react';
import {
  FiDownload,
  FiExternalLink,
  FiMenu,
  FiMoon,
  FiMoreHorizontal,
  FiRefreshCw,
  FiSearch,
  FiSun,
  FiUploadCloud,
  FiX,
} from 'react-icons/fi';
import { BUCKET_URL } from '../config';
import { THEME_CHANGE_EVENT, applyTheme } from '../theme.js';
import { isTauriRuntime } from '../utils/runtime';
import UserChip from './UserChip';

/**
 * Always-visible light/dark toggle (guests included — the account menu
 * also carries the full Clair/Sombre/Système choice when signed in).
 */
function ThemeToggleButton() {
  const [resolvedTheme, setResolvedTheme] = useState(
    () => (typeof document !== 'undefined' ? document.documentElement.dataset.theme || 'light' : 'light'),
  );
  useEffect(() => {
    const onChange = () => setResolvedTheme(document.documentElement.dataset.theme || 'light');
    window.addEventListener(THEME_CHANGE_EVENT, onChange);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, onChange);
  }, []);
  const isDark = resolvedTheme === 'dark';
  return (
    <button
      type="button"
      className="header-theme-toggle"
      aria-label="Changer de thème"
      title="Changer de thème"
      onClick={() => applyTheme(isDark ? 'light' : 'dark')}
    >
      {isDark ? <FiSun aria-hidden="true" /> : <FiMoon aria-hidden="true" />}
    </button>
  );
}

export default function Header({
  navigate,
  onOpenSearch,
  onOpenAuth,
  onOpenFavorites,
  onOpenDownload,
  onCheckUpdates,
  favoriteCount = 0,
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const moreRef = useRef(null);
  const inTauri = isTauriRuntime();

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 16);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    if (!moreOpen) return undefined;
    const onPointerDown = (event) => {
      if (!moreRef.current?.contains(event.target)) setMoreOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setMoreOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [moreOpen]);

  const goTo = (path) => {
    navigate(path, { scroll: path !== '' });
    if (!path) window.scrollTo({ top: 0, behavior: 'smooth' });
    setMenuOpen(false);
    setMoreOpen(false);
  };

  const scrollToAbout = () => {
    document.getElementById('about')?.scrollIntoView({ behavior: 'smooth' });
    setMenuOpen(false);
    setMoreOpen(false);
  };

  return (
    <header className={`site-header ${scrolled ? 'is-scrolled' : ''}`}>
      <div className="header-inner">
        <button className="brand" type="button" onClick={() => goTo('')} aria-label="Retour à l’accueil">
          <img
            className="brand-logo"
            src="/assets/centrale-lyon-enise.webp"
            alt="Centrale Lyon ENISE"
          />
          <span className="brand-divider" aria-hidden="true" />
          <span className="product-name">
            <strong>DOCS</strong>
            <small>Bibliothèque étudiante</small>
          </span>
        </button>

        <nav className={`desktop-nav ${menuOpen ? 'mobile-open' : ''}`} aria-label="Navigation principale">
          <button type="button" onClick={() => goTo('')}>Accueil</button>
          <button type="button" onClick={() => goTo('GM')}>Cours</button>
          <button type="button" onClick={() => goTo('TOEIC')}>TOEIC</button>
          <button type="button" onClick={scrollToAbout}>À propos</button>
          {!inTauri && onOpenDownload && (
            <button
              type="button"
              className="mobile-download-link"
              onClick={() => {
                setMenuOpen(false);
                onOpenDownload();
              }}
            >
              Télécharger l’app <FiDownload aria-hidden="true" />
            </button>
          )}
          <a className="mobile-contribute" href={BUCKET_URL} target="_blank" rel="noreferrer">
            Voir le dépôt <FiExternalLink aria-hidden="true" />
          </a>
        </nav>

        <div className="header-actions">
          <button className="header-search" type="button" onClick={onOpenSearch} aria-label="Rechercher dans la bibliothèque">
            <FiSearch aria-hidden="true" />
            <span>Rechercher</span>
            <kbd>⌘ K</kbd>
          </button>
          <ThemeToggleButton />
          <UserChip
            favoriteCount={favoriteCount}
            onOpenAuth={onOpenAuth}
            onOpenFavorites={onOpenFavorites}
          />
          <div className="header-more-wrap" ref={moreRef}>
            <button
              type="button"
              className="header-more-button"
              aria-expanded={moreOpen}
              aria-haspopup="menu"
              aria-label="Plus d’actions"
              onClick={() => setMoreOpen((open) => !open)}
            >
              <FiMoreHorizontal aria-hidden="true" />
              <span>Plus</span>
            </button>
            {moreOpen && (
              <div className="header-more-menu" role="menu">
                {!inTauri && onOpenDownload && (
                  <button
                    type="button"
                    role="menuitem"
                    className="header-more-item"
                    onClick={() => { setMoreOpen(false); onOpenDownload(); }}
                    aria-label="Télécharger ENISE Docs pour ordinateur ou mobile"
                    title="Télécharger ENISE Docs pour Windows, macOS, Android ou iOS"
                  >
                    <FiDownload aria-hidden="true" />
                    <span>Application</span>
                  </button>
                )}
                {inTauri && (
                  <button
                    type="button"
                    role="menuitem"
                    className="header-more-item update-check-button"
                    onClick={() => { setMoreOpen(false); onCheckUpdates?.(); }}
                    aria-label="Rechercher les mises à jour"
                    title="Rechercher les mises à jour"
                  >
                    <FiRefreshCw aria-hidden="true" />
                    <span>Mises à jour</span>
                  </button>
                )}
                <a
                  className="header-more-item"
                  role="menuitem"
                  href={BUCKET_URL}
                  target="_blank"
                  rel="noreferrer"
                  onClick={() => setMoreOpen(false)}
                >
                  <FiUploadCloud aria-hidden="true" />
                  <span>Contribuer</span>
                </a>
              </div>
            )}
          </div>
          <button
            className="menu-button"
            type="button"
            onClick={() => setMenuOpen((open) => !open)}
            aria-expanded={menuOpen}
            aria-label={menuOpen ? 'Fermer le menu' : 'Ouvrir le menu'}
          >
            {menuOpen ? <FiX aria-hidden="true" /> : <FiMenu aria-hidden="true" />}
          </button>
        </div>
      </div>
      {menuOpen && <button className="menu-scrim" type="button" onClick={() => setMenuOpen(false)} aria-label="Fermer le menu" />}
    </header>
  );
}
