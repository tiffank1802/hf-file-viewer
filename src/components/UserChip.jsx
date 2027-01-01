import { useEffect, useRef, useState } from 'react';
import { FiChevronDown, FiHardDrive, FiHeart, FiLogOut, FiMonitor, FiMoon, FiSun, FiUser } from 'react-icons/fi';
import { useAuth } from '../hooks/useAuth.js';
import { applyTheme, getStoredThemePreference } from '../theme.js';
import ExplorerConnectModal from './ExplorerConnectModal.jsx';

const THEME_OPTIONS = [
  { value: 'light', label: 'Clair', Icon: FiSun },
  { value: 'dark', label: 'Sombre', Icon: FiMoon },
  { value: 'system', label: 'Système', Icon: FiMonitor },
];

function initialsOf(user) {
  const source = String(user?.name || user?.email || '?').trim();
  const parts = source.split(/[\s._@-]+/).filter(Boolean);
  const letters = (parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '');
  return letters.toUpperCase();
}

export default function UserChip({ favoriteCount = 0, onOpenAuth, onOpenFavorites }) {
  const auth = useAuth();
  const [open, setOpen] = useState(false);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [themePreference, setThemePreference] = useState(() => getStoredThemePreference() ?? 'system');
  const rootRef = useRef(null);

  useEffect(() => {
    const onThemeChange = () => setThemePreference(getStoredThemePreference() ?? 'system');
    window.addEventListener('enise-theme-change', onThemeChange);
    return () => window.removeEventListener('enise-theme-change', onThemeChange);
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (auth.status === 'loading' || !auth.isProvisioned) return null;

  if (!auth.isAuthenticated) {
    return (
      <button type="button" className="user-chip user-chip--guest" onClick={() => onOpenAuth?.('signin')}>
        <FiUser aria-hidden="true" />
        <span>Se connecter</span>
      </button>
    );
  }

  const firstName = String(auth.user?.name || auth.user?.email || '').split(/[\s@._-]+/)[0] || 'Mon compte';

  return (
    <div className="user-chip-wrap" ref={rootRef}>
      <button
        type="button"
        className="user-chip"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="user-chip-avatar" aria-hidden="true">{initialsOf(auth.user)}</span>
        <span className="user-chip-name">{firstName}</span>
        <FiChevronDown aria-hidden="true" />
      </button>
      {open && (
        <div className="user-menu" role="menu">
          <p className="user-menu-mail">{auth.user?.email}</p>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onOpenAuth?.('profile'); }}>
            <FiUser aria-hidden="true" /> Profil et sécurité
          </button>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onOpenFavorites?.(); }}>
            <FiHeart aria-hidden="true" /> Mes favoris{favoriteCount ? ` (${favoriteCount})` : ''}
          </button>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); setExplorerOpen(true); }}>
            <FiHardDrive aria-hidden="true" /> Explorateur de fichiers
          </button>
          <div className="user-menu-theme">
            <div className="theme-segmented" role="group" aria-label="Thème">
              {THEME_OPTIONS.map(({ value, label, Icon }) => (
                <button
                  key={value}
                  type="button"
                  className="theme-segmented-btn"
                  aria-pressed={themePreference === value}
                  onClick={() => { applyTheme(value); setThemePreference(value); }}
                >
                  <Icon aria-hidden="true" /> {label}
                </button>
              ))}
            </div>
          </div>
          <button type="button" role="menuitem" onClick={async () => { setOpen(false); await auth.signOut(); }}>
            <FiLogOut aria-hidden="true" /> Se déconnecter
          </button>
        </div>
      )}
      <ExplorerConnectModal
        open={explorerOpen}
        userEmail={auth.user?.email || ''}
        onClose={() => setExplorerOpen(false)}
      />
    </div>
  );
}
