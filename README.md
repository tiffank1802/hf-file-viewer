Ouvrir ENISE Docs → https://enise-docs.tiffank1802.workers.dev/ · Présentation → https://sites.google.com/view/enise-cmr/accueil

# ENISE Docs

Bibliothèque étudiante moderne pour les ressources de **Centrale Lyon ENISE**, avec un lien visuel vers l’**ENSPY** et le Cameroun. Les fichiers restent dans le bucket public Hugging Face [`ktongue/ENISE-SITE`](https://huggingface.co/buckets/ktongue/ENISE-SITE) ; Cloudflare sert le frontend et réduit les appels à Hugging Face grâce à son cache Edge.

## Ce qui est inclus

- frontend React responsive, accessible et en français ;
- identité blanche « liquid glass », verte, rouge et jaune ;
- icônes React (`react-icons`) et logos locaux optimisés ;
- explorateur inspiré du Finder : dossiers bleus, vues Icônes/Liste/Colonnes/Galerie, onglets, fil d’Ariane, tri et regroupement ;
- recherche locale dans le catalogue (dossier, type, date, taille et tag), récents et dossiers intelligents ;
- aperçu PDF, image, audio, vidéo, texte et **visionneuse Office hybride** : rendu local (`.docx`, `.xlsx`/`.xls`, texte `.pptx`) et **Viewer Office Web** (`.doc`, `.docx`, `.xls`, `.xlsx`, `.ppt`, `.pptx`, `.odt`, `.ods`, `.odp`, ≤ 10 Mo) ; la conversion PDF à la demande est désactivée sauf service distinct explicitement configuré ;
- raccourcis **Microsoft OneNote** (`.url`) affichés avec leur cible ouvrable, blocs-notes `.one` disponibles au téléchargement ;
- aperçu 3D hybride : **Autodesk APS** (Model Derivative), plugin iframe **ShareCAD** et, uniquement si une URL distincte est configurée, conversion GLB ; `ktongue/Rupture` n'est plus un convertisseur 3D ;
- téléchargement, partage et favoris de fichiers ou dossiers synchronisés avec le compte ;
- assistant bibliothèque : il retrouve un document, l’ouvre, le résume, et sait croiser plusieurs annales pour répondre à « comment se structure l’examen d’économie ? ». La rédaction reste côté serveur Go ; sans clé, les cartes de documents sont quand même proposées ;
- **cartes d’espaces construites depuis le bucket** : l’index (`/api/index`) donne l’arborescence et les effectifs, l’en-tête du bucket (`/api/tree` racine) fait foi pour le premier niveau. Un dossier ajouté dans Hugging Face apparaît donc en quelques minutes — **même s’il est encore vide** — avec un badge « Nouveau » et une entrée « Autres dossiers » dans la barre latérale ;
- effectifs par dossier calculés **une seule fois à l’indexation** et stockés dans le JSON d’index ;
- Worker Cloudflare servant à la fois les assets statiques et l’API proxy ;
- Cache API configuré pour les arbres, l’index et les fichiers raisonnablement petits ;
- mode aperçu local si l’API n’est pas joignable pendant le développement ;
- CSP, en-têtes de sécurité, validation des chemins et secret HF uniquement côté serveur.

## Explorer comme dans le Finder

- **Tags :** clic droit sur un fichier ou un dossier → **Ajouter ou modifier les tags…**. Les tags personnalisés sont réutilisables dans la barre latérale, la recherche et le regroupement ; ils restent sur l’appareil, séparés par compte.
- **Aperçus Office :** le volet Finder affiche les documents Word modernes et les feuilles Excel localement, et extrait le texte des diapositives PowerPoint. Le rendu PDF est proposé si la conversion LibreOffice est configurée ; dans ce volet, le service Microsoft n’est ouvert que sur demande.
- **Étudier un PDF :** depuis le volet, **Annoter et interroger le PDF** ouvre directement le lecteur existant. Voir la [proposition de parcours inspiré d’alphaXiv](docs/PARCOURS_LECTURE_ALPHAXIV.md).

- **Ordinateur :** sélectionnez au clic, ouvrez au double-clic ou avec `Entrée`, et utilisez `Espace` pour Coup d’œil sur un fichier. `Maj` étend la sélection, `⌘` / `Ctrl` ajoute ou retire un élément. Le menu `…`, le clic droit ou `Maj+F10` donne accès aux actions et à « Lire les informations ».
- **Mobile :** un tap ouvre un élément ; avec le volet de prévisualisation ou la galerie, touchez un élément puis **Ouvrir**. Les colonnes affichent un niveau à la fois.
- **Présentation :** ouvrez **Options de présentation** pour régler le tri, le regroupement, les tailles, les colonnes de liste, les vignettes, le fond de la grille et les barres visibles. Activez **Afficher la prévisualisation** (aussi accessible via l’icône œil) pour lire un extrait ou voir l’aperçu d’un élément sélectionné. Les réglages restent sur cet appareil, globalement ou par dossier ; les onglets gardent leur dossier, leur sélection et leur défilement pendant la session. Précédent/Suivant suit l’historique de navigation, y compris les changements d’onglet.
- **Organisation :** ajoutez des tags depuis « Lire les informations » et enregistrez les recherches filtrées comme dossiers intelligents. Récents, tags, recherches et ordre des dossiers favoris sont propres à l’utilisateur sur cet appareil. Les favoris eux-mêmes sont rattachés au compte.

Le catalogue reste en lecture seule : ces actions ne déplacent, ne dupliquent et ne suppriment aucun fichier Hugging Face. Voir le [plan de l’explorateur](docs/FINDER_EXPLORER_PLAN.md) pour les étapes suivantes et la validation, et l’[étude du lecteur PDF annotable](docs/PDF_ANNOTATION_FEASIBILITY.md) pour la comparaison des SDK.

## Architecture

```text
Navigateur
   │
   ├── assets HTML/CSS/JS ───── Cloudflare Workers Assets / CDN
   │
   └── /api/* ───────────────── Cloudflare Worker
                                  │
                                  ├── Cache API du datacenter (HIT)
                                  │      └── réponse immédiate
                                  │
                                  ├── Workers KV optionnel (KV-HIT)
                                  │      └── métadonnées partagées entre régions
                                  │
                                  └── Cache MISS
                                         └── API / bucket Hugging Face
```

Le frontend et le Worker sont sur **le même domaine**. Le navigateur n’appelle donc jamais Hugging Face avec une clé secrète et il n’y a pas de problème CORS à gérer.

### Prétraitement documentaire automatisé

Le Space Docker existant [`ktongue/Rupture`](https://huggingface.co/spaces/ktongue/Rupture) est désormais entièrement réservé à Docling :

```text
ktongue/ENISE-SITE
        │ scan au démarrage + passages périodiques
        ▼
ktongue/Rupture (Docling, traitement séquentiel et reprenable)
        │ manifest publié en dernier
        ▼
ktongue/ENISE-SITE-DERIVED
  └── reader/v1/{catalog.json,status.json,documents/...}
```

Les documents sont convertis **avant** consultation. Une signature de l'objet source et `PIPELINE_VERSION` rendent le traitement idempotent ; un catalogue durable reprend après mise en veille ou interruption. Les visiteurs ne déclenchent aucune conversion. Le Space ne contient plus LibreOffice, FreeCAD, SolidWorks ni les anciennes routes de conversion. Voir [`space-huggingface/README.md`](./space-huggingface/README.md) pour les artefacts et [`scripts/README_DEPLOYMENT.md`](./scripts/README_DEPLOYMENT.md) pour le remplacement atomique du Space.

> Un Space gratuit dort lorsqu'il n'est pas utilisé : sa boucle périodique ne constitue pas un cron permanent. Le scan au démarrage reprend automatiquement le travail ; un endpoint administratif protégé permet aussi de réveiller explicitement un passage.

### Où se trouve chaque cache ?

| Contenu | Cache navigateur | Cache Cloudflare | Origine |
|---|---:|---:|---|
| Assets versionnés | 1 an | CDN Cloudflare | bundle Vite |
| Dossier `/api/tree` | 2 min | Cache API, servi aussitôt, relu après 5 min | API Hugging Face |
| Index `/api/index` | 2 min | Cache API, servi aussitôt, relu après 10 min | API Hugging Face |
| Comptage `/api/counts` | 2 min | idem index (JSON partagé) | JSON d’index (aucun appel HF) |
| Fichier `/api/file` | 1 h | Cache API, 7 j | bucket Hugging Face |
| PDF Office `/api/office/pdf` | 1 h | Cache API, 7 j | service optionnel distinct (désactivé par défaut) |
| GLB 3D `/api/model3d/glb` | 1 h | Cache API, 7 j | service optionnel distinct (désactivé par défaut) |
| Aperçu lien `/api/link/preview` | 1 h | Cache API, 24 h | page cible |

Les fichiers ne sont ajoutés au Cache API que si une réponse complète possède une taille connue inférieure ou égale à **25 Mio**. Les requêtes `Range` et les fichiers plus grands sont transmis sans mise en cache par le Worker (`BYPASS-RANGE` ou `BYPASS-SIZE`) ; le CDN de Hugging Face peut néanmoins les optimiser.

> Le **Cache API est un cache temporaire propre au datacenter Cloudflare qui reçoit la requête**. Ce n’est ni une base globale durable, ni Workers KV. Un premier visiteur dans une autre région peut donc provoquer un nouveau MISS. Le site fonctionne ainsi sans aucune base. Une couche Workers KV facultative peut cependant partager les métadonnées entre régions (voir plus bas) ; les fichiers binaires restent dans le Cache API/Hugging Face.

## Démarrage local

Prérequis : Node.js 20.19 ou plus récent, et Go 1.22+ si l’on veut le backend rapide décrit ci-dessous.

```bash
npm install
npm run dev
```

`npm run dev` lance le **backend Go** (`127.0.0.1:8788`) et Vite sur `http://localhost:3000`. Vite proxifie `/api` vers Go : le navigateur reste sur la même origine. Si Go n’est pas installé, le script le signale et le frontend retombe sur les données d’aperçu.

Le détail (cache mémoire, dossiers servis depuis l’index, déploiement d’un seul binaire) est dans [`backend/README.md`](./backend/README.md).

Pour tester le frontend **et** le Worker Cloudflare **avec les fonctions 3D**, créer d’abord les secrets locaux (jamais versionnés) :

```bash
cp .dev.vars.example .dev.vars
# renseigner APS_CLIENT_ID et APS_CLIENT_SECRET avant de lancer
npm run dev:worker
```

`scripts/check-dev-vars.mjs` affiche un avertissement clair si `.dev.vars` est absent ou encore aux valeurs d’exemple. Le site complet est alors disponible sur `http://localhost:8787`. Attention : pour la conversion 3D et le viewer Office, Autodesk / Microsoft doivent pouvoir joindre l’URL publique du site ; une adresse `localhost` ne convient pas depuis un autre service.

## Déploiement sur Cloudflare

Cette configuration utilise **Cloudflare Workers + Static Assets**, ce qui permet un seul déploiement et un seul domaine pour le site et l’API.

1. Se connecter une première fois :

   ```bash
   npx wrangler login
   ```

2. Vérifier le projet :

   ```bash
   npm run check
   npx wrangler deploy --dry-run
   ```

3. Déployer :

   ```bash
   npm run deploy
   ```

Wrangler construit `dist/`, crée ou met à jour le Worker `enise-docs`, téléverse les assets et affiche l’URL `*.workers.dev`. Un domaine personnalisé peut ensuite être ajouté dans **Workers & Pages → enise-docs → Settings → Domains & Routes**.

### Builds GitHub et mise à jour côté utilisateur

Le workflow [ENISE Docs Build](./.github/workflows/enise-build.yml) valide et archive le web et le binaire Go Linux x64. Après validation, le job **Deploy Cloudflare Workers** déploie l’archive web exacte sur `enise-docs` depuis `master` et la branche Arena de cette livraison. GitHub Actions doit disposer de `CLOUDFLARE_API_TOKEN` (jeton autorisé à modifier ce Worker et ses assets) et `CLOUDFLARE_ACCOUNT_ID` (secret ou variable). Si le domaine de production diffère de l’URL `workers.dev`, renseigner `CLOUDFLARE_PRODUCTION_URL`. Le job vérifie l’accueil, `/api/health` et l’identifiant du build dans `/version.json`, servi avec `Cache-Control: no-store`. Il ne redéploie ni Go sur Cloud Run, ni le Space Hugging Face.

- **Web / raccourci navigateur :** « Mettre à jour » actualise la page ; « Plus tard » ne recharge rien. Fermer puis rouvrir en ligne charge la dernière version déployée sans installateur. Les ressources Vite dont le contenu ne change pas restent en cache. Ne pas imposer une règle CDN « Cache Everything » sur le HTML ni `/version.json`.
- **Tauri :** macOS, Windows et Linux AppImage utilisent le [plugin Updater Tauri](https://v2.tauri.app/plugin/updater/) lorsque le build embarque la clé publique et qu’un `latest.json` signé par artefact est publié. L’application vérifie régulièrement le canal stable et télécharge automatiquement le paquet signé en arrière-plan. Choisissez **Appliquer la mise à jour** pour laisser l’application installer le paquet, sans passer par GitHub ni manipuler un installateur ; elle n’interrompt pas une lecture en cours. Il ne s’agit pas d’un téléchargement différentiel. Pour Linux `.deb` et pour les builds sans updater signé, l’alerte ouvre la page des versions. Les versions qui n’embarquent pas la clé de mise à jour, dont les préversions non signées déjà distribuées, nécessitent une première installation manuelle d’une version stable signée.
- **Mobile :** l’alerte ouvre les versions GitHub ; elle n’installe rien. Un APK doit conserver la clé de distribution d’origine pour remplacer un APK existant. Sur iOS, une distribution installable requiert signature et provisioning Apple, par exemple via TestFlight.

Dans l’application native, le bouton **Mises à jour** vérifie immédiatement la version installée et signale une erreur réseau ou l’absence d’offre. Les préversions identifiées à la compilation suivent le canal `vX.Y.Z-test.N` et ouvrent la page de téléchargement de la version proposée. Une installation stable ignore les préversions. La mise à jour intégrée reste réservée aux paquets desktop signés ; elle n’est pas utilisée pour les APK de test, l’IPA non signé ni les paquets Linux `.deb`.

Pour essayer le parcours sans clé ni installateur, lancez `npm run demo:updater` et ouvrez `http://localhost:4175`. L’aperçu utilise le véritable bandeau de mise à jour avec des réponses Tauri simulées : l’offre `1.2.0`, le téléchargement et l’installation sont fictifs.

Sur macOS, la barre de menus native expose **Fichier**, **Édition**, **Présentation**, **Aller** et les mises à jour dans **ENISE Docs**. Le clic droit (Linux, Windows et macOS) distingue les actions d’un fichier/dossier et celles de l’espace vide. Dans un dossier, le ruban sépare les modes d’affichage, le classement et la présentation.

Les réglages de production sont dans [`wrangler.jsonc`](./wrangler.jsonc) :

```jsonc
"vars": {
  "HF_BUCKET_ID": "ktongue/ENISE-SITE",
  "TREE_CACHE_TTL": "300",
  "INDEX_CACHE_TTL": "600",
  "FILE_CACHE_TTL": "604800",
  "KV_CACHE_TTL": "86400",
  "MAX_CACHEABLE_FILE_BYTES": "26214400"
}
```

Ces deux premiers TTL ne sont pas des délais d’expiration mais des **seuils de fraîcheur** : passés 5 min (arborescence) ou 10 min (index), le document est encore servi immédiatement au visiteur et le Worker relit le bucket en arrière-plan. Un dossier ajouté dans Hugging Face apparaît donc en quelques minutes, sans redéploiement.

### Héberger l’API Go sur Firebase (Cloud Run)

Le site reste sur Cloudflare Workers ; seule l’API Go (assistant, compte étudiant) tourne sur **Cloud Run**, dans le projet Firebase. Le Worker appelle directement l’URL `*.run.app` (`GO_API_ORIGIN`) : passer par Firebase Hosting couperait les réponses de l’assistant à 60 secondes.

**Prérequis, une seule fois :**

1. Identifier le vrai projet Google Cloud, vérifier la facturation, les quotas et les droits ; prévoir une alerte de budget. Les coûts dépendent de l'usage et de la configuration.
2. Installer le [Google Cloud SDK](https://cloud.google.com/sdk/docs/install), puis `gcloud auth login`.
3. Renseigner au moins un moteur dans `.dev.vars` (`CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`, ou une clé OpenRouter / NVIDIA / OpenCode).

**Avant déploiement :** suivre le [guide de déploiement](docs/DEPLOY_PDF_UNIFIED.md), sauvegarder la configuration et vérifier un staging isolé. Une simulation avec `--dry-run` ne déploie rien. Le déploiement réel exige `--apply` et un projet explicite ; il active les API Google, construit l’image, publie un service public et peut remplacer des variables ou modifier `wrangler.jsonc`. Le Worker doit être revu et déployé séparément.

Seules les clés utiles de `.dev.vars` sont transmises au service (moteurs de rédaction, modèles, Appwrite) ; `CHAT_TRUST_PROXY=1`, le bucket source et `HF_DERIVED_BUCKET_ID=ktongue/ENISE-SITE-DERIVED` sont fixés d’office. `HF_TOKEN` n’est envoyé qu’avec `--with-hf-token` (bucket privé). Autres options : `--region`, `--service`, `--no-origin`, `--dry-run` (affiche la commande `gcloud` sans rien déployer). Pour une simulation uniquement, le projet peut aussi venir de `GOOGLE_CLOUD_PROJECT` ou du `.firebaserc` (`firebase use --add`).

> Cloud Run s’arrête quand personne ne l’utilise ; une instance Go redémarre en une à deux secondes, et le cache repart à vide (l’index se recharge depuis Hugging Face).
>
> Alternatives : [`render.yaml`](./render.yaml) (Render, gratuit, mais réveil de 30 à 60 s) ; `npm run deploy:api` (Space Docker Hugging Face, réservé aux comptes PRO). Pour une URL déjà en ligne : `npm run api:origin -- https://…` écrit seulement `GO_API_ORIGIN`.

### Le Worker sert le site, Go ne sert que l’API

C’est la configuration à privilégier dès qu’un moteur d’assistant est configuré : le Worker (assets + proxy `/api/*`) reste chez Cloudflare, le binaire Go tourne où tu veux. Le navigateur ne voit qu’une seule origine.

1. **Construire et lancer l’API** sur la machine qui l’héberge :

   ```bash
   npm ci
   cd backend && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ../enise-api ./cmd/enise-api && cd ..
   ./enise-api                 # écoute 0.0.0.0:8788
   ```

   Ou, sans compiler, avec Node :

   ```bash
   npm run start:api           # API seule, écoute 0.0.0.0:8788
   ```

   Ne **pas** définir `STATIC_DIR` ici : les assets sont servis par le Worker.

2. **Exposer l’API en HTTPS**. Derrière un domaine, avec Caddy :

   ```caddyfile
   api.exemple.fr {
     reverse_proxy 127.0.0.1:8788
   }
   ```

   Sans serveur, depuis ta machine (pratique pour tester) :

   ```bash
   cloudflared tunnel --url http://localhost:8788
   # → https://xxxx.trycloudflare.com
   ```

3. **Brancher le Worker** sur cette origine :

   ```jsonc
   // wrangler.jsonc
   "vars": { "GO_API_ORIGIN": "https://api.exemple.fr" }
   ```

   puis :

   ```bash
   npm run deploy
   ```

4. **Faire confiance à Cloudflare côté Go** — sans ça, toutes les questions semblent venir de la même IP et la limite de 30 questions/minute s’applique au site entier au lieu de chaque étudiant :

   ```bash
   CHAT_TRUST_PROXY=1          # dans le .dev.vars du serveur Go
   ```

5. **Vérifier** :

   ```bash
   curl -s https://api.exemple.fr/api/health
   curl -sI https://TON-SITE/api/chat/status | grep -i x-backend   # X-Backend: go
   curl -s https://TON-SITE/api/chat/status | python3 -m json.tool
   ```

   Sans `GO_API_ORIGIN`, `/api/chat` répond 501 et le bouton Assistant reste inerte. L’URL ne doit jamais pointer vers le Worker lui-même.

### Couche Workers KV facultative

Le déploiement par défaut n’exige aucune ressource KV. Pour éviter qu’un nouveau datacenter Cloudflare rappelle Hugging Face lors de son premier MISS, il est possible d’activer un cache global de **métadonnées uniquement** :

```bash
npx wrangler kv namespace create METADATA_KV
```

Reporter l’identifiant renvoyé dans `wrangler.jsonc` :

```jsonc
"kv_namespaces": [
  { "binding": "METADATA_KV", "id": "IDENTIFIANT_RENVOYE_PAR_WRANGLER" }
]
```

Puis redéployer avec `npm run deploy`. Le Worker détecte automatiquement `env.METADATA_KV` et utilise la hiérarchie **Cache API → Workers KV → Hugging Face**. Les entrées KV expirent après 24 h (`KV_CACHE_TTL`) afin de rester cohérentes avec le bucket. Cette option consomme les quotas de lectures/écritures KV ; elle n’est utile que si le trafic provient de nombreuses régions.

## Aperçu des documents Office (visionneuse hybride)

La modale d’aperçu propose jusqu’à **3 modes** (sélecteur en haut, préférence mémorisée dans le navigateur), tous gratuits et open source côté rendu :

| Mode | Formats | Technologie | Fidélité | Contrainte |
|---|---|---|---|---|
| **Aperçu local** | `.docx`/`.docm`, `.xlsx`/`.xls`/`.xlsm` | `docx-preview`, `xlsx` (SheetJS CE) + grille maison | bonne | ≤ 15 Mo, ≤ 50 000 cellules |
| **Texte local** | `.pptx`/`.pptm` | `jszip` (extraction du texte par diapo) | texte seul | ≤ 15 Mo |
| **PDF** | formats Office | service distinct optionnel | très bonne | désactivé par défaut ; ne pas utiliser `ktongue/Rupture` |
| **Microsoft** | `doc`, `docx`, `xls`, `xlsx`, `ppt`, `pptx`, `odt`, `ods`, `odp`, … | Viewer Office Web (`view.officeapps.live.com`) | maximale | site public, ≤ 10 Mo |

- Les librairies locales sont chargées en `import()` dynamique : le bundle initial n’augmente pas, aucun CDN externe n’est utilisé (aucune modification CSP requise).
- Le classeur local offre onglets de feuilles, pagination et **export CSV** de la feuille active.
- Le mode Microsoft nécessite toujours une URL publique : en développement `localhost`, utiliser l’**Aperçu local** ou l’URL publique exposée par l’environnement (`npm run dev:worker`).
- Les bases `.odb` (LibreOffice Base) affichent leur **structure lue localement** (tables, requêtes, formulaires, états + moteur source) : aucun service web ne sait afficher une base de données, les données restent consultables après téléchargement dans LibreOffice Base.

### Conversion PDF à la demande (compatibilité optionnelle)

`OFFICE_CONVERT_URL` est vide par défaut. Le Space de ce dépôt n'expose plus LibreOffice : il préconvertit le corpus avec Docling et publie les artefacts dans le bucket dérivé. Les aperçus locaux et Microsoft restent disponibles sans service.

Les routes historiques `/api/office/status` et `/api/office/pdf` sont conservées pour brancher, si nécessaire, **un service Office distinct** :

```bash
# wrangler.jsonc ou .dev.vars — ne pas utiliser ktongue/Rupture
OFFICE_CONVERT_URL="https://<service-office-distinct>.example"
```

Sans cette variable, le mode PDF serveur est masqué. Cette compatibilité ne doit pas servir de chemin normal : les documents connus doivent être préparés par le pipeline batch.

### Raccourcis `.url` (dont liens OneNote)

Les raccourcis Windows `.url` s’ouvrent dans une **carte de lien enrichie** : le fichier est parsé localement (URL, icône, section `[InternetShortcut]`), la cible est qualifiée par un badge (**OneNote en ligne**, **Lien OneNote**, **Page web**, **Fichier local**…), puis les cibles http(s) sont enrichies via `GET /api/link/preview?url=...` (titre, description, image Open Graph, mise en cache 24 h). Boutons **Ouvrir la ressource**, **Copier** et téléchargement du `.url`. Tout échec d’enrichissement dégrade vers une carte simple : l’accès au lien n’est jamais bloqué. Les hôtes internes (localhost, IP privées…) sont refusés côté Worker ; la CSP autorise les images `https:` distantes pour les visuels Open Graph.

> **Liens OneNote privés** : un lien exigeant une connexion Microsoft ne peut être visualisé que par son propriétaire — aucun aperçu n’est possible pour les autres visiteurs. Quand l’aperçu détecte une redirection vers le login Microsoft, la carte affiche un encadré « Contenu privé » avec la marche à suivre : partage « Toute personne disposant du lien peut afficher » depuis OneDrive/OneNote, ou export des pages en PDF/Word (OneNote → Fichier → Exporter) déposé dans le bucket — formats déjà visualisables comme les autres documents MS. Le partage « Anyone » peut être automatisé en masse via Microsoft Graph : voir `scripts/share-onenote-links.py` et `scripts/README_SHARE_ONENOTE.md`.

### Blocs-notes Microsoft OneNote

- Les blocs-notes `.one` / `.onenote` ne disposent pas de visionneuse embarquée dans le navigateur : la modale propose leur téléchargement pour les ouvrir dans Microsoft OneNote.

Ce viewer remplace l’ancienne intégration ONLYOFFICE : aucun document server externe n’est plus nécessaire et aucun secret n’est exposé.

## Visualisation 3D (Aperçu Web + Autodesk APS + ShareCAD)

Les fichiers modèles (`.dwg`, `.dxf`, `.dwf`, `.rvt`, `.rfa`, `.ifc`, `.ipt`, `.iam`, `.sldprt`, `.sldasm`, `.stp`, `.step`, `.igs`, `.iges`, `.obj`, `.stl`, `.sat`, `.x_t`, `.x_b`, `.3ds`, `.fbx`, `.dae`, `.skp`, …) sont ouverts dans la modale d’aperçu avec rotation, zoom et panoramique à la souris. Les modes disponibles (onglets, préférence mémorisée) sont :

- **Aperçu Web** (compatibilité, désactivé par défaut) : les formats `.step`, `.stp`, `.iges`, `.igs`, `.stl` et `.obj` peuvent être convertis en GLB par un service 3D distinct puis affichés en WebGL (three.js). Le Space `ktongue/Rupture` ne remplit plus ce rôle.
- **Export SolidWorks → STEP** (nouveau, configuration HOOPS requise) : pour `.sldprt` et `.sldasm`, le bouton « Exporter STEP » appelle le service HOOPS Converter, écrit le résultat sous `derived/step/` dans le bucket et conserve un manifest SHA-256. Le fichier source original n’est jamais écrasé.
- **Autodesk** (fidélité maximale, configuration requise) : tous les formats via APS / Model Derivative.
- **ShareCAD** (tiers gratuit, sans conversion) : `.dwg`, `.dxf`, `.dwf`, `.step`, `.iges`, `.stl`, `.sldprt`, `.sat`, `.x_t`, `.x_b` affichés via le plugin iframe `iframe.sharecad.org`, sans compte ni conversion. Le fichier est téléchargé et stocké sur les serveurs ShareCAD (limite 50 Mo) : chargement sur clic explicite uniquement, à réserver aux documents non confidentiels.

Les formats sans conversion GLB ni support ShareCAD (`.rvt`, `.ifc`, `.catpart`, assemblages, …) n’affichent que l’onglet Autodesk ; si Autodesk APS n’est pas configuré, la modale conserve l’écran de téléchargement actuel.

### Aperçu Web via un service 3D distinct (mode « Web »)

Les routes historiques restent disponibles pour un convertisseur GLB séparé :

```text
Navigateur
   ├── GET /api/model3d/status        -> service distinct configuré ou non
   ├── GET /api/model3d/glb?path=...  -> Worker : HF → service 3D → GLB caché
   └── three.js -> modèle interactif
```

Aucune URL n'est configurée par défaut. `ktongue/Rupture` est réservé au batch Docling et ne doit pas être renseigné ici :

```bash
# wrangler.jsonc ou .dev.vars, seulement avec un autre service
MODEL3D_CONVERT_URL="https://<service-3d-distinct>.example"
```

Les fichiers de plus de 25 Mo sont refusés (`MAX_MODEL3D_BYTES`) et les GLB sont mis en cache 7 jours (`MODEL3D_CACHE_TTL`). Autodesk APS et ShareCAD restent les solutions 3D intégrées lorsque cette variable est vide.

### Export SolidWorks vers STEP et enregistrement dans le bucket

Le Worker expose un déclenchement explicite :

```text
GET  /api/solidworks/status
POST /api/solidworks/step?path=GM/piece.sldprt
```

Le Worker télécharge le source depuis Hugging Face, calcule son SHA-256, puis
appelle le service privé configuré par `SOLIDWORKS_CONVERT_URL`. Ce service
exécute **HOOPS Converter** et écrit le `.step` ainsi qu’un manifest sous
`derived/step/`. Un résultat dont l’empreinte source et les empreintes des
références d’assemblage sont identiques est réutilisé sans nouvelle conversion ;
`force=1` régénère le fichier.

Configuration Worker :

```bash
# wrangler.jsonc / .dev.vars
SOLIDWORKS_CONVERT_URL="https://<service-hoops>.hf.space"
MAX_SOLIDWORKS_BYTES="104857600"
MAX_SOLIDWORKS_DEPENDENCY_FILES="64"
MAX_SOLIDWORKS_BUNDLE_BYTES="262144000"

# secret partagé uniquement avec le service HOOPS
npx wrangler secret put SOLIDWORKS_CONVERTER_TOKEN
```

Le service HOOPS doit rester distinct de `ktongue/Rupture`. Il reçoit
`HOOPS_CONVERTER_PATH`, `HOOPS_LICENSE_FILE` ou `HOOPS_LICENSE_KEY`,
`HF_BUCKET_ID`, `HF_TOKEN` avec permission d’écriture et
`SOLIDWORKS_CONVERTER_TOKEN`. Le package propriétaire HOOPS n’est pas inclus
dans Git et doit être ajouté à une image privée autorisée.

L’interface conserve Autodesk comme fallback. Pour un `.sldasm`, le Worker
transfère automatiquement les `.sldprt` et sous-assemblages présents dans le
même dossier ou ses sous-dossiers, avec leurs chemins relatifs. Le transfert
est limité à 64 dépendances et 250 Mo par défaut (`MAX_SOLIDWORKS_*`) ; les
références externes à ce périmètre doivent être regroupées dans le bucket ou
l’assemblage peut rester incomplet. Le STEP ne conserve pas l’historique
paramétrique SolidWorks.

### Conversion locale avant déploiement

Pour convertir avec HOOPS sur une machine locale puis envoyer les résultats au
bucket, utiliser [`scripts/convert-solidworks-local.py`](scripts/convert-solidworks-local.py)
et sa documentation ([`scripts/README_SOLIDWORKS_LOCAL.md`](scripts/README_SOLIDWORKS_LOCAL.md)).
Le mode `--output-mode original` écrit `GM/piece.step` à côté de
`GM/piece.sldprt`; le Worker sait réutiliser ce STEP pré-calculé grâce à son
manifest. Le mode `derived` conserve la convention `derived/step/` du Worker.

### Visualisation 3D avec Autodesk APS (Forge)

Le Worker exécute le pipeline **APS / Model Derivative** :

```text
Navigateur
   ├── GET /api/aps/token          -> jeton public pour le Viewer
   ├── POST /api/aps/view          -> upload OSS + conversion SVF2 (si besoin)
   ├── GET /api/aps/status         -> suivi de la conversion
   └── Viewer Autodesk -> modèle 3D interactif
```

1. **Créer une application Autodesk Platform Services** avec les scopes :
   ```text
   bucket:create bucket:read data:read data:write viewables:read
   ```
2. **Configurer les secrets côté Worker** (jamais dans le frontend) :
   ```bash
   npx wrangler secret put APS_CLIENT_ID
   npx wrangler secret put APS_CLIENT_SECRET
   ```

   Pour le développement local, ajouter dans `.dev.vars` :

   ```bash
   APS_CLIENT_ID="..."
   APS_CLIENT_SECRET="..."
   APS_BUCKET_KEY=""            # optionnel : panier OSS préexistant
   ```

3. **Autoriser le domaine Autodesk dans la CSP statique** de `public/_headers` : le domaine `https://developer.api.autodesk.com` est déjà inclus dans `script-src`, `style-src`, `img-src`, `media-src`, `frame-src`, `connect-src`, `font-src` et `worker-src`. Si `public/_headers` est modifié, conserver ces domaines (ainsi que `https://iframe.sharecad.org` en `frame-src` pour l’onglet ShareCAD).

Le Worker crée automatiquement un panier OSS temporaire (`*.transient`) s’il n’en existe pas, téléverse le fichier depuis Hugging Face, puis lance une conversion vers **SVF2**. Les conversions sont mises en cache (Cache API + Workers KV éventuel) par fichier : un fichier déjà converti est réutilisé sans nouvel appel. Les paniers `transient` d’Autodesk peuvent expirer ; les conversions sont alors relancées automatiquement. Par défaut, les fichiers de plus de 100 Mo sont refusés (`MAX_APS_UPLOAD_BYTES`).

### Limites du convertisseur Autodesk et formats fiables

Autodesk **Model Derivative** ne prend pas en charge toutes les versions des formats natifs. Par exemple, un `.SLDPRT` créé avec une version de SolidWorks plus récente que celle supportée par le service produit l’erreur `The Version of the file ... is not supported`. Le site affiche alors un message explicite proposant le téléchargement.

Pour un aperçu 3D fiable, privilégier les formats d’échange largement supportés :

| Format | Recommandation |
|---|---|
| `.step` / `.stp` | ✅ très fiable |
| `.iges` / `.igs` | ✅ très fiable |
| `.obj` | ✅ très fiable |
| `.stl` | ✅ très fiable (sans couleurs) |
| `.dwg` / `.dxf` | ✅ généralement fiable |
| `.rvt` / `.ifc` | ✅ pour le BIM |
| `.ipt` / `.sldprt` / `.sldasm` | ⚠️ version du logiciel à compatibilité limitée |

S’il s’agit d’un fichier SolidWorks récent non supporté, l’exporter en **STEP** (ou OBJ/STL) puis le ré-ajouter au bucket permet de le visualiser.

> Le Viewer Autodesk télécharge ses assets depuis `https://developer.api.autodesk.com` ; le token complet n’est jamais partagé avec le navigateur, seul un jeton public limité au scope `viewables:read` (renvoyé par `/api/aps/token`) lui est transmis. Les succès en cache sont revérifiés via le manifeste avant réutilisation : si l’objet a expiré du panier `transient` (24 h), la traduction est relancée automatiquement.

## Clés et secrets

Le bucket actuel est public pour la lecture : **aucune clé Hugging Face n’est
requise dans le navigateur**. Le service HOOPS garde séparément un token HF
avec droit d’écriture (`HF_TOKEN`) pour publier les STEP ; il ne doit jamais
être placé dans le Worker ou le frontend.

Si le bucket devient privé, créer un token Hugging Face en lecture seule puis l’enregistrer comme secret Worker :

```bash
npx wrangler secret put HF_TOKEN
```

Pour le développement local uniquement :

```bash
cp .dev.vars.example .dev.vars
# modifier .dev.vars, qui est ignoré par Git
npm run dev:worker
```

Règles importantes :

- ne jamais mettre le token dans `src/`, `public/`, Git ou une variable préfixée par `VITE_` ;
- le JavaScript du frontend est téléchargé et donc visible par tous ;
- le code du Worker est exécuté chez Cloudflare et n’est pas envoyé au navigateur ;
- les valeurs créées avec `wrangler secret put` sont chiffrées et accessibles uniquement via `env.HF_TOKEN` côté Worker ;
- un token HF ne constitue pas à lui seul un contrôle d’accès utilisateur : si le bucket privé doit rester réservé à certains étudiants, ajouter une authentification (par exemple Cloudflare Access) devant `/api/*`.

Pour un déploiement CI GitHub, stocker `CLOUDFLARE_API_TOKEN` et `CLOUDFLARE_ACCOUNT_ID` dans les **GitHub Actions Secrets**, jamais dans le dépôt.

## Compte, favoris et annotations privées

La connexion, les favoris et les annotations privées passent par le backend Go, pas par le SDK Appwrite dans le navigateur. Le projet est **Django objects** (`https://fra.cloud.appwrite.io/v1`, `69cedb12002acdd498e0`).

Le compte (email, mot de passe, nom) vit dans Appwrite Auth. La promotion, la filière, les favoris, les conversations et les annotations vivent dans la base `enise_docs` : `profiles`, `favorites`, `conversations`, `messages`, `annotations` (héritées/Docling) et `pdf_annotations_v2` (PDF original). La nouvelle table est additive ; les anciennes notes ne sont pas migrées ni supprimées. Avant toute modification, effectuer et tester une sauvegarde, puis suivre le [guide de déploiement](docs/DEPLOY_PDF_UNIFIED.md). Un diagnostic en lecture seule utilise une clé serveur dédiée et des scopes de lecture :

```bash
npm run appwrite:status -- --flavor=tablesdb
```

Le script de provisioning exige une cible et une autorisation explicite pour toute écriture ; il peut modifier les permissions de tables existantes. Ne pas exposer la clé au frontend ni la partager. Les anciens favoris laissés dans le navigateur sont repris au premier compte connecté, puis la copie locale est effacée.

## API

Le Worker Cloudflare et le backend Go exposent les mêmes routes. L’en-tête `X-Backend: go` indique que la réponse vient du processus Go ; son absence indique le Worker.

| Route | Rôle |
|---|---|
| `GET /api/health` | état et configuration publique du service |
| `GET /api/tree?prefix=GM/3A%20GM` | contenu immédiat d’un dossier |
| `GET /api/index` | index compact récursif : documents, `counts` par dossier et `totalFiles` |
| `GET /api/counts?prefix=GM` | effectifs extraits du JSON d’index (`X-Data-Source: index-json`) |
| `GET /api/file?path=...` | aperçu/stream d’un document |
| `GET /api/file?path=...&reader=1&revision=...` | PDF du lecteur, sans cache par chemin ; chaque plage est vérifiée quand un ETag fort est disponible |
| `GET /api/file?path=...&download=1` | téléchargement avec `Content-Disposition: attachment` |
| `GET /api/file/<chemin>` | même document via une URL « propre » sans query string (iframe ShareCAD) |
| `GET /api/aps/token` | jeton public Autodesk pour la visionneuse 3D |
| `POST /api/aps/view?path=...` | prépare le fichier 3D : OSS + conversion SVF2 |
| `GET /api/aps/status?path=...` | état et progression de la conversion 3D |
| `GET /api/model3d/status` | service GLB distinct configuré ou non (désactivé par défaut) |
| `GET /api/model3d/glb?path=...&quality=...` | GLB via service distinct optionnel (cache, métadonnées `X-Model3D-Meta`) |
| `GET /api/solidworks/status` | export SolidWorks → STEP configuré ou non |
| `POST /api/solidworks/step?path=...&force=1` | convertit `.sldprt`/`.sldasm` avec HOOPS et enregistre le STEP dans le bucket |
| `GET /api/office/status` | conversion PDF Office configurée ou non |
| `GET /api/office/pdf?path=...` | PDF via service Office distinct optionnel (désactivé par défaut) |
| `GET /api/link/preview?url=...` | aperçu enrichi d’un lien `.url` (Open Graph, mis en cache) |
| `GET /api/chat/status` | assistant prêt, local, ou non configuré. Jamais de clé dans la réponse |
| `POST /api/chat` | question en JSON, réponse en flux (`text/event-stream`) : documents, réflexion éventuelle, puis texte |
| `GET /api/reader/pdf-revision?path=...` | stratégie de révision du PDF original (ETag fort ou repli SHA-256) |
| `GET /api/reader/document?path=...` | métadonnées, capacités et plan Docling optionnels du lecteur interactif |
| `GET /api/reader/page?path=...&artifactId=...&page=...` | blocs Docling de la page PDF demandée |
| `GET /api/reader/blocks?path=...&artifactId=...&from=...&limit=...` | fenêtre bornée de blocs (`blockId` optionnel pour une navigation directe) |
| `GET /api/reader/asset?path=...&artifactId=...&asset=...` | illustration déclarée par l’artefact courant, avec type et taille contrôlés |
| `POST /api/reader/metrics` | mesure R6 agrégée et bornée, sans chemin, sélection, question, note ni identifiant utilisateur |
| `GET/POST /api/annotations` | liste ou crée les annotations privées du document courant |
| `PATCH/DELETE /api/annotations/<id>` | modifie ou supprime une annotation appartenant à la session |

### Assistant : ce qui se passe derrière une question

L’évolution vers un assistant d’étude attaché à un document, fondé sur les artefacts Docling et compatible avec le futur lecteur interactif, est détaillée dans [`docs/DOCUMENT_AI_STUDY_PLAN.md`](docs/DOCUMENT_AI_STUDY_PLAN.md). La première tranche est opérationnelle : depuis l’aperçu, **Étudier avec l’IA** cible un `sourcePath`, préfère `document.json` et `chunks.jsonl` lorsqu’ils sont prêts, affiche l’état Docling/fallback et rend les citations `[S1]` ouvrables à la page PDF correspondante.

Le lecteur plein écran affiche le **PDF original**, la sélection, les notes privées et l’assistant dans une même vue, indépendamment de Docling. Les ancres sont attachées à une révision et à la géométrie PDF ; les anciennes notes ou celles d’une autre version sont conservées mais marquées « à vérifier ». Un index local progressif alimente les questions générales en indiquant sa couverture. Le texte transmis par le lecteur n’est pas vérifié par le serveur ; un scan sans texte nécessite un OCR non inclus dans ce lot. Docling enrichit le plan et les citations en arrière-plan uniquement pour la révision ouverte, sans afficher un second lecteur ni remplacer les pages PDF. Architecture, limites et tests : [`docs/PDF_UNIFIED_READER.md`](docs/PDF_UNIFIED_READER.md). Procédure de déploiement Appwrite, Cloud Run et Cloudflare, sauvegarde et rollback : [`docs/DEPLOY_PDF_UNIFIED.md`](docs/DEPLOY_PDF_UNIFIED.md).

Le déploiement est contrôlé au build par `VITE_READER_ROLLOUT=off|pilot|pdf|all` (défaut : `all`). Le mode `pilot` exige `VITE_READER_PILOT_PATHS`, liste de chemins exacts séparés par des virgules. Ces variables sont publiques : elles ne doivent contenir aucun secret. Pour la matrice navigateur :

```bash
npm run test:e2e:install   # une fois sur la machine/CI
npm run test:e2e
```

Avant de passer de `off` à `pilot`, l’audit opérationnel choisit des artefacts `ready` légers et variés dans le catalogue, puis vérifie santé API, métadonnées, fenêtres de blocs, navigation directe et requêtes Range PDF. Il est strictement en lecture seule : il n’appelle ni le Space, ni `/api/sync`, ni une route de conversion.

```bash
npm run reader:audit -- \
  --origin https://votre-api-go.example \
  --limit 8 \
  --json reader-rollout-report.json
```

Le rapport affiche uniquement chemins et métadonnées techniques, puis produit l’allowlist `VITE_READER_PILOT_PATHS` avec les documents ayant passé tous les contrôles. La sélection automatique écarte les rares chemins impossibles à représenter sans ambiguïté dans la liste séparée par des virgules. Un code de sortie non nul interdit l’activation pilote.

1. **Classement local** de l’index en mémoire (aucun appel réseau). Les mots-outils (« se », « sa ») sont ignorés et un mot-clé doit correspondre à un mot entier : « ex » ne remonte plus « examen ».
2. **Profil de la question** : une recherche ouvre deux documents, une synthèse (« structure », « annales », « déroulement », « compare »…) en ouvre jusqu’à huit du meilleur dossier et en lit cinq.
3. **Lecture structurée ou fallback**, puis rédaction par le moteur choisi (Cloudflare Workers AI, OpenRouter, NVIDIA ou OpenCode). Pour un document ciblé et `ready`, Go relie les chunks Docling aux titres, blocs et pages, mesure la couverture et injecte des preuves citées ; sinon il conserve l’extraction locale historique. Pour les PDF en fallback, seul le texte des pages (entre `BT` et `ET`) est lu : un encodage par glyphes peut donc rester illisible. Le modèle choisi dans le menu ne s’applique qu’à son moteur ; si tous échouent, la note indique la raison de chacun (clé refusée, quota, délai…).
4. **Réflexion des modèles** : leur raisonnement arrive dans `reasoning_content`. Il est lu (et annoncé au navigateur par un événement `thinking`) au lieu d’être pris pour un flux vide.
5. **Robustesse** : budget de jetons élargi (`CHAT_MAX_TOKENS`, `CHAT_DEEP_MAX_TOKENS`), délai porté à `CHAT_ANSWER_TIMEOUT`, une seconde tentative si le budget a été épuisé par la réflexion, repli sur le modèle par défaut si le modèle choisi est introuvable, puis le moteur suivant s’il existe. En dernier recours : les documents trouvés, avec la raison réelle de l’échec, le moteur et le modèle essayés.

L’en-tête `X-Cache-Status` permet de diagnostiquer le comportement : `HIT`, `STALE` (document servi pendant une relecture en arrière-plan), `KV-HIT`, `KV-STALE`, `MISS`, `BYPASS-RANGE` ou `BYPASS-SIZE`. L’en-tête `X-Data-Source: index-json` confirme qu’une réponse d’effectifs provient bien du JSON d’index et non d’un nouveau parcours Hugging Face.

### Comptage des documents

Le bucket n’est parcouru récursivement qu’au **premier** `GET /api/index` d’un datacenter :

1. le Worker liste tous les objets du bucket ;
2. `countFilesByDirectory` calcule le nombre de fichiers de chaque dossier ;
3. `counts` (chemin → nombre) et `totalFiles` sont écrits **dans le document d’index** ;
4. ce document part au Cache API, et dans Workers KV si le binding existe.

Le frontend charge ce JSON au démarrage (`useIndexCatalog`) puis le relit toutes les 5 minutes (uniquement quand l’onglet est visible). L’accueil, les cartes d’espaces, l’explorateur et la recherche lisent ensuite les mêmes valeurs : **changer de dossier ne déclenche aucun recomptage**, seule la liste du dossier est demandée à `/api/tree` (elle-même cachée, et relue en arrière-plan toutes les 5 minutes pour l’onglet affiché). Pendant le tout premier index, l’interface affiche « Indexation… ».

#### Cartes d’accueil et en-tête du bucket

`src/utils/spaces.js` fusionne deux sources, dans cet ordre :

1. **l’index récursif** (`/api/index`) : quels dossiers existent, leurs effectifs et la date du dernier dépôt (badge « Nouveau » sous 30 jours) ;
2. **le listage racine** (`/api/tree` sans préfixe) : l’en-tête du bucket, qui fait foi pour le premier niveau. Un dossier de la racine obtient donc sa carte **même s’il est vide** — cas où l’index récursif ne le voit pas.

Les espaces connus (3A, 4A, 5A, TOEIC, SolidWorks) gardent leur titre, leur icône et leur couleur, mais ne s’affichent que s’ils existent encore. Un dossier conteneur (par exemple `GM`, qui regroupe 3A / 4A / 5A) n’a pas de carte : ses sous-dossiers prennent la place, ce qui fait apparaître `GM/Stages` sans toucher au code. La carte **Toute la bibliothèque** ouvre la racine et affiche en description les dossiers de l’en-tête. Si l’index ne répond pas, les espaces connus restent affichés comme avant, complétés par les dossiers réellement présents à la racine.

#### Fraîcheur sans attente

Chaque document d’index ou d’arborescence est stocké avec son horodatage (`storedAt`) :

- **entrée fraîche** → réponse immédiate (`HIT` ou `KV-HIT`) ;
- **entrée périmée** → la réponse part tout de suite avec l’ancien contenu (`STALE` / `KV-STALE`) et la relecture du bucket se poursuit en arrière-plan (`ctx.waitUntil`). Le visiteur suivant, quelques secondes plus tard, reçoit la nouvelle version.

Deux précautions limitent la charge : une seule relecture à la fois par document, et un délai anti-rafale (30 s, `REFRESH_COOLDOWN_MS`) qui n’a d’effet qu’après un échec. **Workers KV n’est réécrit que si le contenu a réellement changé** (la date `fetchedAt` change à chaque passage et ne compte pas), ce qui protège le quota gratuit de 1000 écritures par jour.

### Script de comptage de référence

`scripts/count-bucket-files.mjs` parcourt réellement le bucket Hugging Face, recalcule l’effectif de chaque dossier ainsi que la taille cumulée, et affiche le total officiel déclaré par l’API. C’est l’outil de diagnostic quand l’interface affiche « 0 ressource » ou « Nombre indisponible » partout :

```bash
npm run count:files                                    # structure complète du bucket
npm run count:files -- --prefix "GM/3A GM"             # un sous-arbre seulement
npm run count:files -- --json index-reel.json          # document d’index recalculé
npm run count:files -- --compare https://enise-docs.example.workers.dev
```

`--compare` télécharge le `/api/index` du site (ou lit un fichier JSON local) et liste les dossiers dont l’effectif servi diffère du contenu réel ; le code de sortie vaut **2** en cas d’écart, ce qui permet de l’utiliser en CI.

Si le script trouve des fichiers alors que le site en affiche 0, le document d’index servi a été calculé pendant la création du bucket (bucket alors vide) puis mis en cache. Trois façons de l’invalider :

1. **Redéployer avec une nouvelle version de clés** (recommandé, fonctionne aussi sur `*.workers.dev`) : incrémenter `CACHE_KEY_VERSION` dans `worker/index.js` puis `npm run deploy`. Le Worker utilise des clés de cache personnalisées que la « purge par URL » du tableau de bord ne peut pas atteindre ; changer la version rend les anciennes entrées orphelines (elles expirent seules).
2. **Purge Everything** au niveau de la zone Cloudflare (Caching → Purge Cache → Purge Everything), uniquement si le site est rattaché à un domaine personnalisé. C’est la seule purge du tableau de bord qui vide aussi le Cache API des Workers. Inutile si le site est servi depuis `*.workers.dev` (pas de zone).
3. **Attendre la relecture automatique** : un index périmé est relu en arrière-plan au bout de 10 min (`INDEX_CACHE_TTL`). Le comptage se corrige donc tout seul, sans purge ni redéploiement.

Après purge, vérifier que `/api/index` repart en `X-Cache-Status: MISS` et que `totalFiles` correspond au bucket (voir aussi `npm run count:files -- --compare <url-du-site>`).

## Commandes utiles

```bash
npm run lint         # ESLint
npm test             # tests Node du Worker et des utilitaires
npm run build        # build Vite
npm run check        # lint + tests Node/Python + build
npm run test:e2e     # parcours navigateur avec API simulée
npm run test:pdf-integration  # navigateur + serveur Go réel, services simulés
npm run count:files  # comptage de référence des fichiers du bucket HF
npm audit            # audit des dépendances
```

### Tests d’intégration du lecteur PDF

Avec Node.js 20.19+, Go 1.22+ et les navigateurs Playwright installés :

```bash
npm ci
npm run test:e2e:install                # installe Chromium, Firefox, WebKit et leurs dépendances système
npm run test:pdf-integration            # les trois moteurs
npm run test:pdf-integration -- --project=chromium --workers=1  # un seul moteur
```

Le script **reconstruit `dist/` avec une configuration de test**, compile le serveur Go dans un dossier temporaire et le démarre sur une adresse locale. Il utilise uniquement un PDF du dépôt et des services Hugging Face, Appwrite et IA simulés ; aucune clé ou donnée réelle n’est nécessaire. Les parcours vérifient notamment les notes, l’isolation entre comptes, les révisions et plages PDF, les citations et l’annulation, y compris un parcours mobile émulé sous Chromium. Un transport Tauri simulé teste le raccordement JavaScript au serveur Go, mais **ne valide pas l’application Rust native**. Les faux services, la simulation Tauri et l’absence du Worker Cloudflare ne remplacent pas les essais en conditions réelles.

Les détails, limites et étapes de validation sont dans [`docs/PDF_UNIFIED_READER.md`](./docs/PDF_UNIFIED_READER.md). Le workflow [`.github/workflows/pdf-reader-checks.yml`](./.github/workflows/pdf-reader-checks.yml) définit les mêmes contrôles multi-navigateurs en CI ; consulter son résultat Actions pour savoir s’ils ont réellement été exécutés.

## Applications natives Tauri v2 (macOS, iOS, Android, Windows)

Le dépôt inclut une enveloppe **Tauri v2** (`src-tauri/`) permettant de compiler le site en application native légère pour **macOS** (Universal `.dmg`/`.app`), **iOS** (`.ipa` + Simulateur), **Android** (`.apk` signé + `.aab`) **Windows** (`.exe` NSIS + `.msi` WiX) et **Linux x64** (AppImage + `.deb`), sans modifier le comportement du site Web sur Cloudflare Workers.

- Plan architectural détaillé et guide de signature : [`docs/TAURI_MULTIPLATFORM_PLAN.md`](./docs/TAURI_MULTIPLATFORM_PLAN.md)
- Pipeline CI parallèle multi-OS : [`.github/workflows/tauri-build.yml`](./.github/workflows/tauri-build.yml)
- Scripts npm : `npm run tauri:dev`, `npm run tauri:build`, `npm run tauri:build:macos`, `npm run tauri:build:windows`, `npm run tauri:android:init && npm run tauri:android:build`, `npm run tauri:ios:init && npm run tauri:ios:build`.

### Télécharger l’application depuis le site

Sur le site, cliquer sur **Application** dans l’en-tête, ou sur **Installer** dans la navigation mobile, puis choisir son système. L’adresse `/?download=1` ouvre directement le panneau de téléchargement. Les liens ci-dessous pointent aussi vers la dernière **GitHub Release publique** : ils ne nécessitent pas de compte GitHub.

| Plateforme | Téléchargement |
|---|---|
| Windows 10/11 x64 | [Installateur .exe](https://github.com/tiffank1802/hf-file-viewer/releases/latest/download/ENISE-Docs-windows-x64-setup.exe) · [paquet .msi](https://github.com/tiffank1802/hf-file-viewer/releases/latest/download/ENISE-Docs-windows-x64.msi) |
| macOS 11+ Intel / Apple Silicon | [Image .dmg](https://github.com/tiffank1802/hf-file-viewer/releases/latest/download/ENISE-Docs-macos-universal.dmg) |
| Android 7+ | [APK universel](https://github.com/tiffank1802/hf-file-viewer/releases/latest/download/ENISE-Docs-android-universal.apk) |
| iOS / iPadOS 14+ | [IPA non signé](https://github.com/tiffank1802/hf-file-viewer/releases/latest/download/ENISE-Docs-ios-unsigned.ipa) : **signature et profil Apple requis avant installation** |

Ces fichiers sont des **versions de test**, pas des applications distribuées sur les stores. Windows et macOS peuvent signaler l’absence de signature officielle ou de notarisation. L’APK Android est installé hors Play Store ; si la clé de signature change entre deux versions, il faudra éventuellement désinstaller la précédente. Les [empreintes SHA-256](https://github.com/tiffank1802/hf-file-viewer/releases/latest/download/SHA256SUMS.txt) permettent de contrôler l’intégrité des fichiers.

Les artefacts temporaires d’un run Actions restent accessibles aux personnes autorisées depuis sa page, mais les téléchargements du site utilisent les **assets publics d’une release**, sans expiration des artefacts Actions.

Pour publier une nouvelle version :

1. Aligner les versions de `package.json`, `src-tauri/Cargo.toml` et `src-tauri/tauri.conf.json`, puis créer un **brouillon** GitHub Release avec un compte autorisé, en ciblant exactement le SHA du commit à compiler. Exemple : `gh release create v1.0.1 --draft --target <SHA_DU_COMMIT> --title 'ENISE Docs v1.0.1' --notes-file .github/APP_RELEASE_NOTES.md`. Le `GITHUB_TOKEN` du dépôt ne peut pas créer une release (403), mais peut remplir et publier un brouillon existant.
2. Pousser le tag stable correspondant `vMAJEUR.MINEUR.PATCH`, ou, lorsque le workflow est disponible sur la branche par défaut, lancer **Actions → Tauri Multiplatform Build → Run workflow** sur la branche à compiler en renseignant `release_tag` (par exemple `v1.0.1`). Le SHA choisi doit toujours être celui du brouillon.
3. Configurer `TAURI_UPDATER_PUBLIC_KEY` dans les variables Actions et `TAURI_SIGNING_PRIVATE_KEY` (plus `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` si nécessaire) dans les secrets Actions. Conserver durablement la même paire. Configurer le keystore Android de distribution via `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` et, si différent, `ANDROID_KEY_PASSWORD`. Les builds de branche sans clé Android sont des builds de test, pas des mises à jour compatibles.
4. Le workflow attend les cinq builds et vérifie les fichiers avant de publier. Les signatures Tauri sont incorporées à `latest.json` ; elles ne remplacent ni la notarisation Apple ni une signature d’éditeur Windows. Si une signature requise, un build ou un upload échoue, le brouillon reste privé.

Pour utiliser un miroir HTTPS, définir les variables publiques de build `VITE_APP_RELEASE_BASE_URL` et `VITE_APP_RELEASE_PAGE_URL` (voir `.env.example`) et y déposer tous les fichiers aux mêmes noms. Les changements frontend doivent ensuite être déployés sur le site, par exemple avec `npm run deploy` depuis un environnement autorisé sur Cloudflare.

## Structure

```text
src/                 interface React
src/utils/spaces.js  cartes d’accueil et barre latérale dérivées de l’index du bucket
worker/index.js      proxy, sécurité et stratégie Cache API
scripts/             comptage de référence des fichiers du bucket (diagnostic)
public/              logos, drapeau, favicon et en-têtes Cloudflare
wrangler.jsonc       configuration de déploiement
.dev.vars.example    exemple de secrets locaux, sans valeur réelle
tests/               tests unitaires
```

## Identité et mentions

Le logo Centrale Lyon ENISE provient de la [charte des marques Centrale Lyon](https://www.ec-lyon.fr/centrale-lyon/le-fil-dinformation/charte-graphique-et-marques-centrale-lyon). Le logo ENSPY provient de l’écosystème officiel de l’Université de Yaoundé I. Le drapeau est un SVG local respectant les couleurs nationales.

Ce frontend est présenté comme un **projet étudiant indépendant et non officiel**. Les marques et documents restent la propriété de leurs ayants droit.
e leurs ayants droit.
