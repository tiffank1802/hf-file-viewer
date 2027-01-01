#!/usr/bin/env node
/**
 * Génère des notes de version structurées en français pour GitHub Releases.
 * Usage: node scripts/generate-release-notes.mjs <tag> [fromRef]
 */
import { execFileSync } from 'node:child_process';

const tag = process.argv[2] || 'v1.1.0';
const fromRef = process.argv[3] || '';
const repoUrl = 'https://github.com/tiffank1802/hf-file-viewer';
const today = new Date().toISOString().slice(0, 10);

function readCommits(range) {
  try {
    const args = ['log', '--no-merges', '--pretty=format:%h%x09%s', '-n', '40'];
    if (range) args.push(range);
    const out = execFileSync('git', args, { encoding: 'utf8' }).trim();
    if (!out) return [];
    return out
      .split('\n')
      .map((line) => {
        const [hash, ...rest] = line.split('\t');
        return { hash: hash.trim(), subject: rest.join('\t').trim() };
      })
      .filter((entry) => entry.subject);
  } catch {
    return [];
  }
}

const range = fromRef ? `${fromRef}..HEAD` : '';
const commits = readCommits(range);

const groups = {
  features: [],
  fixes: [],
  infra: [],
};

for (const commit of commits) {
  const s = commit.subject;
  const line = `- ${s} (\`${commit.hash}\`)`;
  if (/^feat(\(.+\))?:/i.test(s)) groups.features.push(line);
  else if (/^fix(\(.+\))?:/i.test(s)) groups.fixes.push(line);
  else groups.infra.push(line);
}

const lines = [
  `## ENISE Docs ${tag} (${today})`,
  '',
  'Bibliothèque documentaire Centrale Lyon ENISE — **Cloudflare Workers (D1 + R2)**, explorateur multi-OS, mode hors ligne et assistant IA structuré.',
  '',
  '### Points forts de cette version',
  '',
  '- **Intégration Explorateur de fichiers (WebDAV Overlay)** : montez la bibliothèque directement dans Finder (macOS), Explorateur Windows ou Nautilus (Linux) via `https://enise-docs.tiffank1802.workers.dev/dav/` avec authentification par App Token. Le bucket Hugging Face commun reste 100 % lecture seule ; vos modifications et suppressions sont isolées dans votre compte (Cloudflare D1 + R2).',
  '- **Expériences Multi-OS commutables à chaud** : basculez instantanément entre **macOS Finder**, **Windows 11 File Explorer** et **Linux GNOME Files (Nautilus)** depuis le ruban de l’explorateur (zéro duplication logique via `data-explorer-os`).',
  '- **Mode Hors Ligne (type Google Drive)** : enregistrement local borné (100 Mo/fichier, alerte quota 80 %, purge automatique des copies fantômes), lecture hors ligne des PDF/images/médias/textes dans `PreviewModal` et **Actions rapides Finder macOS** téléchargeables (clic droit hors ligne, 0 €).',
  '- **Assistant IA structuré (type NotebookLM) & Graphes Mermaid** : tableaux GFM, callouts GitHub (`NOTE`, `TIP`, `IMPORTANT`, `WARNING`, `CAUTION`), blocs de code avec copie, résumés structurés avec galerie lazy-loadée de figures/tableaux, et **graphes Mermaid interactifs** (lazy-loadés, `securityLevel: strict`, fallback streaming, lightbox plein écran pan + zoom souris/tactile).',
  '- **Mises à jour automatiques signées (Tauri Updater)** : les applications desktop vérifient et téléchargent les mises à jour signées Minisign en arrière-plan ; un simple redémarrage suffit, sans réinstallation.',
  '',
  '### Téléchargements',
  '',
  '| Plateforme | Fichier |',
  '| :--- | :--- |',
  `| macOS (Apple Silicon & Intel) | [ENISE-Docs-macos-universal.dmg](${repoUrl}/releases/download/${tag}/ENISE-Docs-macos-universal.dmg) |`,
  `| Windows (Installeur NSIS) | [ENISE-Docs-windows-x64-setup.exe](${repoUrl}/releases/download/${tag}/ENISE-Docs-windows-x64-setup.exe) |`,
  `| Windows (MSI) | [ENISE-Docs-windows-x64.msi](${repoUrl}/releases/download/${tag}/ENISE-Docs-windows-x64.msi) |`,
  `| Linux (AppImage) | [ENISE-Docs-linux-x64.AppImage](${repoUrl}/releases/download/${tag}/ENISE-Docs-linux-x64.AppImage) |`,
  `| Linux (Debian/Ubuntu .deb) | [ENISE-Docs-linux-x64.deb](${repoUrl}/releases/download/${tag}/ENISE-Docs-linux-x64.deb) |`,
  `| Android (APK) | [ENISE-Docs-android-universal.apk](${repoUrl}/releases/download/${tag}/ENISE-Docs-android-universal.apk) |`,
  `| iOS (IPA non signé) | [ENISE-Docs-ios-unsigned.ipa](${repoUrl}/releases/download/${tag}/ENISE-Docs-ios-unsigned.ipa) |`,
  `| Empreintes & manifeste | [SHA256SUMS.txt](${repoUrl}/releases/download/${tag}/SHA256SUMS.txt) · [latest.json](${repoUrl}/releases/download/${tag}/latest.json) |`,
  '',
  '> **Mise à jour automatique** : si une version précédente signée est déjà installée, l’application télécharge uniquement la mise à jour signée et propose de redémarrer.',
  '',
];

if (groups.features.length) {
  lines.push('### Nouveautés (commits)', '', ...groups.features, '');
}
if (groups.fixes.length) {
  lines.push('### Correctifs', '', ...groups.fixes, '');
}
if (groups.infra.length) {
  lines.push('### Infrastructure & CI', '', ...groups.infra.slice(0, 15), '');
}

process.stdout.write(lines.join('\n'));
