# Installation


> **Installé avant la 2.0 ?** Le conteneur s'appelle `music-automation` (installation manuelle) ou `music-app` (installer.sh). Rien à changer : tout fonctionne avec ces noms. Dans les commandes de la documentation, remplace simplement `musicamp` par le nom de ton conteneur.

## Installation automatique (recommandée)

Sur un serveur Linux avec Docker et Docker Compose :

```bash
git clone https://github.com/TON_PSEUDO/MusicAmp.git
cd MusicAmp
./installer.sh
```

1. Le script vérifie Docker, puis s'assure de ne **rien écraser** : il s'arrête si un `docker-compose.yml` ou un `slskd/slskd.yml` existe déjà dans ce dossier, si un conteneur `musicamp` ou `musicamp-slskd` existe, ou si le port choisi est occupé. Il n'écrit que dans le dossier du projet ; un compose « principal » ailleurs (ex. `/opt/docker`) n'est jamais touché.
2. Il pose deux questions : **port du site** (3000 par défaut) et **dossier de la bibliothèque musicale** sur le serveur (ex. `/NAS/Musique`, créé s'il n'existe pas et que tu le demandes).
3. Il crée `docker-compose.yml` (projet Docker séparé nommé `musicamp`), `slskd/slskd.yml` (clé d'API générée), les dossiers `data/` et `downloads/`, construit et lance MusicAmp + slskd, puis affiche l'adresse et le **code d'installation**.
4. Ouvre l'adresse : l'**assistant** demande le code, le compte administrateur, ton **compte Soulseek** (écrit directement dans la configuration de slskd, qui se connecte aussitôt), vérifie les dossiers, puis ton serveur multimédia (Plex, Jellyfin ou Navidrome), Telegram, Beatport, Brave Search en facultatif.

Ensuite :

| Action | Commande (dans le dossier du projet) |
|---|---|
| Arrêter / relancer | `docker compose stop` / `docker compose up -d` |
| Mettre à jour | `git pull && docker compose up -d --build` |
| Voir les logs | `docker logs musicamp` |
| Changer le port ou la bibliothèque | modifier les lignes marquées ◀ dans `docker-compose.yml`, puis `docker compose up -d` |
| Repartir de zéro | `docker compose down`, puis `./installer.sh --force` (les anciens fichiers sont gardés en copie datée) |

Pour de meilleurs résultats sur Soulseek, ouvre sur ta box le port affiché à la fin du script (50300 par défaut, connexions entrantes).

---

## Installation manuelle (avancée)

À utiliser si tu veux intégrer MusicAmp à un docker-compose existant. La suite de ce document décrit cette méthode.

## Sommaire

1. [Prérequis](#1-prérequis)
2. [Organisation des dossiers](#2-organisation-des-dossiers)
3. [Récupérer le projet](#3-récupérer-le-projet)
4. [Configurer slskd](#4-configurer-slskd-soulseek)
5. [Remplir le fichier `.env`](#5-remplir-le-fichier-env)
6. [Le `docker-compose.yml`](#6-le-docker-composeyml)
7. [Beets](#7-beets-rangement-de-la-bibliothèque)
8. [Démarrer et lancer l'assistant d'installation](#8-démarrer-et-lancer-lassistant-dinstallation)
9. [Premiers réglages dans l'interface](#9-premiers-réglages-dans-linterface)
10. [Référence : toutes les variables](#10-référence--toutes-les-variables)
11. [Mettre à jour](#11-mettre-à-jour)
12. [Dépannage](#12-dépannage)

---

## 1. Prérequis

| Élément | Obligatoire | Pourquoi |
|---|---|---|
| Serveur Linux avec **Docker** et **Docker Compose** | ✅ | Tout tourne en conteneurs |
| Compte **Soulseek** (gratuit, créé automatiquement par slskd à la 1re connexion) | ✅ | Source des fichiers |
| Un dossier de stockage (NAS, disque) | ✅ | Téléchargements + bibliothèque |
| **Plex**, **Jellyfin** ou **Navidrome** | ➖ facultatif | Rescan automatique, playlists |
| Bot **Telegram** | ➖ facultatif | Demander des morceaux depuis Telegram |
| Compte **Beatport**, clé **Brave Search**, serveur **SMTP** | ➖ facultatif | Recherche Beatport par API, résultats Bandcamp, résumé par mail |

---

## 2. Organisation des dossiers

Exemple (adapte les chemins) :

```
/opt/docker/                       ← DOCKER_CONFIG_PATH
├── docker-compose.yml
├── .env
├── musicamp/              ← ce dépôt (monté en /app dans le conteneur)
│   ├── beets-config.yaml
│   └── data/                      ← créé automatiquement : réglages, historique… (ne jamais publier)
└── slskd/                         ← configuration de slskd (slskd.yml)

/mnt/nas/                          ← NAS_PATH (vu comme /NAS dans les conteneurs)
├── downloads/                     ← DOWNLOADS_DIR = /NAS/downloads
└── Musique/                       ← MUSIC_DIR     = /NAS/Musique (bibliothèque Plex, Jellyfin ou Navidrome)
```

Les deux conteneurs voient le stockage au **même chemin** (`/NAS`) : c'est indispensable pour que MusicAmp retrouve les fichiers que slskd a téléchargés.

---

## 3. Récupérer le projet

```bash
cd /opt/docker
git clone https://github.com/TON_PSEUDO/MusicAmp.git
cd MusicAmp
cp .env.example ../.env
cp docker-compose.example.yml ../docker-compose.yml
cp beets-config.example.yaml beets-config.yaml
```

---

## 4. Configurer slskd (Soulseek)

slskd est le client Soulseek. MusicAmp le pilote par son API.

1. Crée le dossier `/opt/docker/slskd/` et un fichier `slskd.yml` minimal :

   ```yaml
   web:
     authentication:
       api_keys:
         music_automation:
           key: COLLE_ICI_UNE_CLE_LONGUE_ET_ALEATOIRE   # même valeur que SLSKD_API_KEY dans le .env
   directories:
     downloads: /NAS/downloads
   ```

   Pour générer une clé : `openssl rand -hex 32`

2. L'identifiant et le mot de passe (`SLSKD_USER` / `SLSKD_PASS` du `.env`) servent à la fois pour l'interface web de slskd et pour ton compte Soulseek.

3. slskd tourne en `network_mode: host` : MusicAmp le joint par l'**IP du serveur** (ex. `http://192.168.1.10:5030`), ou `http://172.17.0.1:5030` (passerelle Docker par défaut).

> Partage : Soulseek fonctionne sur l'échange. Pense à partager un dossier dans slskd (`shares`) ; certains utilisateurs refusent les comptes qui ne partagent rien.

---

## 5. Remplir le fichier `.env`

Le `.env` se trouve **à côté** du `docker-compose.yml`. Ouvre-le et remplis au minimum :

```dotenv
DOCKER_CONFIG_PATH=/opt/docker
NAS_PATH=/mnt/nas
MUSICAMP_PORT=3000

SLSKD_URL=http://192.168.1.10:5030
SLSKD_API_KEY=la_meme_cle_que_dans_slskd.yml
SLSKD_USER=ton_pseudo_soulseek
SLSKD_PASS=un_mot_de_passe

DOWNLOADS_DIR=/NAS/downloads
MUSIC_DIR=/NAS/Musique
```

Avec l'assistant d'installation (étape 8), seuls les chemins, le port et le compte Soulseek (`SLSKD_USER` / `SLSKD_PASS`) sont nécessaires dans le `.env` : slskd, dossiers, serveur multimédia, Telegram… se règlent dans le navigateur. Tu peux aussi tout mettre dans le `.env` : voir la [référence des variables](#10-référence--toutes-les-variables).

> ⚠️ Le `.env` contient tes mots de passe : il est listé dans `.gitignore` et ne doit **jamais** être publié.

---

## 6. Le `docker-compose.yml`

Le fichier `docker-compose.example.yml` du dépôt est prêt à l'emploi : il transmet toutes les variables du `.env` au conteneur (une variable vide = fonction désactivée). Points importants :

- `musicamp` est **construit** à partir de ce dépôt (`build:`) et le dépôt est monté en `/app` : une mise à jour des fichiers + `docker restart musicamp` suffit.
- Le stockage est monté en `/NAS` dans les **deux** conteneurs.
- `TZ` règle le fuseau horaire (heures des logs, du résumé par mail).

---

## 7. Beets (rangement de la bibliothèque)

Le fichier `beets-config.yaml` (copié depuis `beets-config.example.yaml` à l'étape 3) est à la racine du dépôt, vu comme `/app/beets-config.yaml`. Vérifie que `directory` est identique à `MUSIC_DIR` :

```yaml
directory: /NAS/Musique          # identique à MUSIC_DIR
library: /app/beets.db

import:
  move: yes
  copy: no
  write: yes
  autotag: yes
  timid: no
  quiet: yes
  resume: yes
  incremental: no
  quiet_fallback: asis
  none_rec_action: asis
  duplicate_action: skip
  log: /app/beets.log

plugins: fetchart embedart scrub

fetchart:
  auto: yes
  minwidth: 500
  sources: filesystem coverart albumart

embedart:
  auto: yes

paths:
  default: '%if{$albumartist,$albumartist,$artist}/$album%if{$year, ($year)}/$track - $title'
  singleton: 'Non-Album/$artist - $title'
  comp: 'Compilations/$album%if{$year, ($year)}/$track - $title'
```

> Les formats qui commencent par `%` doivent être **entre apostrophes**, sinon Beets refuse le fichier.
> Avec plusieurs profils de bibliothèque, chaque profil a sa propre configuration générée dans `data/beets/` : le nommage se règle alors dans **Réglages › Bibliothèque**.

---

## 8. Démarrer et lancer l'assistant d'installation

```bash
cd /opt/docker
docker compose up -d --build
docker logs musicamp
```

Dans les logs, repère :

```
🛠️  INSTALLATION : ouvre le site dans ton navigateur pour configurer MusicAmp.
🔑 Code d'installation : ABCD-EFGH
```

Ouvre `http://IP-DU-SERVEUR:3000` : tant que l'installation n'est pas faite, toute page mène à l'**assistant**.

1. **Code d'installation** (celui des logs) : seul quelqu'un qui a accès au serveur peut configurer le site. Un nouveau code est créé à chaque redémarrage.
2. **Compte administrateur** (ou « pas de mot de passe » pour un usage uniquement chez toi).
3. **slskd** : adresse + clé d'API, bouton « Générer » et bloc prêt à coller dans `slskd.yml`, bouton « Tester ».
4. **Dossiers** : téléchargements et bibliothèque, vérifiés (et créés si besoin) ; le `beets-config.yaml` est créé, ou sa ligne `directory` mise à jour.
5. **Serveur multimédia** (facultatif) : Plex, Jellyfin ou Navidrome, connexion puis choix de la bibliothèque musicale dans une liste (pour Jellyfin, aussi l'utilisateur des playlists).
6. **Options** (facultatif) : bot Telegram, compte Beatport, clé Brave Search.
7. **Récapitulatif** → « Terminer » : tout est appliqué sans redémarrage, puis direction l'accueil.

Les valeurs saisies sont enregistrées dans `data/settings.json` et priment sur le `.env` (un champ laissé vide reprend la valeur du `.env`). Une installation déjà configurée par le `.env` (avec `SLSKD_API_KEY`) ne voit jamais l'assistant.

## 9. Premiers réglages dans l'interface

Roue crantée en haut à droite :

| Onglet | À faire |
|---|---|
| **Sécurité** | Identifiant + mot de passe si le site est accessible hors de chez toi ; conversations Telegram autorisées |
| **Téléchargements** | Choix des sources, relance des échecs, résumé par mail (serveur SMTP), veille automatique de slskd, clé Brave Search pour Bandcamp |
| **Bibliothèque** | Profils (plusieurs dossiers / bibliothèques Plex, Jellyfin ou Navidrome) et nommage Beets |
| **Apparence** | Couleur, nom de l'application |

Les réglages faits dans l'interface sont enregistrés dans `data/settings.json` et **priment** sur le `.env`.

---

## 10. Référence : toutes les variables

Légende : 🟢 obligatoire · ⚪ facultatif · 🔧 avancé (rarement utile).

### Docker Compose (utilisées dans `docker-compose.yml`, pas par l'application)

| Variable | | Exemple | Rôle |
|---|---|---|---|
| `DOCKER_CONFIG_PATH` | 🟢 | `/opt/docker` | Dossier qui contient `musicamp/` (ce dépôt) et `slskd/` |
| `NAS_PATH` | 🟢 | `/mnt/nas` | Stockage de la machine hôte, monté en `/NAS` |
| `MUSICAMP_PORT` | 🟢 | `3000` | Port du site |
| `SLSKD_USER` | 🟢 | `mon_pseudo` | Identifiant de l'interface slskd **et** du compte Soulseek |
| `SLSKD_PASS` | 🟢 | — | Mot de passe correspondant |

### Application — essentiel

| Variable | | Défaut | Rôle |
|---|---|---|---|
| `PORT` | ⚪ | `3000` | Port d'écoute (le compose le règle sur `MUSICAMP_PORT`) |
| `SLSKD_URL` | 🟢 | `http://172.17.0.1:5030` | Adresse de slskd vue depuis le conteneur |
| `SLSKD_API_KEY` | 🟢 | — | Clé d'API déclarée dans `slskd.yml` |
| `DOWNLOADS_DIR` | 🟢 | `/NAS/downloads` | Dossier où slskd dépose les fichiers (chemin du conteneur) ; aussi modifiable dans Réglages › Téléchargements (doit rester celui de slskd) |
| `MUSIC_DIR` | 🟢 | `/NAS/Musique` | Bibliothèque finale (doit correspondre à `directory` de Beets) |
| `BEETS_CONFIG` | 🔧 | `/app/beets-config.yaml` | Fichier de configuration Beets |
| `TZ` | ⚪ | — | Fuseau horaire, ex. `Europe/Paris` |

### Plex

| Variable | | Défaut | Rôle |
|---|---|---|---|
| `PLEX_URL` | ⚪ | — | Ex. `http://192.168.1.10:32400` (vide = pas de Plex) |
| `PLEX_TOKEN` | ⚪ | — | [Trouver son token Plex](https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/) |
| `PLEX_SECTION_ID` | ⚪ | `4` | Numéro de la bibliothèque musique (visible dans l'URL de Plex : `source=…`) |
| `PLEX_RESCAN_DELAYS` | 🔧 | `5000,10000,15000` | Délais (ms) entre les tentatives de retrouver un morceau dans Plex pour les playlists |

### Jellyfin (au choix à la place de Plex)

Chaque profil de bibliothèque utilise Plex, Jellyfin ou Navidrome (Réglages › Bibliothèque). Ces variables servent au profil « Par défaut » et à la connexion ; l'assistant et les Réglages les remplissent aussi.

| Variable | | Défaut | Rôle |
|---|---|---|---|
| `MEDIA_SERVER` | ⚪ | `plex` | `jellyfin` : le profil « Par défaut » utilise Jellyfin |
| `JELLYFIN_URL` | ⚪ | — | Ex. `http://192.168.1.10:8096` |
| `JELLYFIN_API_KEY` | ⚪ | — | Tableau de bord Jellyfin › Clés API › « + » |
| `JELLYFIN_LIBRARY_ID` | ⚪ | — | Identifiant de la bibliothèque de musique (32 caractères) |
| `JELLYFIN_USER_ID` | ⚪ | — | Propriétaire des playlists créées (vide = premier administrateur) |
| `JELLYFIN_RESCAN_DELAYS` | 🔧 | `5000,10000,15000` | Comme `PLEX_RESCAN_DELAYS`, pour Jellyfin |

### Navidrome (au choix à la place de Plex)

| Variable | | Défaut | Rôle |
|---|---|---|---|
| `MEDIA_SERVER` | ⚪ | `plex` | `navidrome` : le profil « Par défaut » utilise Navidrome |
| `NAVIDROME_URL` | ⚪ | — | Ex. `http://192.168.1.10:4533` |
| `NAVIDROME_USER` / `NAVIDROME_PASSWORD` | ⚪ | — | Compte Navidrome (propriétaire des playlists ; administrateur pour préremplir les dossiers) |
| `NAVIDROME_LIBRARY_ID` | ⚪ | — | Numéro de la bibliothèque (1 s'il n'y en a qu'une) |
| `NAVIDROME_RESCAN_DELAYS` | 🔧 | `5000,10000,15000` | Comme `PLEX_RESCAN_DELAYS`, pour Navidrome |

MusicAmp active toute seule le réglage « Report Real Path » de Navidrome pour elle-même (vrais chemins des fichiers, nécessaires pour retrouver les morceaux) et le vérifie. Si un avertissement s'affiche dans Réglages › Bibliothèque : dans Navidrome, icône du profil › Players › « MusicApp » › active « Report Real Path », puis « Vérifier de nouveau ».

### Telegram

| Variable | | Défaut | Rôle |
|---|---|---|---|
| `TELEGRAM_TOKEN` | ⚪ | — | Token du bot, obtenu auprès de [@BotFather](https://t.me/BotFather) (`TELEGRAM_BOT_TOKEN` accepté aussi) |
| `TELEGRAM_ALLOWED_CHAT_IDS` | ⚪ | — | Identifiants autorisés, séparés par des virgules. **Fortement conseillé** ; aussi réglable dans Réglages › Sécurité |

### Sécurité (voir [SECURITE.md](../SECURITE.md))

| Variable | | Défaut | Rôle |
|---|---|---|---|
| `AUTH_USER` | ⚪ | — | Identifiant de connexion au site (vide = site ouvert) |
| `AUTH_PASSWORD` | ⚪ | — | Mot de passe (16 caractères ou plus conseillés) |
| `AUTH_SECRET` | ⚪ | auto | Secret des vérifications anti-robot de la page de connexion ; sinon créé et gardé dans `data/settings.json` (les sessions sont dans `data/sessions.json`) |
| `AUTH_RESET` | ⚪ | — | `true` : mot de passe oublié, les identifiants de la page Réglages sont ignorés (pas effacés) et `AUTH_USER` / `AUTH_PASSWORD` servent. À retirer ensuite. Voir SECURITE.md |
| `TRUST_PROXY` | ⚪ | — | `1` si le site est derrière un reverse proxy |
| `CSP_ENFORCE` | ⚪ | `true` | `false` : la politique CSP ne fait que signaler au lieu de bloquer |
| `PROXY_ALLOWED_HOSTS` | 🔧 | — | Domaines supplémentaires autorisés pour les pochettes / extraits |

### Sources de recherche

| Variable | | Défaut | Rôle |
|---|---|---|---|
| `BEATPORT_USERNAME` / `BEATPORT_PASSWORD` | ⚪ | — | Compte Beatport : recherche Beatport par l'API officielle (plus fiable), genres Beatport en mode électro |
| `BRAVE_SEARCH_API_KEY` | ⚪ | — | Clé [Brave Search API](https://api-dashboard.search.brave.com) : résultats Bandcamp (la recherche du site Bandcamp bloque les robots). Aussi réglable dans l'interface |
| `SOUNDCLOUD_CLIENT_ID` | 🔧 | auto | Forcer un client_id SoundCloud (sinon récupéré automatiquement) |
| `BEATPORT_REFRESH_TOKEN` | 🔧 | — | Démarrer avec un refresh token existant au lieu du mot de passe |
| `BEATPORT_CLIENT_ID`, `BEATPORT_API_BASE`, `BEATPORT_ACCOUNT_BASE`, `BEATPORT_TOKEN_FILE` | 🔧 | intégrés | Réglages internes de l'API Beatport |

### Résumé des échecs par mail (aussi réglable dans l'interface)

| Variable | | Défaut | Rôle |
|---|---|---|---|
| `SMTP_HOST` | ⚪ | — | Serveur d'envoi, ex. `smtp.gmail.com` |
| `SMTP_PORT` | ⚪ | `587` | `587` (STARTTLS) ou `465` (TLS direct) |
| `SMTP_SECURE` | ⚪ | auto | `true` pour TLS direct (automatique avec le port 465) |
| `SMTP_USER` / `SMTP_PASS` | ⚪ | — | Identifiants (Gmail : « mot de passe d'application ») |
| `SMTP_FROM` | ⚪ | `SMTP_USER` | Expéditeur, ex. `MusicAmp <moi@gmail.com>` |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | 🔧 | `true` | `false` pour accepter un certificat auto-signé (déconseillé) |

### Divers

| Variable | | Défaut | Rôle |
|---|---|---|---|
| `SLSKD_AUTOSLEEP_GRACE_MS` | 🔧 | `180000` | Délai (ms) sans visiteur avant la veille automatique de slskd |
| `UPLOAD_MAX_MB` | 🔧 | `2048` | Taille maximale d'un fichier envoyé depuis l'ordinateur |
| `SETTINGS_FILE`, `DOWNLOAD_HISTORY_FILE`, `FAILURES_FILE`, `FAILURES_RESOLVED_FILE`, `LIBRARY_PROFILES_FILE`, `BATCH_FILE` | 🔧 | `data/…` | Emplacements des fichiers de données |

---

## 11. Mettre à jour

```bash
cd /opt/docker/musicamp
git pull
docker restart musicamp          # suffit si seuls des fichiers .js / .html ont changé
# docker compose up -d --build           # si le Dockerfile ou les dépendances ont changé
```

Puis **Ctrl + F5** dans le navigateur. Le dossier `data/` (réglages, historique, échecs) n'est jamais touché par une mise à jour.

---

## 12. Dépannage

| Symptôme | Piste |
|---|---|
| Pastille « Slskd hors ligne » | `SLSKD_URL` doit être l'IP du serveur (pas `localhost`) ; `SLSKD_API_KEY` identique à `slskd.yml` ; slskd redémarré après modification |
| Téléchargé mais pas dans la bibliothèque | `docker logs musicamp` ; vérifier `MUSIC_DIR` = `directory` de Beets, et les droits d'écriture sur le NAS |
| Rien n'apparaît dans Plex, Jellyfin ou Navidrome | La connexion au serveur (Réglages › Bibliothèque, ou `PLEX_*`, `JELLYFIN_*`, `NAVIDROME_*`) ; le dossier de la bibliothèque du serveur doit être `MUSIC_DIR` |
| Playlists Navidrome incomplètes | Réglages › Bibliothèque : avertissement « Chemins réels désactivés » ? Voir la section Navidrome ci-dessus |
| Rien n'apparaît dans Jellyfin | Réglages › Bibliothèque › « Connexion » (adresse, clé d'API) ; le dossier de la bibliothèque Jellyfin doit être celui du profil ; logs `[Jellyfin]` |
| Le bot Telegram ne répond pas | `TELEGRAM_TOKEN` ; ton identifiant dans la liste autorisée (Réglages › Sécurité › Telegram) |
| Pas de résultats Beatport | `docker exec musicamp node scripts/diag-beatport-api.js "daft punk"` |
| Pas de résultats Bandcamp | `docker exec musicamp node scripts/diag-bandcamp.js "daft punk"` (une clé Brave Search est nécessaire) |
| Mot de passe du site oublié | Supprimer `data/settings.json` puis `docker restart musicamp` (tous les réglages de l'interface sont alors perdus) |
