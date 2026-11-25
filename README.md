<div align="center">

# 🎵 MusicAmp

**Trouve un morceau ou un album, choisis la qualité, et il arrive tout seul — tagué, rangé — dans ta bibliothèque Plex, Jellyfin ou Navidrome.**

Application web auto-hébergée (Docker) qui pilote [slskd](https://github.com/slskd/slskd) (Soulseek), [Beets](https://beets.io) et ton serveur multimédia : [Plex](https://www.plex.tv), [Jellyfin](https://jellyfin.org) ou [Navidrome](https://www.navidrome.org).

![Version](https://img.shields.io/badge/version-2.0-orange)
![Docker](https://img.shields.io/badge/docker-compose-2496ED?logo=docker&logoColor=white)
![Node.js](https://img.shields.io/badge/node.js-server-339933?logo=nodedotjs&logoColor=white)
![Langue](https://img.shields.io/badge/interface-fran%C3%A7ais-blue)

</div>

<!-- Captures d'écran : dépose tes images dans docs/images/ puis décommente ces lignes
<p align="center">
  <img src="docs/images/accueil.png" width="48%" alt="Page d'accueil">
  <img src="docs/images/telechargements.png" width="48%" alt="Téléchargements">
</p>
-->

---

## Sommaire

- [Comment ça marche](#comment-ça-marche)
- [Fonctionnalités](#fonctionnalités)
- [Installation rapide](#installation-rapide)
- [Documentation](#documentation)
- [Sécurité](#sécurité)
- [Avertissement](#avertissement)

---

## Comment ça marche

```
 Toi (site web, mobile ou Telegram)
        │  « Daft Punk – One More Time », FLAC
        ▼
 MusicAmp ──► cherche le morceau (Deezer, MusicBrainz, SoundCloud,
        │      YouTube Music, Beatport, Bandcamp)
        │
        ├──► slskd (Soulseek) : trouve les fichiers, choisit la meilleure
        │                       source et lance le téléchargement
        ├──► Beets : tags, pochette, renommage, rangement
        └──► Plex, Jellyfin ou Navidrome : rescan → le morceau apparaît
                       dans ton lecteur (Plexamp, appli Jellyfin, Subsonic…)
```

Si rien n'est trouvé, la demande est gardée dans la liste **Échecs** et réessayée automatiquement plus tard.

---

## Fonctionnalités

### 🔎 Recherche
- **Recherche unifiée** sur Deezer, MusicBrainz, SoundCloud, YouTube Music, Beatport et Bandcamp, résultats fusionnés et dédoublonnés.
- **Par lien** : colle un lien Spotify, Deezer, YouTube, Apple Music, Tidal, SoundCloud, Shazam… et l'appli retrouve le morceau.
- **Recherche avancée** (MusicBrainz) : artiste, titre, album, label, genre, pays, fourchette d'années, type de sortie, live ou non.
- **Mode électro** : filtres label, genre (liste Beatport), BPM et tonalité (notation Camelot, tonalités compatibles) ; plusieurs valeurs possibles (OU).
- Pages **artiste** et **album**, extraits audio, choix de la qualité : **FLAC**, **MP3 320 kbps** ou **< 320 kbps**.

### ⬇️ Téléchargement (via slskd / Soulseek)
- Choix automatique de la meilleure source : qualité exacte demandée, vitesse, file d'attente, liste noire temporaire des sources défaillantes.
- Recherches de repli (titre simplifié, sans « feat. », etc.) quand la première ne donne rien.
- Suivi en temps réel (progression, vitesse), notifications à l'écran. Chaque étape est affichée telle qu'elle est : en file chez la source (place, attente estimée), demande envoyée, connexion à la source, démarrage, en cours ; sans données reçues, l'heure d'abandon de la source.
- **Historique** : retrouver ses téléchargements, les ajouter à une **playlist** (Plex, Jellyfin ou Navidrome), les changer de bibliothèque, les supprimer.
- **Échecs** : relance automatique (rythme progressif ou délai fixe, nombre d'essais limité ou sans limite ; un repli de qualité ne vaut que pour l'essai en cours), relance manuelle, « relancer pour X essais », sélection multiple, modification du texte de recherche ou de la qualité.
- **Résumé des échecs** par mail et/ou Telegram (téléchargés, en attente, abandonnés), à la fréquence voulue, regroupé par profil.
- **Import par lot** : une liste de recherches (CSV, JSON ou texte) traitée plusieurs à la fois, même page fermée.
- **API pour d'autres applications** : avec une clé (Réglages › Sécurité), une autre appli du serveur peut chercher et faire télécharger des morceaux — par exemple [fadarr](https://github.com/mauvestudio/fadarr) et son bouton « Trouver en ligne ».
- **Envoi de fichiers** depuis l'ordinateur : ils passent par Beets et arrivent dans la bibliothèque comme un téléchargement.

### 📚 Bibliothèque
- **Beets** : tags, pochettes intégrées, nommage des dossiers et fichiers personnalisable.
- **Profils de bibliothèque** : plusieurs dossiers / bibliothèques du serveur (ex. « Musique » et « Électro »), chacun avec son nommage Beets, sa couleur et son nom d'application ; changement rapide depuis l'accueil.
- **Plex, Jellyfin ou Navidrome** (au choix pour chaque bibliothèque) : rescan automatique après chaque import, playlists. Tout fonctionne de la même façon avec les trois.
- **Lecteur** (`/player`, rubrique « Lecteur » de l'en-tête) : écouter sa bibliothèque Plex, Jellyfin ou Navidrome comme dans Deezer ou Spotify (accueil, recherche, bibliothèque, albums, artistes, playlists, file d'attente, aléatoire, répétition, écran « En cours »). S'installe comme une application sur le téléphone ou l'ordinateur ; commandes sur l'écran verrouillé ; les écoutes sont comptées par le serveur ; playlists gardées sur l'appareil pour une écoute hors ligne ; thème propre ou synchronisé avec le site, mode clair / sombre automatique selon l'heure. « Trouver en ligne » pour ajouter un titre absent de la bibliothèque, lecture automatique en fin de file, qualité du fichier affichée, cœur « titres aimés », bibliothèque choisie par appareil quand il y a plusieurs profils.
- **Extension de navigateur** (projet séparé « musicamp-extension », Chrome, Edge, Firefox) : envoie le morceau de la page (YouTube, SoundCloud, Bandcamp…) à MusicAmp en un clic, par l'API externe (`/api/ext/v1`) et une clé d'API.
- **Outil Playlists** (page Outils) : créer, renommer, supprimer et consulter les playlists du serveur, et les remplir en cherchant dans la bibliothèque (une case par playlist pour chaque titre).
- **Page Outils** (gestion de la bibliothèque et logs) : albums éclatés, fichiers hors Beets, doublons de qualité, tags incomplets, pochettes manquantes, dossiers sans musique ; actions Beets (statistiques, recherche, mise à jour, rangement, modification…) ; outils du serveur (comparaison Beets / serveur, doublons, scans, entretien, playlists) ; diagnostics (dont « Fichiers restés dans les téléchargements », en lecture seule). Tout se lance depuis la page, avec la sortie en direct, en deux temps (analyse puis application) pour ce qui modifie. « Doublons de morceaux » repère le même morceau rangé dans plusieurs albums, singles ou compilations (fichiers hors Beets compris) et te laisse choisir les exemplaires à garder. Un plugin peut ajouter ses propres outils à cette page, ou changer ceux de l'application (voir `docs/PLUGINS.md`, « Page Outils »). Les outils sont rangés par but (Playlists, Doublons, Nettoyage, Infos, Synchro, Beets, Diagnostic) ; chaque carte dit où elle agit (fichiers, Beets, serveur, Deezer). Pour les albums éclatés, on peut choisir au crayon le dossier gardé et corriger l'album, l'artiste et l'année avant de réunir.

### 🤖 Bot Telegram
- Envoie un lien ou « artiste titre » au bot, choisis le résultat et la qualité : le téléchargement part. Liste blanche des conversations autorisées.

### ⚙️ Réglages (dans l'interface)
- Page de connexion au thème du site, sessions par appareil (liste et fermeture à distance), vérification anti-robot après plusieurs échecs, conversations Telegram autorisées, politique de sécurité.
- Cache des pochettes, choix des sources (peers), relance des échecs, résumé par mail (serveur SMTP intégré, sans dépendance).
- **Veille automatique de slskd** : déconnexion de Soulseek quand plus personne n'est sur le site, reconnexion au retour.
- Apparence : couleur d'accentuation, nom de l'application, thème clair / sombre.

### 🔒 Sécurité
- Authentification sur tout le site (pages, API, temps réel), blocage après échecs répétés, protection CSRF, limitation de débit, en-têtes de sécurité, proxys d'images limités aux sites musicaux connus.

---

## Installation rapide

Prérequis : un serveur Linux avec **Docker** et **Docker Compose**. Le serveur multimédia (Plex, Jellyfin ou Navidrome), Telegram et le reste sont facultatifs.

```bash
git clone https://github.com/TON_PSEUDO/MusicAmp.git
cd MusicAmp
./installer.sh
```

Le script pose **deux questions** (port du site, dossier de ta bibliothèque musicale), lance MusicAmp et slskd, puis affiche l'adresse du site et un **code d'installation**. Ouvre l'adresse : un assistant te demande le code, puis ton compte, ton compte Soulseek, ton serveur multimédia (Plex, Jellyfin ou Navidrome), Telegram… et teste chaque réglage. Aucun fichier à modifier.

Le script n'écrit que dans ce dossier et refuse de remplacer quoi que ce soit d'existant (docker-compose, conteneur du même nom, port déjà pris).


> **Installé avant la 2.0 ?** Le conteneur s'appelle `music-automation` (installation manuelle) ou `music-app` (installer.sh). Rien à changer : tout fonctionne avec ces noms. Dans les commandes de la documentation, remplace simplement `musicamp` par le nom de ton conteneur.

👉 Détails, installation manuelle et **toutes les variables** : **[docs/INSTALLATION.md](docs/INSTALLATION.md)**

---

## Documentation

| Document | Contenu |
|---|---|
| [docs/INSTALLATION.md](docs/INSTALLATION.md) | Installation pas à pas, toutes les variables d'environnement, mise à jour, dépannage |
| [SECURITE.md](SECURITE.md) | Mise en route de la sécurité : connexion, HTTPS, Telegram, CSP |
| [CHANGELOG.md](CHANGELOG.md) | Nouveautés de chaque version |

---

## Sécurité

Si le site est accessible depuis Internet : active la connexion (`AUTH_USER` / `AUTH_PASSWORD`), mets-le derrière un reverse proxy **HTTPS** (Caddy, Nginx Proxy Manager, Traefik) ou, mieux, un VPN (WireGuard, Tailscale). Détails dans [SECURITE.md](SECURITE.md).

Ne publie jamais ton fichier `.env` ni le dossier `data/` : ils contiennent tes mots de passe et clés.

---

## Avertissement

Cet outil automatise des logiciels existants (slskd, Beets, Plex, Jellyfin, Navidrome). Tu es seul responsable de ce que tu télécharges : respecte le droit d'auteur et les conditions d'utilisation des services utilisés. Soutiens les artistes — achète leur musique (Bandcamp, Beatport, Qobuz…).

<!-- Licence : choisis-en une sur GitHub (Add file > Create new file > nommer « LICENSE » > « Choose a license template »), puis ajoute ici : « Distribué sous licence MIT » par exemple. -->
