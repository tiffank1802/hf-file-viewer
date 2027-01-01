import { useCallback, useEffect, useState } from 'react';
import { FiCheck, FiCopy, FiHardDrive, FiKey, FiTrash2, FiX } from 'react-icons/fi';

function formatDate(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
}

export default function ExplorerConnectModal({ open, userEmail, onClose }) {
  const [tokens, setTokens] = useState([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [label, setLabel] = useState('');
  const [newToken, setNewToken] = useState('');
  const [error, setError] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [copiedKey, setCopiedKey] = useState('');

  const davUrl = typeof window !== 'undefined' ? `${window.location.origin}/dav/` : '/dav/';

  const loadTokens = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/auth/dav-tokens', { credentials: 'include' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || 'Impossible de charger vos accès.');
        return;
      }
      setEnabled(data?.enabled !== false);
      if (data?.unprovisioned) {
        setError(data?.error || 'La table dav_tokens n’est pas encore provisionnée.');
      }
      setTokens(Array.isArray(data?.items) ? data.items : []);
    } catch {
      setError('Connexion au serveur impossible.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    setNewToken('');
    loadTokens();
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose?.();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, loadTokens, onClose]);

  if (!open) return null;

  const copyText = async (key, text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? '' : prev)), 2000);
    } catch {
      setError('Copie automatique refusée par le navigateur.');
    }
  };

  const handleCreate = async (event) => {
    event.preventDefault();
    setCreating(true);
    setError('');
    setNewToken('');
    try {
      const res = await fetch('/api/auth/dav-tokens', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: label.trim() || 'Explorateur de fichiers' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || 'Création du token impossible.');
        return;
      }
      setNewToken(data?.token || '');
      setLabel('');
      if (data?.item) setTokens((prev) => [data.item, ...prev]);
    } catch {
      setError('Connexion au serveur impossible.');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (id) => {
    setError('');
    try {
      const res = await fetch(`/api/auth/dav-tokens/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data?.error || 'Révocation impossible.');
        return;
      }
      setTokens((prev) => prev.filter((item) => item.id !== id));
    } catch {
      setError('Connexion au serveur impossible.');
    }
  };

  return (
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="explorer-connect-title"
        style={{ maxWidth: 560, width: '100%', padding: 24, maxHeight: '90vh', overflowY: 'auto' }}
        onClick={(event) => event.stopPropagation()}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <h2 id="explorer-connect-title" style={{ display: 'flex', alignItems: 'center', gap: 8, margin: 0, fontSize: 18 }}>
            <FiHardDrive aria-hidden="true" /> Connecter à l’explorateur de fichiers
          </h2>
          <button type="button" className="icon-btn" aria-label="Fermer" onClick={onClose}>
            <FiX aria-hidden="true" />
          </button>
        </div>

        <p style={{ marginTop: 0, opacity: 0.85, fontSize: 14 }}>
          Montez la bibliothèque ENISE Docs directement dans votre Finder, Explorateur Windows ou Nautilus sans rien stocker localement. Vos modifications restent privées dans votre compte.
        </p>

        <div style={{ marginBottom: 16 }}>
          <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4 }}>URL WebDAV</label>
          <div style={{ display: 'flex', gap: 8 }}>
            <input type="text" readOnly value={davUrl} style={{ flex: 1, fontFamily: 'monospace', fontSize: 13 }} />
            <button type="button" className="btn-secondary" onClick={() => copyText('url', davUrl)}>
              {copiedKey === 'url' ? <FiCheck aria-hidden="true" /> : <FiCopy aria-hidden="true" />} Copier
            </button>
          </div>
          {userEmail && (
            <p style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.75 }}>
              Nom d’utilisateur : <code>{userEmail}</code>
            </p>
          )}
        </div>

        {error && (
          <p role="alert" style={{ color: 'var(--danger, #c62828)', fontSize: 13, marginBottom: 12 }}>
            {error}
          </p>
        )}

        {!enabled ? (
          <p style={{ fontSize: 13, opacity: 0.8 }}>
            L’accès WebDAV n’est pas encore activé sur ce serveur.
          </p>
        ) : (
          <>
            <form onSubmit={handleCreate} style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
              <input
                type="text"
                placeholder="Nom de l’appareil (ex. MacBook Finder)"
                value={label}
                maxLength={80}
                onChange={(event) => setLabel(event.target.value)}
                style={{ flex: 1 }}
              />
              <button type="submit" className="btn-primary" disabled={creating}>
                <FiKey aria-hidden="true" /> {creating ? 'Création…' : 'Générer un token'}
              </button>
            </form>

            {newToken && (
              <div
                style={{
                  padding: 12,
                  borderRadius: 8,
                  border: '1px solid var(--accent, #005745)',
                  marginBottom: 16,
                  fontSize: 13,
                }}
              >
                <p style={{ margin: '0 0 8px', fontWeight: 600 }}>
                  Copiez ce mot de passe d’application maintenant — il ne sera plus affiché :
                </p>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input type="text" readOnly value={newToken} style={{ flex: 1, fontFamily: 'monospace', fontSize: 12 }} />
                  <button type="button" className="btn-secondary" onClick={() => copyText('token', newToken)}>
                    {copiedKey === 'token' ? <FiCheck aria-hidden="true" /> : <FiCopy aria-hidden="true" />} Copier
                  </button>
                </div>
              </div>
            )}

            <div style={{ marginBottom: 16 }}>
              <h3 style={{ fontSize: 14, margin: '0 0 8px' }}>Accès actifs</h3>
              {loading ? (
                <p style={{ fontSize: 13, opacity: 0.7 }}>Chargement…</p>
              ) : tokens.length === 0 ? (
                <p style={{ fontSize: 13, opacity: 0.7 }}>Aucun token généré pour le moment.</p>
              ) : (
                <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 8 }}>
                  {tokens.map((item) => (
                    <li
                      key={item.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '8px 10px',
                        borderRadius: 8,
                        border: '1px solid var(--border, rgba(128,128,128,0.25))',
                        fontSize: 13,
                      }}
                    >
                      <div>
                        <strong>{item.label || 'Explorateur de fichiers'}</strong>
                        <div style={{ fontSize: 11, opacity: 0.7 }}>
                          Créé le {formatDate(item.createdAt)}
                          {item.lastUsedAt ? ` · Utilisé le ${formatDate(item.lastUsedAt)}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="icon-btn"
                        title="Révoquer ce token"
                        aria-label={`Révoquer ${item.label || 'ce token'}`}
                        onClick={() => handleRevoke(item.id)}
                      >
                        <FiTrash2 aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}

        <details style={{ fontSize: 13, opacity: 0.9 }}>
          <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Instructions de connexion par système</summary>
          <ul style={{ paddingLeft: 18, marginTop: 8, lineHeight: 1.5 }}>
            <li>
              <strong>macOS (Finder)</strong> : <code>Cmd + K</code> → collez <code>{davUrl}</code> → saisissez votre email et votre token.
              <div style={{ marginTop: 6 }}>
                <a href="/downloads/install-enise-finder-actions.command" download className="btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, textDecoration: 'none' }}>
                  Installer les Actions rapides Finder (clic droit hors ligne)
                </a>
              </div>
            </li>
            <li><strong>Windows (Explorateur)</strong> : « Ce PC » → « Connecter un lecteur réseau » → collez <code>{davUrl}</code> → identifiants email + token.</li>
            <li><strong>Linux (Nautilus / Dolphin)</strong> : « Autres emplacements » → <code>{davUrl.replace(/^https:/, 'davs:').replace(/^http:/, 'dav:')}</code>.</li>
          </ul>
        </details>
      </div>
    </div>
  );
}
