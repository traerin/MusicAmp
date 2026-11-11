# Music App — repères pour travailler sur le code

Ce fichier est lu automatiquement par Claude Code (et utile à toute personne ou tout agent qui reprend le code).

## Langue et ton

- Tout est en français : interface, messages, logs, commentaires, documentation.
- Textes d'interface clairs, humains et concis.

## Architecture en bref

- Serveur Node/Express dans `src/` (point d'entrée `src/index.js`, routes dans `src/routes.js`).
  Téléchargements Soulseek dans `src/downloads/` (un fichier par étape, voir l'en-tête de `src/downloader.js`).
- Site en une page dans `public/` : `public/js/router.js` affiche les vues de `public/views/*.html`.
  Version légère sans bibliothèque dans `public/lite/`.
- Données dans `data/` (jamais dans Git, jamais dans les livraisons).
- Docker : le dossier du projet est monté dans le conteneur `music-automation` (`/app`).

## États (`status`) : passer par `transition()`

Les objets qui changent d'état (échecs, demandes de l'API externe, lignes d'import, analyses de sets, envois de
fichiers, pistes d'album, transferts…) sont décrits dans **`src/stateMachines.js`**, la seule source de vérité :
états, libellés, passages autorisés, comportement au redémarrage. Vue lisible : `docs/ETATS.md` (générée).

- Changer un état : `transition('machine', objet, 'état')`, jamais `objet.status = 'état'`.
- Nouvel état ou nouveau passage : le déclarer d'abord dans `src/stateMachines.js`, puis mettre à jour les pages
  listées dans `shownIn`.
- Ensuite : `npm run check:states` (doit afficher ✓) et `npm run docs:states` (régénère `docs/ETATS.md`).
- Un passage non déclaré n'est jamais bloqué : il est signalé dans les logs par `⚠️ [États]`.

## Plugins

Contrat public décrit dans `docs/PLUGINS.md` (serveur : `src/plugins.js`, navigateur : `public/js/plugins.js`).
Tout ce qui y est décrit doit rester compatible ; un changement incompatible augmente `API_VERSION`.

## Avant de livrer

- `npm run check:states`.
- Vérifier l'affichage à 390 px et 1100 px de large, sans débordement, en thème clair et sombre.
- Après un changement de classes Tailwind dans les pages : `npm run build:css` (régénère `public/css/tailwind.css`).
- Changements notés dans `CHANGELOG.md`, dans la section de la prochaine version.
- Ne jamais afficher ni écrire de jetons ou de mots de passe ; ne jamais livrer `data/` ni `.env`.
