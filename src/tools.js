/**
 * Page « Outils » : gestion de la bibliothèque depuis le navigateur.
 *
 * Ce fichier contient :
 *   - le REGISTRE des outils (scripts de scripts/, actions Beets, outils du serveur multimédia, diagnostics) : pour chacun,
 *     ses champs, ses actions (« Analyser », « Appliquer »…) et la commande lancée, construite ici à partir de valeurs
 *     vérifiées (jamais une ligne de commande tapée dans la page) ;
 *   - le LANCEUR : un seul outil à la fois, sortie envoyée en direct aux pages ouvertes (Socket.IO « tools:lines » et
 *     « tools:job »), bouton Arrêter, sortie complète gardée dans data/tools/runs/ (téléchargeable) ;
 *   - les ROUTES /api/tools/….
 *
 * Sécurité de la bibliothèque :
 *   - une action qui modifie est refusée pendant un téléchargement ou un rangement, et passe dans la même file que les
 *     imports Beets (runBeetsExclusive) : jamais deux écritures Beets en même temps ;
 *   - une action « après analyse » (ex. « Réunir les albums sûrs ») n'est possible qu'après une analyse réussie du même
 *     outil, sur la même bibliothèque, plus récente que la dernière application.
 *
 * Les scripts terminent par une ligne « @@résumé {"level","text",…} » : c'est le résumé affiché sur la carte de l'outil.
 */
const i18n = require('./i18n');
const path = require('path');
const express = require('express');
const fs = require('fs-extra');
const { spawn } = require('child_process');
const { log } = require('./logger');
const { HttpError } = require('./helpers');
const { transition } = require('./stateMachines');
const profiles = require('./libraryProfiles');
const mediaServer = require('./mediaServer');
const { resultsFor, HAS_RESULTS } = require('./toolResults');

const ROOT_DIR = path.join(__dirname, '..');
const config = require('./config');
const DATA_DIR = process.env.TOOLS_DIR || path.join(ROOT_DIR, 'data', 'tools');
const RUNS_DIR = path.join(DATA_DIR, 'runs');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const KEEP_RUNS = 60;
const MAX_LINES = 5000; // lignes gardées en mémoire pour la page (le fichier de la course garde tout)
const script = (name) => path.join(ROOT_DIR, 'scripts', name);

// =============================================================================
// Registre
// =============================================================================

/** Champ texte libre, passé en VALEUR d'option (jamais en option) : on refuse ce qui commence par « - ». */
const text = (name, label, extra = {}) => ({ name, type: 'text', label, ...extra });
const check = (name, label, extra = {}) => ({ name, type: 'checkbox', label, ...extra });
const select = (name, label, options, extra = {}) => ({ name, type: 'select', label, options, ...extra });

/** Arguments communs aux scripts qui connaissent les profils. */
const profArgs = (p) => ['--profil', p.id];
const opt = (flag, value) => (value ? [flag, value] : []);
const yes = (flag, on) => (on ? [flag] : []);

/** Découpe une requête Beets en arguments (« artist:Air "album:Moon Safari" » -> ['artist:Air', 'album:Moon Safari']). */
function splitQuery(q) {
  const out = [];
  // Un mot peut contenir un passage entre guillemets : album:"Moon Safari" -> album:Moon Safari
  for (const m of String(q || '').matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)) out.push(m[0].replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b));
  return out.filter(Boolean);
}
/** « champ=valeur ; champ=valeur » -> ['champ=valeur', …] (champs simples ; jamais path ni id). */
function splitAssignments(s) {
  const parts = String(s || '').split(/\s*;\s*|\n/).map((x) => x.trim()).filter(Boolean);
  if (!parts.length) throw new HttpError(400, i18n.t('tools.enter_at_least_one_change_field'));
  for (const p of parts) {
    const m = p.match(/^([a-z_]+)!?=/);
    if (!m) throw new HttpError(400, `${i18n.t('tools.change_can_t_be_read_x', p)}`);
    if (['path', 'id', 'album_id', 'mtime', 'added'].includes(m[1])) throw new HttpError(400, `${i18n.t('tools.the_x_field_can_t_be', m[1])}`);
  }
  return parts;
}
function requireQuery(q) {
  const args = splitQuery(q);
  if (!args.length) throw new HttpError(400, i18n.t('tools.enter_a_search_e_g_artist'));
  return args;
}

const node = (file, args) => ({ cmd: 'node', args: [script(file), ...args] });
const beet = (args, extra = {}) => ({ cmd: 'beet', args, ...extra });

/**
 * @typedef {object} ToolAction
 * @property {string} id
 * @property {string} label
 * @property {'read'|'write'} kind   write : modifie la bibliothèque, Beets ou le serveur (confirmation, refus pendant un téléchargement)
 * @property {string} [after]       id de l'action d'analyse qui doit avoir réussi juste avant
 * @property {string} [confirm]     texte de confirmation
 */
const TOOLS = [
  // Onglets : doublons (et albums éclatés), nettoyage, infos (et pochettes), sync (serveur et Deezer), beets (avancé), diag.
  // acts : où l'outil agit (files, beets, server, deezer), affiché sur sa carte.
  // ---------------------------------------------------------------- Bibliothèque
  {
    id: 'split-albums', playlists: true, group: 'doublons', acts: ['beets', 'files'], icon: 'fa-object-ungroup', title: 'Albums éclatés',
    description: 'Le même album rangé en plusieurs parties (deux dossiers, deux albums dans Beets, morceaux téléchargés seuls) : ton lecteur l\'affiche plusieurs fois.',
    fields: [text('only', 'Seulement…', { placeholder: 'artiste ou album (vide : tout)' }), { name: 'group', type: 'hidden', label: 'Album' }, { name: 'groups', type: 'hidden', label: 'Albums', max: 500000 }],
    actions: [
      { id: 'scan', label: 'Analyser', kind: 'read' },
      { id: 'apply', label: 'Réunir les albums prêts', kind: 'write', after: 'scan', confirm: 'Réunir les albums « prêts à réunir » ? Les albums « à vérifier » ne sont pas touchés. Annulable.' },
      // Un seul album, choisi dans les résultats (même « à vérifier ») : ne compte pas comme « l'application » de l'analyse
      { id: 'apply-group', label: 'Réunir cet album', kind: 'write', after: 'scan', partial: true, hidden: true },
      // Les albums cochés dans le résultat (clés séparées par des retours à la ligne)
      { id: 'apply-groups', label: 'Réunir les albums cochés', kind: 'write', after: 'scan', partial: true, hidden: true },
      { id: 'undo', label: 'Annuler la dernière réunion', kind: 'write', confirm: 'Remettre les albums comme avant la dernière réunion ?', available: splitUndoAvailable }
    ],
    run: (a, f, p) => (a === 'scan' ? node('split-albums.js', ['scan', ...profArgs(p), ...opt('--only', f.only)])
      : a === 'apply-group' ? node('split-albums.js', ['apply', '--yes', '--group', mustText(f.group, 'l\'album'), ...profArgs(p)])
        : a === 'apply-groups' ? node('split-albums.js', ['apply', '--yes', '--groups-file', groupsFile(f.groups), ...profArgs(p)])
        : node('split-albums.js', [a, '--yes', ...profArgs(p), ...(a === 'apply' ? opt('--only', f.only) : [])]))
  },
  ...[
    ['dupes', 'fa-clone', 'Doublons de qualité', 'Le même morceau du même album en plusieurs fichiers (ex. MP3 et FLAC). Le meilleur reste, les autres partent dans « .a-supprimer ». Retire aussi les entrées Beets en double.', 'Mettre de côté', 'Mettre de côté les exemplaires en trop et nettoyer les entrées Beets en double ? Rien n\'est effacé.'],
    ['songs', 'fa-clone', 'Doublons de morceaux', 'Le même morceau dans plusieurs albums, singles ou compilations, fichiers hors Beets compris. Tu choisis l\'exemplaire à garder, les autres partent dans « .a-supprimer ».', null],
    ['zerofiles', 'fa-file-circle-xmark', 'Fichiers vides', 'Fichiers audio de 0 octet ou remplis de zéros (téléchargement interrompu) : ils n\'ont pas de son. Ils partent dans « .a-supprimer » et sont retirés de Beets.', 'Mettre de côté', 'Mettre ces fichiers vides de côté et les retirer de Beets ? Rien n\'est effacé.'],
    ['ghosts', 'fa-ghost', 'Entrées fantômes', 'Morceaux que Beets connaît encore alors que leur fichier n\'existe plus.', 'Retirer de Beets', 'Retirer ces entrées de Beets ? Aucun fichier n\'est touché.'],
    ['untracked', 'fa-file-circle-question', 'Fichiers hors Beets', 'Musique sur le disque que Beets ne connaît pas. L\'outil ne la voit pas et risque de la retélécharger.', 'Importer sur place', 'Importer ces dossiers dans Beets, sans les déplacer ni les renommer ?'],
    ['emptydirs', 'fa-folder-open', 'Dossiers sans musique', 'Dossiers vides, ou qui ne contiennent plus qu\'une pochette ou des fichiers annexes.', 'Mettre de côté', 'Mettre ces dossiers de côté ? Rien n\'est effacé.'],
    ['tags', 'fa-tags', 'Tags incomplets', 'Morceaux sans artiste, sans titre, avec un titre du genre « Piste 03 », sans album, sans numéro ou sans année.', null],
    ['incomplete', 'fa-compact-disc', 'Albums incomplets', 'Albums auxquels il manque des morceaux, d\'après leur liste officielle (MusicBrainz ou Deezer). Tu coches ceux à récupérer et tu les envoies à l\'Import par lot, qui les télécharge.', null],
    ['covers', 'fa-image', 'Albums sans pochette', 'Albums sans image de pochette, ni dans Beets ni dans leur dossier.', 'Chercher les pochettes', 'Chercher les pochettes manquantes ?']
  ].map(([check, icon, title, description, applyLabel, confirm]) => ({
    id: `health-${check}`, icon, title, description, playlists: check === 'dupes' || check === 'songs',
    group: { dupes: 'doublons', songs: 'doublons', tags: 'infos', covers: 'infos', incomplete: 'infos' }[check] || 'nettoyage',
    acts: { untracked: ['files', 'beets'], ghosts: ['beets'], dupes: ['files', 'beets'], songs: ['files', 'beets'], tags: ['beets'], incomplete: ['beets', 'deezer'], covers: ['beets', 'files'], zerofiles: ['files', 'beets'], emptydirs: ['files'] }[check],
    fields: [text('only', 'Seulement…', { placeholder: 'chemin, artiste ou album (vide : tout)' }),
      ...(check === 'songs' ? [{ name: 'groups', type: 'hidden', label: 'Morceaux', max: 190000 }] : []),
      ...(check === 'tags' ? [{ name: 'groups', type: 'hidden', label: 'Morceaux', max: 190000 }, { name: 'edits', type: 'hidden', label: 'Saisies', max: 500000 }] : [])],
    actions: [{ id: 'scan', label: 'Analyser', kind: 'read' }, ...(applyLabel ? [{ id: 'apply', label: applyLabel, kind: 'write', after: 'scan', confirm }] : []),
      // Doublons de morceaux : seulement depuis le résultat (exemplaires à garder choisis morceau par morceau)
      ...(check === 'songs' ? [{ id: 'apply-groups', label: 'Mettre de côté les exemplaires non gardés', kind: 'write', after: 'scan', partial: true, hidden: true }] : []),
      // Tags incomplets : corrigés morceau par morceau depuis le résultat (champs à remplir), ou laissés ; annulable
      ...(check === 'tags' ? [{ id: 'fix-tags', label: 'Appliquer les tags tapés', kind: 'write', after: 'scan', partial: true, afterApply: true, hidden: true },
        { id: 'skip-tags', label: 'Ignorer les morceaux choisis', kind: 'write', after: 'scan', partial: true, afterApply: true, hidden: true },
        { id: 'undo-tags', label: 'Annuler la dernière correction', kind: 'write', confirm: 'Remettre les tags corrigés en dernier comme avant ?' }] : [])
    ],
    run: (a, f, p) => (a === 'scan' ? node('library-health.js', ['scan', check, ...profArgs(p), ...opt('--only', f.only)])
      : a === 'apply-groups' ? node('library-health.js', ['apply', check, '--yes', '--groups-file', songsFile(f.groups), ...profArgs(p)])
        : a === 'fix-tags' ? node('library-health.js', ['apply', 'tags', '--yes', '--edits-file', editsFile(f.edits), ...profArgs(p)])
          : a === 'skip-tags' ? node('library-health.js', ['apply', 'tags-skip', '--yes', '--groups-file', groupsFile(f.groups), ...profArgs(p)])
            : a === 'undo-tags' ? node('library-health.js', ['apply', 'tags-undo', '--yes', ...profArgs(p)])
        : node('library-health.js', ['apply', check, '--yes', ...profArgs(p)]))
  })),
  {
    // Page « Pochettes » : tout ce qui est à revoir (pochettes repérées par « Nettoyage des tags », albums sans pochette),
    // avec l'envoi de sa propre image
    id: 'cover-manager', group: 'infos', acts: ['files'], icon: 'fa-image', title: 'Pochettes',
    description: 'Toutes les pochettes à revoir au même endroit : albums sans pochette (d\'après les fichiers, dans Beets ou non), images publicitaires, pochettes différentes de l\'officielle. Pour chacune : garder, prendre celle trouvée, ou envoyer la tienne. « Chercher un album » trouve aussi un album qui a déjà une pochette, pour la changer.',
    fields: [text('only', 'Chercher un album…', { placeholder: 'artiste, album ou dossier (facultatif)' }),
      { name: 'dir', type: 'hidden', label: 'Dossier', max: 4096 }, { name: 'upload', type: 'hidden', label: 'Image', max: 100 },
      { name: 'files', type: 'hidden', label: 'Morceaux', max: 100 }], // liste des fichiers de l'album (jeton, voir coverFiles)
    actions: [
      { id: 'scan', label: 'Analyser', kind: 'read' },
      { id: 'cover-set', label: 'Mettre ma pochette', kind: 'write', partial: true, hidden: true }
    ],
    run: (a, f, p) => (a === 'scan' ? node('library-cleanup.js', ['covers-scan', '--dir', p.musicDir, ...opt('--only', f.only)])
      : node('library-cleanup.js', ['set-cover', '--dir', p.musicDir, '--album', albumDirOf(f.dir, p), '--image', uploadedCover(f.upload), ...(f.files ? ['--files', coverFiles(f.files)] : [])]))
  },
  {
    id: 'health-trash', group: 'nettoyage', acts: ['files'], icon: 'fa-trash-can', title: 'Vider « .a-supprimer »',
    description: 'Efface définitivement ce que les outils ont mis de côté. Refusé tant que Beets attend encore un de ces fichiers.',
    fields: [],
    actions: [{ id: 'purge', label: 'Vider « .a-supprimer »', kind: 'write', confirm: 'Effacer définitivement le contenu du dossier « .a-supprimer » ?' }],
    run: (a, f, p) => node('library-health.js', ['apply', 'purge', '--yes', ...profArgs(p)])
  },
  {
    id: 'library-audit', playlists: true, group: 'infos', acts: ['files', 'beets'], icon: 'fa-compact-disc', title: 'Audit des albums (MusicBrainz)',
    description: 'Vérifie le rangement Artiste / Album (Année) / numéro - titre, identifie chaque album sur MusicBrainz pour corriger les tags, puis renomme et déplace les fichiers. Long sur une grande bibliothèque : commence par un artiste.',
    fields: [text('only', 'Seulement…', { placeholder: 'artiste ou dossier' }), check('noMb', 'Sans MusicBrainz (chemins seulement)'),
      { name: 'groups', type: 'hidden', label: 'Albums', max: 500000 }, { name: 'edits', type: 'hidden', label: 'Saisies', max: 500000 }],
    actions: [
      { id: 'scan', label: 'Analyser', kind: 'read' },
      { id: 'apply', label: 'Appliquer', kind: 'write', after: 'scan', confirm: 'Écrire les tags et déplacer les fichiers selon le dernier plan ? Un journal permet d\'annuler.' },
      { id: 'undo', label: 'Annuler la dernière application', kind: 'write', confirm: 'Remettre fichiers et tags comme avant la dernière application ?' },
      // Vue « Résultats » : albums « à vérifier à la main » complétés ou laissés
      { id: 'review-fill', label: 'Appliquer les tags tapés', kind: 'write', after: 'scan', partial: true, afterApply: true, hidden: true },
      { id: 'review-skip', label: 'Laisser les albums choisis', kind: 'write', after: 'scan', partial: true, afterApply: true, hidden: true }
    ],
    run: (a, f, p) => a === 'review-fill' ? node('library-audit.js', ['apply', '--yes', '--edits-file', editsFile(f.edits)])
      : a === 'review-skip' ? node('library-audit.js', ['skip', '--groups-file', groupsFile(f.groups)])
        : node('library-audit.js', a === 'scan' ? ['scan', '--dir', p.musicDir, ...opt('--artist', f.only), ...yes('--no-musicbrainz', f.noMb)] : [a, '--yes', ...(a === 'apply' ? opt('--only', f.only) : [])])
  },
  {
    id: 'library-cleanup', playlists: true, group: 'infos', acts: ['files', 'beets'], icon: 'fa-broom', title: 'Nettoyage des tags',
    description: "Dossiers au nom d'un site (« www.… ») ou « Various Artists », préfixes de logiciels de DJ (« 9A - 130 - Artiste ») : retire les adresses et préfixes des tags, remplace les images publicitaires des sites par la vraie pochette (Deezer, Apple Music, Cover Art Archive), retrouve artiste et titre (tags, nom du fichier, reconnaissance du son), puis range les morceaux.",
    fields: [text('only', 'Seulement…', { placeholder: 'nom de dossier' }), check('everywhere', "Chercher aussi dans toute la bibliothèque (adresses de sites, préfixes de DJ, pochettes publicitaires)"), check('covers', 'Vérifier toutes les pochettes (comparées à la pochette officielle ; plus long)'), check('noShazam', 'Sans reconnaissance du son'), { name: 'groups', type: 'hidden', label: 'Albums', max: 500000 }, { name: 'edits', type: 'hidden', label: 'Saisies', max: 500000 }],
    actions: [
      { id: 'scan', label: 'Analyser', kind: 'read' },
      { id: 'apply', label: 'Appliquer', kind: 'write', after: 'scan', confirm: 'Corriger et ranger les morceaux « sûrs » et « probables » du dernier plan ? Un journal permet d\'annuler.' },
      { id: 'undo', label: 'Annuler la dernière application', kind: 'write', confirm: 'Remettre les morceaux comme avant la dernière application ?' },
      { id: 'playlists', label: 'Remettre dans les playlists', kind: 'write', confirm: 'Remettre dans leurs playlists (titres aimés compris) les morceaux rangés par la dernière application ?' },
      // Vue « Résultats » : pochettes choisies une par une (ou cochées)
      { id: 'covers-replace', label: 'Remplacer les pochettes choisies', kind: 'write', after: 'scan', partial: true, afterApply: true, hidden: true },
      { id: 'covers-keep', label: 'Garder les pochettes actuelles', kind: 'write', after: 'scan', partial: true, afterApply: true, hidden: true },
      { id: 'tags-apply', label: 'Appliquer les morceaux choisis', kind: 'write', after: 'scan', partial: true, afterApply: true, hidden: true },
      { id: 'tags-skip', label: 'Ignorer les morceaux choisis', kind: 'write', after: 'scan', partial: true, afterApply: true, hidden: true },
      { id: 'tags-fill', label: 'Appliquer les tags tapés', kind: 'write', after: 'scan', partial: true, afterApply: true, hidden: true },
      { id: 'dupes-aside', label: 'Mettre les doublons de côté', kind: 'write', after: 'scan', partial: true, afterApply: true, hidden: true }
    ],
    run: (a, f, p) => a === 'tags-fill' ? node('library-cleanup.js', ['apply', '--yes', '--edits-file', editsFile(f.edits)])
      : a === 'dupes-aside' ? node('library-cleanup.js', ['aside', '--covers-file', groupsFile(f.groups)])
      : a === 'covers-replace' || a === 'tags-apply' ? node('library-cleanup.js', ['apply', '--yes', '--covers-file', groupsFile(f.groups)])
      : a === 'covers-keep' || a === 'tags-skip' ? node('library-cleanup.js', ['keep-covers', '--covers-file', groupsFile(f.groups)])
        : node('library-cleanup.js', a === 'scan' ? ['scan', '--dir', p.musicDir, ...opt('--only', f.only), ...yes('--partout', f.everywhere), ...yes('--pochettes', f.covers), ...yes('--no-shazam', f.noShazam)] : [a, '--yes'])
  },
  {
    // Genres : aperçu (aucune écriture), puis application du dernier aperçu tel quel. Seul le champ « genre » change
    // (beet modify -a -M : ni les autres tags, ni les chemins, ni les pochettes). Voir scripts/beets-genres.js.
    id: 'beets-genres', group: 'beets', acts: ['beets'], icon: 'fa-tags', title: 'Genres',
    description: 'Complète, met à jour, remplace ou normalise les genres (MusicBrainz, puis Deezer). Un aperçu montre chaque album, avant → après ; rien n\'est écrit avant « Appliquer ». Seul le genre change : ni les autres tags, ni les fichiers, ni les pochettes.',
    fields: [
      text('query', 'Portée (recherche Beets)', { placeholder: 'vide : toute la bibliothèque ; artist:Air ; album:"Moon Safari"' }),
      select('strategy', 'Stratégie', [['fill', 'Compléter les genres manquants'], ['add', 'Mettre à jour (ajouter aux genres présents)'], ['replace', 'Remplacer les genres présents'], ['normalize', 'Normaliser seulement (sans recherche en ligne)']]),
      select('source', 'Source', [['mb-deezer', 'MusicBrainz, puis Deezer'], ['mb', 'MusicBrainz'], ['deezer', 'Deezer']]),
      select('max', 'Genres par album', [['1', '1'], ['2', '2'], ['3', '3']])
    ],
    actions: [{ id: 'scan', label: 'Aperçu', kind: 'read' }, { id: 'apply', label: 'Appliquer', kind: 'write', after: 'scan', confirm: 'Écrire ces genres dans Beets et dans les fichiers ? Seul le genre change.' }],
    run: (a, f, p) => node('beets-genres.js', a === 'scan'
      ? ['scan', ...opt('--query', f.query), ...opt('--strategy', f.strategy), ...opt('--source', f.source), ...opt('--max', f.max), ...profArgs(p)]
      : ['apply', '--yes', ...profArgs(p)])
  },
  // ---------------------------------------------------------------- Beets
  {
    id: 'beet-stats', group: 'beets', acts: ['beets'], icon: 'fa-chart-simple', title: 'Statistiques',
    description: 'Nombre de morceaux, d\'artistes et d\'albums, durée et taille de la bibliothèque connue de Beets.',
    fields: [text('query', 'Recherche', { placeholder: 'vide : toute la bibliothèque' }), check('exact', 'Taille et durée exactes (plus long)')],
    actions: [{ id: 'run', label: 'Afficher', kind: 'read' }],
    run: (a, f) => beet(['stats', ...yes('-e', f.exact), ...splitQuery(f.query)])
  },
  {
    id: 'beet-ls', group: 'beets', acts: ['beets'], icon: 'fa-magnifying-glass', title: 'Chercher dans Beets',
    description: 'Ce que Beets connaît : morceaux ou albums qui correspondent à une recherche (ex. artist:Air, album:"Moon Safari", year:2020, format:MP3).',
    fields: [text('query', 'Recherche', { placeholder: 'artist:Air album:"Moon Safari"', required: true }), check('albums', 'Albums plutôt que morceaux'), check('paths', 'Afficher les chemins')],
    actions: [{ id: 'run', label: 'Chercher', kind: 'read' }],
    run: (a, f) => beet(['ls', ...yes('-a', f.albums), ...(f.paths ? ['-p'] : []), ...requireQuery(f.query)])
  },
  {
    id: 'beet-update', group: 'beets', acts: ['beets'], icon: 'fa-arrows-rotate', title: 'Mettre la base à jour',
    description: 'Après des changements faits à la main (tags modifiés, fichiers déplacés ou supprimés) : Beets relit les fichiers et met sa base à jour.',
    fields: [text('query', 'Recherche', { placeholder: 'vide : toute la bibliothèque' })],
    actions: [{ id: 'scan', label: 'Simuler', kind: 'read' }, { id: 'apply', label: 'Mettre à jour', kind: 'write', after: 'scan', confirm: 'Mettre la base Beets à jour d\'après les fichiers ?' }],
    run: (a, f) => beet(['update', ...(a === 'scan' ? ['-p'] : []), ...splitQuery(f.query)])
  },
  {
    id: 'beet-move', group: 'beets', acts: ['beets'], icon: 'fa-folder-tree', title: 'Ranger les fichiers',
    description: 'Déplace et renomme les fichiers selon ta règle de nommage (Artiste / Album (Année) / numéro - titre).',
    fields: [text('query', 'Recherche', { placeholder: 'vide : toute la bibliothèque' })],
    actions: [{ id: 'scan', label: 'Simuler', kind: 'read' }, { id: 'apply', label: 'Ranger', kind: 'write', after: 'scan', confirm: 'Déplacer et renommer les fichiers selon ta règle de nommage ?' }],
    run: (a, f) => beet(['move', ...(a === 'scan' ? ['-p'] : []), ...splitQuery(f.query)])
  },
  {
    id: 'beet-write', group: 'beets', acts: ['beets'], icon: 'fa-pen-to-square', title: 'Réécrire les tags',
    description: 'Écrit dans les fichiers les informations de la base Beets (utile si un autre logiciel a changé les tags).',
    fields: [text('query', 'Recherche', { placeholder: 'vide : toute la bibliothèque' })],
    actions: [{ id: 'scan', label: 'Simuler', kind: 'read' }, { id: 'apply', label: 'Réécrire', kind: 'write', after: 'scan', confirm: 'Réécrire les tags des fichiers d\'après la base Beets ?' }],
    run: (a, f) => beet(['write', ...(a === 'scan' ? ['-p'] : []), ...splitQuery(f.query)])
  },
  {
    id: 'beet-modify', group: 'beets', acts: ['beets'], icon: 'fa-pen', title: 'Modifier des morceaux ou un album',
    description: 'Change un champ (album, artiste, année, numéro…) pour tout ce qui correspond à la recherche ; Beets réécrit les tags et range les fichiers. Ex. : album:"KIN LA BELLE" puis album=La Tanière 2.0.',
    fields: [text('query', 'Recherche', { placeholder: 'album:"KIN LA BELLE"', required: true }), text('set', 'Modifications', { placeholder: 'album=La Tanière 2.0 ; year=2026', required: true }), check('albums', 'Modifier au niveau de l\'album')],
    actions: [{ id: 'scan', label: 'Voir ce qui change', kind: 'read' }, { id: 'apply', label: 'Modifier', kind: 'write', after: 'scan', confirm: 'Appliquer ces modifications ? Les tags sont réécrits et les fichiers rangés.' }],
    run: (a, f) => {
      const q = requireQuery(f.query); const set = splitAssignments(f.set);
      return a === 'scan' ? beet(['ls', ...yes('-a', f.albums), ...q], { note: `Modifications prévues : ${set.join(' ; ')}` }) : beet(['modify', '-y', ...yes('-a', f.albums), ...q, ...set]);
    }
  },
  {
    id: 'beet-remove', group: 'beets', acts: ['beets'], icon: 'fa-eraser', title: 'Retirer de Beets',
    description: 'Retire de la base Beets ce qui correspond à la recherche, SANS supprimer les fichiers (ils deviennent « hors Beets »).',
    fields: [text('query', 'Recherche', { placeholder: 'path:/NAS/Musique/Ancien', required: true }), check('albums', 'Albums entiers')],
    actions: [{ id: 'scan', label: 'Voir ce qui sera retiré', kind: 'read' }, { id: 'apply', label: 'Retirer', kind: 'write', after: 'scan', confirm: 'Retirer ces entrées de la base Beets ? Les fichiers restent sur le disque.' }],
    run: (a, f) => beet([a === 'scan' ? 'ls' : 'remove', ...(a === 'scan' ? [] : ['-f']), ...yes('-a', f.albums), ...requireQuery(f.query)])
  },
  {
    id: 'beet-import', group: 'beets', acts: ['beets'], icon: 'fa-file-import', title: 'Importer un dossier sur place',
    description: 'Fait connaître à Beets un dossier de la bibliothèque, sans rien déplacer ni renommer et sans toucher aux tags.',
    fields: [text('dir', 'Dossier', { placeholder: 'chemin dans la bibliothèque', required: true })],
    actions: [{ id: 'apply', label: 'Importer', kind: 'write', confirm: 'Importer ce dossier dans Beets, sur place ?' }],
    run: (a, f, p) => node('library-health.js', ['apply', 'untracked', '--yes', '--dir', insideLibrary(f.dir, p), ...profArgs(p)])
  },
  {
    id: 'beet-fetchart', group: 'beets', acts: ['beets'], icon: 'fa-image', title: 'Chercher les pochettes',
    description: 'Cherche une pochette pour les albums qui n\'en ont pas (ou toutes, si « Remplacer »).',
    fields: [text('query', 'Recherche', { placeholder: 'vide : toute la bibliothèque' }), check('force', 'Remplacer aussi les pochettes existantes')],
    actions: [{ id: 'apply', label: 'Chercher', kind: 'write', confirm: 'Chercher les pochettes ?' }],
    run: (a, f) => beet(['fetchart', ...yes('-f', f.force), ...splitQuery(f.query)])
  },
  {
    id: 'beet-embedart', group: 'beets', acts: ['beets'], icon: 'fa-file-image', title: 'Intégrer les pochettes aux fichiers',
    description: 'Copie la pochette de chaque album dans ses fichiers (utile pour les lecteurs qui ne lisent pas cover.jpg).',
    fields: [text('query', 'Recherche', { placeholder: 'vide : toute la bibliothèque' })],
    actions: [{ id: 'apply', label: 'Intégrer', kind: 'write', confirm: 'Intégrer les pochettes dans les fichiers ?' }],
    run: (a, f) => beet(['embedart', ...splitQuery(f.query)], { stdin: 'y\n' })
  },
  {
    id: 'beet-scrub', group: 'beets', acts: ['beets'], icon: 'fa-soap', title: 'Nettoyer les tags inutiles',
    description: 'Retire des fichiers les tags que Beets ne gère pas (restes d\'autres logiciels, commentaires…), puis réécrit les tags connus.',
    fields: [text('query', 'Recherche', { placeholder: 'vide : toute la bibliothèque' })],
    actions: [{ id: 'apply', label: 'Nettoyer', kind: 'write', confirm: 'Nettoyer les tags des fichiers ?' }],
    run: (a, f) => beet(['scrub', ...splitQuery(f.query)])
  },

  // ---------------------------------------------------------------- Serveur (Plex / Jellyfin / Emby / Navidrome)
  ...[
    ['connexion', 'fa-plug', 'Connexion', 'Vérifie que le serveur répond, que la bibliothèque du profil existe et ce qu\'il en voit.', 'read', 'Vérifier'],
    ['comparer', 'fa-scale-unbalanced', 'Beets et serveur comparés', 'Albums que le serveur ne montre pas, albums du serveur inconnus de Beets, nombres de morceaux différents.', 'read', 'Comparer'],
    ['doublons', 'fa-object-group', 'Albums en double sur le serveur', 'Albums que ton serveur affiche plusieurs fois. Commence par « Albums éclatés » : c\'est la cause la plus fréquente.', 'read', 'Analyser'],
    ['scanner', 'fa-rotate', 'Scanner', 'Demande au serveur de relire la bibliothèque.', 'action', 'Scanner'],
    ['actualiser', 'fa-wand-magic-sparkles', 'Actualiser les métadonnées', 'Pochettes et informations : de toute la bibliothèque, ou des albums et artistes qui contiennent ce texte.', 'action', 'Actualiser'],
    ['entretien', 'fa-screwdriver-wrench', 'Entretien', 'Tâches d\'entretien du serveur.', 'write', 'Lancer'],
    ['playlists', 'fa-list', 'Playlists', 'Playlists modifiables, nombre de morceaux, playlists vides.', 'read', 'Vérifier']
  ].map(([act, icon, title, description, kind, label]) => ({
    id: `server-${act}`, group: act === 'doublons' ? 'doublons' : 'sync', acts: ['server'], icon, title, description,
    fields: act === 'doublons' ? [{ name: 'album', type: 'hidden', label: 'Album' }, { name: 'keep', type: 'hidden', label: 'Artiste' }, { name: 'others', type: 'hidden', label: 'Autres artistes', max: 2000 }, { name: 'artist', type: 'hidden', label: 'Artiste de l\'album' }, { name: 'plan', type: 'hidden', label: 'Choix de la réunion', max: 20000 }]
      : act === 'actualiser' ? [text('search', 'Seulement…', { placeholder: 'artiste ou album (vide : tout)' })]
      : act === 'entretien' ? [select('task', 'Tâche', {
        plex: [['corbeille', 'Vider la corbeille'], ['nettoyer', 'Nettoyer les fichiers inutiles'], ['optimiser', 'Optimiser la base']],
        jellyfin: [['RefreshLibrary', 'Analyser la médiathèque'], ['CleanCollectionsAndPlaylists', 'Nettoyer collections et playlists'], ['DeleteCacheFiles', 'Vider le cache']],
        // Emby : mêmes clés de tâches planifiées que Jellyfin (Jellyfin en vient), sans « Nettoyer collections et playlists »
        emby: [['RefreshLibrary', 'Analyser la médiathèque'], ['DeleteCacheFiles', 'Vider le cache']],
        navidrome: [['scan-complet', 'Scan complet']]
      })] : [],
    // « Albums en double » : une analyse (vue « Résultat » ensuite), d'où l'action « scan » ; corrections lancées depuis le résultat
    actions: [{ id: act === 'doublons' ? 'scan' : 'run', label, kind: kind === 'write' ? 'write' : 'read', ...(kind === 'write' ? { confirm: 'Lancer cette tâche sur le serveur ?' } : {}) },
      ...(act === 'doublons' ? [
        { id: 'harmoniser', label: 'Mettre le même artiste d\'album', kind: 'write', partial: true, hidden: true },
        { id: 'reunir', label: 'Mettre le même nom d\'album', kind: 'write', partial: true, hidden: true },
        { id: 'reecrire', label: 'Réécrire les tags de l\'album', kind: 'write', partial: true, hidden: true }] : [])],
    run: (a, f, p) => (a === 'harmoniser' ? node('server-tools.js', ['harmoniser', ...profArgs(p), '--album', mustText(f.album, 'l\'album'), '--garder', mustText(f.keep, 'l\'artiste à garder'), '--autres', mustText(f.others, 'les autres artistes')])
      : a === 'reecrire' ? node('server-tools.js', ['reecrire', ...profArgs(p), '--album', mustText(f.album, 'l\'album')])
      : a === 'reunir' ? node('server-tools.js', ['reunir', ...profArgs(p), '--plan', reunirPlan(f.plan)])
        : node('server-tools.js', [act, ...profArgs(p), ...opt('--recherche', f.search), ...opt('--tache', f.task)]))
  })),
  {
    id: 'plex-merge', group: 'doublons', acts: ['server'], servers: ['plex'], icon: 'fa-code-merge', title: 'Fusion des albums en double (Plex)',
    description: 'À faire après « Albums éclatés ». Fusionne dans Plex les fiches d\'un même album, comme « Fusionner » dans Plex, sans toucher aux fichiers. Les fiches de deux artistes Plex différents sont seulement listées.',
    fields: [text('artist', 'Seulement l\'artiste…', { placeholder: 'vide : tous' })],
    actions: [{ id: 'scan', label: 'Simuler', kind: 'read' }, { id: 'apply', label: 'Fusionner', kind: 'write', after: 'scan', confirm: 'Fusionner les fiches en double dans Plex ?' },
      // Depuis « Albums en double sur le serveur » : les fiches d'un seul artiste, en un clic
      { id: 'apply-artist', label: 'Fusionner les fiches de cet artiste', kind: 'write', partial: true, hidden: true }],
    run: (a, f, p) => ({ ...node('plex-merge-albums.js', [...yes('--apply', a === 'apply' || a === 'apply-artist'), ...(a === 'apply-artist' ? ['--artist', mustText(f.artist, 'l\'artiste')] : opt('--artist', f.artist))]), env: { PLEX_SECTION_ID: String(p.sectionId || '') } })
  },
  {
    id: 'deezer-playlists', group: 'sync', acts: ['deezer', 'server'], servers: ['plex'], icon: 'fa-list-check', title: 'Playlists Deezer → Plex',
    description: 'Compare tes playlists Deezer publiques et tes playlists Plex : fichier des titres manquants (pour la page Import), puis ajout aux playlists Plex des titres présents dans la bibliothèque.',
    fields: [text('deezerId', 'Profil ou playlist Deezer', { placeholder: 'numéro du profil ou adresse de playlist', required: true }), text('only', 'Seulement la playlist…', { placeholder: 'nom (vide : toutes)' })],
    actions: [{ id: 'scan', label: 'Comparer', kind: 'read' }, { id: 'apply', label: 'Ajouter aux playlists Plex', kind: 'write', after: 'scan', confirm: 'Ajouter aux playlists Plex les titres présents dans la bibliothèque ?' }],
    output: 'data/deezer-playlists-manquants.json',
    run: (a, f, p) => ({ ...node('deezer-playlists.js', [deezerId(f.deezerId, true), ...opt('--only', f.only), ...yes('--add', a === 'apply')]), env: { PLEX_SECTION_ID: String(p.sectionId || '') } })
  },

  {
    id: 'deezer-missing', group: 'sync', acts: ['deezer'], icon: 'fa-heart', title: 'Likés Deezer manquants',
    description: 'Titres likés sur Deezer absents de ta bibliothèque : un fichier à charger dans la page Import (import par lot). Le profil Deezer doit être public.',
    fields: [text('deezerId', 'Profil Deezer', { placeholder: 'numéro ou adresse du profil', required: true }), select('quality', 'Qualité', [['', 'Celle de la page Import'], ['flac', 'Lossless'], ['320', '320k'], ['lower', '< 320k']])],
    actions: [{ id: 'run', label: 'Chercher', kind: 'read' }],
    output: 'data/deezer-manquants.json',
    run: (a, f) => node('deezer-missing.js', [deezerId(f.deezerId), ...opt('--quality', f.quality)])
  },

  // ---------------------------------------------------------------- Diagnostic
  {
    id: 'diag-sources', group: 'diag', icon: 'fa-satellite-dish', title: 'Sources de recherche',
    description: 'Interroge chaque source (Deezer, MusicBrainz, Bandcamp, Beatport…) avec la même recherche et montre ce qu\'elles répondent.',
    fields: [text('query', 'Recherche', { placeholder: 'daft punk', required: true })],
    actions: [{ id: 'run', label: 'Tester', kind: 'read' }],
    run: (a, f) => node('diag-sources.js', [mustText(f.query, 'une recherche')])
  },
  {
    id: 'downloads-leftovers', group: 'diag', acts: ['files'], icon: 'fa-folder-open', title: 'Fichiers restés dans les téléchargements',
    description: 'Liste les fichiers restés dans le dossier des téléchargements, avec leur âge, leur taille et leur raison probable (import Beets en échec, copie déjà rangée, fichier incomplet…). Lecture seule : rien n\'est supprimé ni déplacé.',
    fields: [select('age', 'Plus vieux que', [['2', '2 heures'], ['24', '1 jour'], ['72', '3 jours'], ['168', '1 semaine'], ['0', 'Tous']])],
    actions: [{ id: 'run', label: 'Analyser', kind: 'read' }],
    run: (a, f) => node('downloads-leftovers.js', ['--dir', config.DOWNLOADS_DIR, '--age', ['0', '2', '24', '72', '168'].includes(String(f.age)) ? String(f.age) : '2'])
  },
  {
    id: 'diag-reseau', group: 'diag', icon: 'fa-network-wired', title: 'Réseau',
    description: 'Vérifie l\'accès aux services utilisés (noms de domaine, temps de réponse).',
    fields: [], actions: [{ id: 'run', label: 'Tester', kind: 'read' }],
    run: () => node('diag-reseau.js', [])
  },
  {
    id: 'check-url', group: 'diag', icon: 'fa-link', title: 'Liens de plateformes',
    description: 'Vérifie qu\'un lien (Spotify, Deezer, Tidal, Qobuz, YouTube…) est bien reconnu et lu.',
    fields: [text('urls', 'Liens', { placeholder: 'un ou plusieurs liens, séparés par des espaces (vide : exemples)' })],
    actions: [{ id: 'run', label: 'Tester', kind: 'read' }],
    run: (a, f) => node('check-url.js', String(f.urls || '').split(/\s+/).filter(Boolean).map((u) => { if (!/^https?:\/\//i.test(u)) throw new HttpError(400, `${i18n.t('tools.invalid_link_x', u)}`); return u; }))
  }
];

/** Liste d'albums cochés -> fichier (trop longue pour une ligne de commande), relu par split-albums.js --groups-file. */
/** Chaque album : sa clé (une par ligne), ou une liste JSON [{ key, dir, album, albumartist, year }] quand le dossier gardé
 *  ou les informations ont été modifiés dans la page. */
function groupsFile(v) {
  const s = String(v || '').trim();
  let list;
  if (s.startsWith('[')) {
    try { list = JSON.parse(s); } catch (e) { throw new HttpError(400, i18n.t('tools.album_list_can_t_be_read')); }
    if (!Array.isArray(list)) throw new HttpError(400, i18n.t('tools.album_list_can_t_be_read'));
    const str = (x, what, max = 500) => {
      if (x === undefined || x === null) return undefined;
      const t = String(x).trim();
      if (t.length > max) throw new HttpError(400, `${i18n.t('tools.x_too_long', what)}`);
      return t;
    };
    list = list.map((e) => {
      if (typeof e === 'string') return e.trim();
      const key = str(e && e.key, 'Album');
      if (!key) throw new HttpError(400, i18n.t('tools.album_without_a_key'));
      const out = { key };
      for (const [name, what] of [['dir', 'Dossier gardé'], ['album', 'Album'], ['albumartist', 'Artiste']]) {
        const val = str(e[name], what, name === 'dir' ? 4096 : 500);
        if (val !== undefined) {
          if (name !== 'dir' && !val) throw new HttpError(400, `${i18n.t('tools.x_can_t_be_empty', what)}`);
          out[name] = val;
        }
      }
      const year = str(e.year, 'Année', 10);
      if (year !== undefined) {
        if (year && !/^\d{4}$/.test(year)) throw new HttpError(400, `${i18n.t('tools.year_x_four_digits_expected_or', year)}`);
        out.year = year;
      }
      return out;
    }).filter(Boolean);
  } else list = s.split('\n').map((k) => k.trim()).filter(Boolean);
  if (!list.length) throw new HttpError(400, i18n.t('tools.tick_at_least_one_album'));
  const file = path.join(DATA_DIR, `groupes-${Date.now()}.json`);
  fs.outputJsonSync(file, list);
  return file;
}
/** Images envoyées depuis la page « Pochettes » (gardées : l'outil y relit l'image ; sans les données de l'utilisateur). */
const UPLOAD_DIR = path.join(DATA_DIR, 'pochettes-envoyees');
function uploadedCover(token) {
  const t = String(token || '');
  if (!/^[a-f0-9]{32}\.(jpg|png)$/.test(t) || !fs.existsSync(path.join(UPLOAD_DIR, t))) throw new HttpError(400, i18n.t('tools.cover_upload_again'));
  return path.join(UPLOAD_DIR, t);
}
/** Liste des fichiers d'un album du lecteur, écrite par /api/player/album-cover à côté de l'image. Illisible : refusé, jamais « tout le dossier ». */
function coverFiles(token) {
  const t = String(token || '');
  if (!/^[a-f0-9]{32}\.json$/.test(t) || !fs.existsSync(path.join(UPLOAD_DIR, t))) throw new HttpError(400, i18n.t('tools.cover_upload_again'));
  return path.join(UPLOAD_DIR, t);
}
/** Dossier d'album de la bibliothèque de ce profil, sinon refusé. */
function albumDirOf(dir, p) {
  const d = path.resolve(String(dir || ''));
  const root = path.resolve(p.musicDir || '');
  if (!dir || !root || (d !== root && !d.startsWith(root + path.sep)) || !fs.existsSync(d)) throw new HttpError(400, i18n.t('tools.cover_album_folder_not_found'));
  return d;
}

/**
 * Valeurs tapées sur une carte de résultat (artiste, titre…) : [{ key, artist, title, album, albumartist, year, track }]
 * -> fichier relu par le script (--edits-file). Textes limités, année et numéro vérifiés.
 */
const EDIT_FIELDS = ['artist', 'title', 'album', 'albumartist', 'year', 'track'];
function editsFile(v) {
  let list;
  try { list = JSON.parse(String(v || '')); } catch (e) { throw new HttpError(400, i18n.t('tools.edits_unreadable')); }
  if (!Array.isArray(list) || !list.length || list.length > 2000) throw new HttpError(400, i18n.t('tools.edits_unreadable'));
  list = list.map((e) => {
    const key = String(e && e.key || '').trim();
    if (!key || key.length > 4096) throw new HttpError(400, i18n.t('tools.edits_unreadable'));
    const out = { key };
    for (const f of EDIT_FIELDS) {
      if (e[f] === undefined || e[f] === null) continue;
      const t = String(e[f]).replace(/[\u0000-\u001f]/g, ' ').trim();
      if (t.length > 300) throw new HttpError(400, i18n.t('tools.x_too_long', f));
      if (f === 'year' && t && !/^\d{4}$/.test(t)) throw new HttpError(400, i18n.t('tools.year_four_digits'));
      if (f === 'track' && t && !/^\d{1,3}$/.test(t)) throw new HttpError(400, i18n.t('tools.track_number_digits'));
      out[f] = t;
    }
    return out;
  });
  const file = path.join(DATA_DIR, `saisies-${Date.now()}.json`);
  fs.outputJsonSync(file, list);
  return file;
}

/** Doublons de morceaux : { at, items: [{ key, keep: [numéros des exemplaires gardés] }] } -> fichier relu par
 *  library-health.js --groups-file (« at » : date de l'analyse affichée, refusée si une autre analyse a eu lieu depuis). */
function songsFile(v) {
  let data;
  try { data = JSON.parse(String(v || '')); } catch (e) { throw new HttpError(400, i18n.t('tools.choices_can_t_be_read')); }
  const items = data && Array.isArray(data.items) ? data.items : null;
  if (!items || !items.length) throw new HttpError(400, i18n.t('tools.tick_at_least_one_track'));
  const list = items.map((e) => {
    const key = String(e && e.key || '').trim();
    const keep = Array.isArray(e && e.keep) ? e.keep.map(Number) : [];
    if (!key || key.length > 1000) throw new HttpError(400, i18n.t('tools.track_without_a_key'));
    if (!keep.length || keep.some((n) => !Number.isInteger(n) || n < 0 || n > 500)) throw new HttpError(400, i18n.t('tools.for_each_ticked_track_keep_at'));
    return { key, keep };
  });
  const file = path.join(DATA_DIR, `morceaux-${Date.now()}.json`);
  fs.outputJsonSync(file, { at: String(data.at || ''), items: list });
  return file;
}
/** Choix de « Choisir et réunir… » (Albums en double du serveur) : JSON vérifié avant de lancer le script. */
function reunirPlan(v) {
  let plan;
  try { plan = JSON.parse(mustText(v, 'les choix de la réunion')); } catch (e) { if (e instanceof HttpError) throw e; plan = null; }
  if (!plan || typeof plan !== 'object' || !Number.isInteger(plan.keep) || !String(plan.album || '').trim() || !String(plan.albumartist || '').trim()) {
    throw new HttpError(400, i18n.t('tools.merge_choices_incomplete_run_the_analysis'));
  }
  return JSON.stringify(plan);
}
function mustText(v, what) { if (!String(v || '').trim()) throw new HttpError(400, `${i18n.t('tools.enter_x', what)}`); return String(v).trim(); }
function deezerId(v, allowUrl = false) {
  const s = mustText(v, 'le profil Deezer');
  const id = s.match(/profile\/(\d+)/)?.[1] || (/^\d+$/.test(s) ? s : null);
  if (id) return id;
  if (allowUrl && /^https?:\/\/(www\.)?(deezer\.com|link\.deezer\.com|deezer\.page\.link)\//i.test(s)) return s;
  throw new HttpError(400, i18n.t('server.deezer_profile_enter_the_profile_number'));
}
function insideLibrary(dir, profile) {
  const root = path.resolve(profile.musicDir);
  const target = path.resolve(root, mustText(dir, 'un dossier'));
  const r = path.relative(root, target);
  if (!r || r.startsWith('..') || path.isAbsolute(r)) throw new HttpError(400, `${i18n.t('tools.the_folder_must_be_in_the', root)}`);
  if (!fs.existsSync(target)) throw new HttpError(400, `${i18n.t('tools.folder_not_found_x', target)}`);
  return target;
}

/** Outils proposés pour un profil (les outils serveur dépendent de son serveur). */
// =============================================================================
// Plugins : outils ajoutés, outils modifiés (plugin.tools, voir src/plugins.js et docs/PLUGINS.md)
// =============================================================================
const TOOL_GROUPS = ['doublons', 'nettoyage', 'infos', 'sync', 'beets', 'diag', 'plugins'];
const FIELD_TYPES = ['text', 'checkbox', 'select', 'hidden'];
const pluginTools = new Map(); // id complet -> outil
const toolOverrides = new Map(); // id d'outil -> [{ plugin, patch }]

/** Vérifie et range la description d'un outil donnée par un plugin (mêmes règles que les outils de l'application). */
function pluginToolDef(pluginId, pluginName, def) {
  if (!def || typeof def !== 'object') throw new Error('tools.add({ … }) : description attendue.');
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(String(def.id || ''))) throw new Error('tools.add : « id » en minuscules, chiffres et tirets.');
  if (!String(def.title || '').trim()) throw new Error('tools.add : « title » manquant.');
  if (typeof def.run !== 'function') throw new Error('tools.add : la fonction « run » manque.');
  const fields = (def.fields || []).map((f) => {
    if (!f || !/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(String(f.name || ''))) throw new Error('tools.add : chaque champ a un « name » (lettres, chiffres, _).');
    const type = FIELD_TYPES.includes(f.type) ? f.type : 'text';
    if (type === 'select' && (!Array.isArray(f.options) || !f.options.length)) throw new Error(`tools.add : le choix « ${f.name} » n'a pas d'options ([[valeur, libellé], …]).`);
    return { name: f.name, type, label: String(f.label || f.name), placeholder: String(f.placeholder || ''), required: Boolean(f.required), max: Math.min(Number(f.max) || 500, 100000),
      ...(type === 'select' ? { options: f.options.map((o) => (Array.isArray(o) ? [String(o[0]), String(o[1] ?? o[0])] : [String(o), String(o)])) } : {}) };
  });
  const actions = (def.actions && def.actions.length ? def.actions : [{ id: 'run', label: 'Lancer' }]).map((a) => {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(String(a.id || ''))) throw new Error('tools.add : chaque action a un « id » (minuscules, chiffres, tirets).');
    return { id: a.id, label: String(a.label || a.id), kind: a.kind === 'write' ? 'write' : 'read', ...(a.after ? { after: String(a.after) } : {}),
      ...(a.confirm ? { confirm: String(a.confirm) } : a.kind === 'write' ? { confirm: `${a.label || a.id} ?` } : {}), ...(a.hidden ? { hidden: true } : {}) };
  });
  return {
    id: `plugin-${pluginId}-${def.id}`, plugin: pluginId, pluginName,
    group: TOOL_GROUPS.includes(def.group) ? def.group : 'plugins',
    acts: [...(def.acts || []).filter((x) => ['files', 'beets', 'server', 'deezer'].includes(x)), 'plugin'],
    icon: /^fa-[a-z0-9-]+$/.test(String(def.icon || '')) ? def.icon : 'fa-puzzle-piece',
    title: String(def.title), description: String(def.description || ''), fields, actions,
    ...(Array.isArray(def.servers) ? { servers: def.servers } : {}),
    run: def.run, results: typeof def.results === 'function' ? def.results : null
  };
}
function registerPluginTool(pluginId, pluginName, def) {
  const tool = pluginToolDef(pluginId, pluginName, def);
  if (pluginTools.has(tool.id)) throw new Error(`tools.add : l'outil « ${def.id} » existe déjà.`);
  pluginTools.set(tool.id, tool);
  return tool.id;
}
/** Un plugin change un outil existant : textes, ou commande lancée (run(action, champs, bibliothèque, original)). */
function overrideTool(pluginId, toolId, patch = {}) {
  if (!TOOLS.some((t) => t.id === toolId) && !pluginTools.has(toolId)) throw new Error(`tools.override : outil « ${toolId} » inconnu.`);
  if (patch.run !== undefined && typeof patch.run !== 'function') throw new Error('tools.override : « run » doit être une fonction.');
  if (!toolOverrides.has(toolId)) toolOverrides.set(toolId, []);
  toolOverrides.get(toolId).push({ plugin: pluginId, patch });
}
/** Outil tel qu'il est après les changements des plugins (dans l'ordre où ils ont été déclarés). */
function effective(t) {
  const list = toolOverrides.get(t.id);
  if (!list) return t;
  let out = t;
  for (const { patch } of list) {
    const original = out.run;
    out = { ...out, ...(patch.title ? { title: String(patch.title) } : {}), ...(patch.description ? { description: String(patch.description) } : {}),
      ...(patch.run ? { run: (a, f, p) => patch.run(a, f, p, original) } : {}) };
  }
  return out;
}
const allTools = () => [...TOOLS, ...pluginTools.values()].map(effective);

function toolsFor(profile) {
  const server = mediaServer.serverOf(profile);
  return allTools().filter((t) => !t.servers || t.servers.includes(server));
}

/** Vue envoyée à la page (sans les fonctions). */
const tx = (v) => (typeof v === 'string' ? i18n.tr(v) : v);
function toolView(t, profile) {
  const server = mediaServer.serverOf(profile);
  return {
    // Textes du registre (écrits en français, une seule fois au chargement) : traduits ici, dans la langue du moment
    id: t.id, group: t.group, acts: t.acts || [], icon: t.icon, title: tx(t.title), description: tx(t.description), playlists: Boolean(t.playlists), output: Boolean(t.output),
    fields: t.fields.map((f) => {
      const g = f.type === 'select' && !Array.isArray(f.options) ? { ...f, options: f.options[server] || [] } : { ...f };
      for (const k of ['label', 'help', 'placeholder', 'hint']) if (typeof g[k] === 'string') g[k] = tx(g[k]);
      if (Array.isArray(g.options)) g.options = g.options.map((o) => (Array.isArray(o) ? [o[0], tx(o[1])] : o && typeof o.label === 'string' ? { ...o, label: tx(o.label) } : o));
      return g;
    }),
    actions: t.actions.map(({ id, label, kind, after, confirm, hidden, available }) => ({ id, label: tx(label), kind, after: after || null, confirm: typeof confirm === 'string' ? tx(confirm) : (confirm || null), hidden: Boolean(hidden), gated: Boolean(available) })),
    results: HAS_RESULTS.has(t.id) || Boolean(t.results), // résultat détaillé (vue « Résultats ») en plus de la console
    ...(t.plugin ? { plugin: t.pluginName } : {})
  };
}

// =============================================================================
// Mémoire des dernières courses
// =============================================================================

// lastRuns : `${profilId}:${outilId}` -> { action, label, at, status, summary, file } (dernière course, affichée sur la carte)
// scans    : même clé -> { action, at, status } (dernière analyse : celle dont dépendent les actions « après analyse »)
// applies  : même clé -> date de la dernière application complète (une réparation album par album n'en est pas une)
// fixes    : même clé -> dernière action qui n'est pas une analyse (montrée en haut du résultat : « ce qu'a fait la réparation »)
let state = { lastRuns: {}, scans: {}, applies: {}, fixes: {} };
try { state = { lastRuns: {}, scans: {}, applies: {}, fixes: {}, ...fs.readJsonSync(STATE_FILE) }; } catch (e) { /* première fois */ }
const saveState = () => fs.outputJson(STATE_FILE, state, { spaces: 1 }).catch((err) => log(`${i18n.t('log.tools_state_not_saved_x', err.message)}`));
const runKey = (profileId, toolId) => `${profileId}:${toolId}`;

/** L'action « après analyse » est-elle possible ? (analyse réussie, plus récente que la dernière application complète) */
/**
 * « Annuler la dernière réunion » : seulement s'il y a une réunion de cette bibliothèque qui n'a pas encore été annulée.
 * true, ou la raison (texte) pour laquelle le bouton est grisé. Même recherche que split-albums.js (latest('journal-')).
 */
function splitUndoAvailable(profile) {
  const dir = path.join(config.DATA_DIR || path.join(ROOT_DIR, 'data'), 'split-albums');
  let files = [];
  try { files = fs.readdirSync(dir).filter((n) => n.startsWith('journal-') && n.endsWith('.json')).sort().reverse(); } catch (e) { /* aucun */ }
  for (const f of files) {
    try {
      const j = fs.readJsonSync(path.join(dir, f));
      const owner = j.profile || (j.plan && fs.existsSync(j.plan) ? fs.readJsonSync(j.plan).profile : null);
      if (owner && owner !== profile.id) continue;
      if (j.undoneAt) return 'La dernière réunion a déjà été annulée';
      return j.changes && j.changes.length ? true : 'La dernière réunion n\'a rien changé';
    } catch (e) { /* illisible : suivant */ }
  }
  return 'Aucune réunion à annuler';
}

function analysisReady(profileId, tool, action) {
  if (!action.after) return true;
  const key = runKey(profileId, tool.id);
  const scan = state.scans[key];
  if (!scan || scan.action !== action.after || scan.status !== 'done') return false;
  const applied = state.applies[key];
  // afterApply : action encore possible après « Appliquer » (le plan note ce qui est fait ; ex. choix des pochettes)
  return !applied || Boolean(action.afterApply) || new Date(scan.at) > new Date(applied);
}

// =============================================================================
// Lanceur
// =============================================================================

let io = null;
let job = null; // course en cours ou dernière course (en mémoire)
let lineBase = 0; // numéro de la première ligne gardée dans job.lines
let pending = []; // lignes pas encore envoyées
let flushTimer = null;

function setSocketServer(server) { io = server; }
const jobView = (j) => (j ? { id: j.id, tool: j.tool, title: j.title, action: j.action, label: j.label, kind: j.kind, profile: j.profile, status: j.status, startedAt: j.startedAt, endedAt: j.endedAt, summary: j.summary, file: path.basename(j.file), total: lineBase + j.lines.length, progress: j.status === 'running' ? j.progress || '' : '' } : null);
const emitJob = () => { if (io) io.emit('tools:job', jobView(job)); };
/** Ligne de progression (compteur réécrit sur place) : à part des lignes, envoyée au plus toutes les 250 ms. */
let progressTimer = null;
function setProgress(text) {
  job.progress = text.replace(TIMESTAMP, '').trimEnd().slice(0, 300);
  if (progressTimer) return;
  progressTimer = setTimeout(() => { progressTimer = null; if (io && job) io.emit('tools:progress', { id: job.id, text: job.progress || '' }); }, 250);
}

function flush() {
  flushTimer = null;
  if (!pending.length || !io) { pending = []; return; }
  io.emit('tools:lines', { id: job.id, from: lineBase + job.lines.length - pending.length, lines: pending });
  pending = [];
}

const TIMESTAMP = /^\[\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}\] /;
function addLine(raw, stream, out) {
  let line = raw.replace(/\r$/, '').replace(TIMESTAMP, '');
  const m = line.match(/^@@résumé (\{.*\})\s*$/);
  if (m) { try { job.summary = JSON.parse(m[1]); } catch (e) { /* ligne ignorée */ } return; }
  if (stream === 'err' && !line.startsWith('❌')) line = `⚠ ${line}`;
  out.write(`${line}\n`);
  if (job.progress) { job.progress = ''; if (io) io.emit('tools:progress', { id: job.id, text: '' }); }
  job.lines.push(line);
  if (job.lines.length > MAX_LINES) { job.lines.shift(); lineBase++; }
  pending.push(line);
  if (!flushTimer) flushTimer = setTimeout(flush, 200);
}

/** Téléchargement ou rangement en cours ? (texte de la raison, ou null) */
function busyReason() {
  try {
    const groups = require('./downloads/state').getFormattedDownloadsState().filter((g) => !g.archived);
    // Carte pas encore terminée (états de la machine « downloadCard » : en cours ou rangement)
    const active = groups.filter((g) => ['downloading', 'processing'].includes(g.status));
    if (active.length) return i18n.n('tools.count_downloads_or_filings_in_progress', active.length);
  } catch (e) { /* module des téléchargements indisponible : pas de blocage */ }
  return null;
}

async function start({ tool: toolId, action: actionId, fields = {}, profile: profileId }) {
  if (job && job.status === 'running') throw new HttpError(409, `${i18n.t('tools.x_is_already_running_wait_for', job.title)}`);
  const profile = profileId ? profiles.byId(profileId) : profiles.current();
  if (!profile) throw new HttpError(404, i18n.t('tools.unknown_library'));
  const tool = toolsFor(profile).find((t) => t.id === toolId);
  if (!tool) throw new HttpError(404, i18n.t('tools.unknown_tool_for_this_library'));
  const action = tool.actions.find((a) => a.id === actionId);
  if (!action) throw new HttpError(404, i18n.t('tools.unknown_action'));
  // Valeurs des champs : seulement ceux déclarés, texte court, jamais une option déguisée
  const clean = {};
  for (const f of tool.fields) {
    const v = fields[f.name];
    if (f.type === 'checkbox') { clean[f.name] = v === true || v === 'true' || v === 'on'; continue; }
    const s = String(v ?? '').trim();
    if (s.length > (f.max || 500)) throw new HttpError(400, `${i18n.t('tools.x_too_long', f.label)}`);
    // (champs cachés : valeurs choisies dans la page, passées après leur option ou par fichier, ex. artiste « -M- »)
    if (s.startsWith('-') && f.type !== 'hidden') throw new HttpError(400, `${i18n.t('tools.x_must_not_start_with', f.label)}`);
    if (f.type === 'select' && s) {
      const opts = Array.isArray(f.options) ? f.options : (f.options[mediaServer.serverOf(profile)] || []);
      if (!opts.some(([val]) => val === s)) throw new HttpError(400, `${i18n.t('tools.x_unknown_value', f.label)}`);
    }
    if (f.required && !s) throw new HttpError(400, `${i18n.t('tools.x_to_fill_in', f.label)}`);
    clean[f.name] = s;
  }
  if (action.kind === 'write') {
    const busy = busyReason();
    if (busy) throw new HttpError(409, `${i18n.t('tools.x_tools_that_change_the_library', busy)}`);
    if (!analysisReady(profile.id, tool, action)) {
      const scan = tool.actions.find((a) => a.id === action.after);
      throw new HttpError(409, `${i18n.t('tools.first_run_x_this_tool_s', scan ? scan.label : i18n.t('tools.the_analysis'))}`);
    }
    const available = action.available ? action.available(profile) : true;
    if (available !== true) throw new HttpError(409, `${available}.`);
  }
  // Peut lever une HttpError (champ invalide) ; un outil de plugin peut répondre plus tard (Promise)
  let command;
  try { command = await tool.run(action.id, clean, profile); } catch (err) {
    if (err instanceof HttpError || !tool.plugin) throw err;
    throw new HttpError(500, `${i18n.t('tools.plugin_x_x', tool.pluginName, err.message)}`);
  }
  if (!command || typeof command.cmd !== 'string' || !Array.isArray(command.args)) throw new HttpError(500, `${tool.title} : commande invalide (attendu { cmd, args }).`);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  await fs.ensureDir(RUNS_DIR);
  job = {
    id: `${stamp}-${tool.id}-${action.id}`, tool: tool.id, title: tool.title, action: action.id, label: action.label, kind: action.kind,
    profile: profile.id, startedAt: new Date().toISOString(), endedAt: null, summary: null, lines: [], child: null,
    file: path.join(RUNS_DIR, `${stamp}-${tool.id}-${action.id}.log`)
  };
  transition('toolRun', job, 'running');
  lineBase = 0; pending = [];
  const out = fs.createWriteStream(job.file);
  const head = `${tool.title} · ${action.label} · bibliothèque « ${profile.name} » · ${new Date().toLocaleString('fr-FR')}`;
  out.write(`${head}\n`);
  if (command.note) addLine(command.note, 'out', out);
  log(`${i18n.t('log.tools_x_x_library_x', tool.title, action.label, profile.name)}`);
  emitJob();

  const execute = () => new Promise((resolve) => {
    const isBeet = command.cmd === 'beet';
    const bin = isBeet ? 'beet' : process.execPath;
    const args = isBeet ? ['-c', profile.beetsConfig, ...command.args] : command.args;
    let child;
    try {
      child = spawn(bin, args, {
        cwd: ROOT_DIR,
        env: { ...process.env, MUSIC_DIR: profile.musicDir, BEETS_CONFIG: profile.beetsConfig, PYTHONUNBUFFERED: '1', TOOLS_PAGE: '1', ...(command.env || {}) },
        stdio: [command.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe']
      });
    } catch (err) { addLine(`❌ ${err.message}`, 'err', out); return resolve(1); }
    job.child = child;
    if (command.stdin) { child.stdin.on('error', () => {}); child.stdin.end(command.stdin.repeat(50)); }
    for (const [stream, name] of [[child.stdout, 'out'], [child.stderr, 'err']]) {
      let rest = '';
      stream.on('data', (chunk) => {
        const parts = (rest + chunk.toString('utf8')).split('\n');
        rest = parts.pop();
        // Comme un terminal : « \r » réécrit la ligne en cours ; seul son dernier état devient une ligne de la console
        parts.forEach((l) => {
          const shown = l.split('\r').filter((x) => x.trim()).pop();
          // Retour à la ligne juste après un compteur : son dernier état devient une ligne (comme dans un terminal)
          if (shown === undefined && job.progress) addLine(job.progress, name, out);
          else if (shown !== undefined || !l.includes('\r')) addLine(shown ?? l, name, out);
        });
        // Compteur réécrit sur place (« \r12/803 … ») sans retour à la ligne : montré tout de suite comme ligne de
        // progression, et retiré du reste (la suite ne s'y colle pas)
        if (rest.includes('\r')) {
          const shown = rest.split('\r').filter((x) => x.trim()).pop();
          if (shown) setProgress(shown);
          rest = '';
        }
      });
      stream.on('end', () => { if (rest.trim()) addLine(rest, name, out); else if (name === 'out' && job.progress) addLine(job.progress, name, out); rest = ''; });
    }
    child.on('error', (err) => { addLine(`❌ ${err.code === 'ENOENT' ? `${bin} introuvable` : err.message}`, 'err', out); resolve(1); });
    child.on('close', (code, signal) => resolve(signal ? -1 : code));
  });

  // Une action qui modifie passe dans la file des imports Beets (jamais deux écritures à la fois)
  const run = action.kind === 'write' ? require('./postProcess').runBeetsExclusive(() => require('./fileLocator').follow(profile.beetsConfig, execute)) : execute();
  run.then((code) => finish(code, out)).catch((err) => { addLine(`❌ ${err.message}`, 'err', out); finish(1, out); });
  return jobView(job);
}

function finish(code, out) {
  if (job.status !== 'running') return;
  transition('toolRun', job, job.stopRequested ? 'stopped' : code === 0 ? 'done' : 'failed');
  job.endedAt = new Date().toISOString();
  job.child = null;
  if (!job.summary) {
    const last = [...job.lines].reverse().find((l) => l.trim());
    job.summary = { level: job.status === 'done' ? 'info' : 'error', text: job.status === 'stopped' ? 'Arrêté' : (last || (job.status === 'done' ? 'Terminé' : 'Échec')).slice(0, 200) };
  } else if (job.status === 'stopped') job.summary = { ...job.summary, level: 'warn', text: `Arrêté · ${job.summary.text}` };
  if (flushTimer) { clearTimeout(flushTimer); flush(); }
  out.end(`\n— ${job.status === 'done' ? 'Terminé' : job.status === 'stopped' ? 'Arrêté' : `Échec (code ${code})`} · ${new Date().toLocaleString('fr-FR')}\n`);
  const key = runKey(job.profile, job.tool);
  state.lastRuns[key] = { action: job.action, label: job.label, at: job.endedAt, status: job.status, summary: job.summary, file: path.basename(job.file) };
  const tool = allTools().find((t) => t.id === job.tool);
  const act = tool && tool.actions.find((a) => a.id === job.action);
  if (tool && tool.actions.some((a) => a.after === job.action)) state.scans[key] = { action: job.action, at: job.endedAt, status: job.status };
  else if (act && act.kind === 'write') state.fixes[key] = state.lastRuns[key]; // compte rendu : seulement ce qui modifie
  if (act && act.after && !act.partial && job.status === 'done') state.applies[key] = job.endedAt;
  // Plugins : fin d'un outil (ex. enchaîner une action, prévenir sur Telegram)
  try { require('./plugins').emit('tool:finished', { tool: job.tool, title: job.title, action: job.action, label: job.label, kind: job.kind, status: job.status, summary: job.summary || null, profile: job.profile }); } catch (e) { /* plugins absents */ }
  saveState();
  pruneRuns();
  log(`${i18n.t('log.tools_x_x_x_x', job.title, job.label, job.status === 'done' ? i18n.t('tools.finished') : job.status === 'stopped' ? i18n.t('tools.stopped') : i18n.t('tools.failed'), job.summary?.text ? ` (${job.summary.text})` : '')}`);
  emitJob();
}

function stop() {
  if (!job || job.status !== 'running' || !job.child) throw new HttpError(409, i18n.t('tools.no_tool_running'));
  job.stopRequested = true;
  const child = job.child;
  child.kill('SIGTERM');
  setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* déjà fini */ } }, 5000).unref?.();
  return jobView(job);
}

async function pruneRuns() {
  try {
    const files = (await fs.readdir(RUNS_DIR)).filter((n) => n.endsWith('.log')).sort();
    for (const f of files.slice(0, Math.max(0, files.length - KEEP_RUNS))) await fs.remove(path.join(RUNS_DIR, f));
  } catch (e) { /* rien à ranger */ }
}

async function listRuns() {
  try {
    const files = (await fs.readdir(RUNS_DIR)).filter((n) => n.endsWith('.log')).sort().reverse().slice(0, 30);
    const titles = Object.fromEntries(allTools().map((t) => [t.id, t]));
    return files.map((f) => {
      const m = f.match(/^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-(.+)-([a-z]+)\.log$/);
      const tool = m && titles[m[2]];
      return { file: f, at: m ? m[1].replace(/T(\d{2})-(\d{2})-(\d{2})$/, ' $1:$2') : '', title: tool ? tool.title : f, action: tool ? (tool.actions.find((a) => a.id === m[3])?.label || m[3]) : '' };
    });
  } catch (e) { return []; }
}

// =============================================================================
// Routes
// =============================================================================

function overview(profileId) {
  const profile = (profileId && profiles.byId(profileId)) || profiles.current();
  const server = mediaServer.serverOf(profile);
  const last = {}; const fixes = {};
  for (const t of toolsFor(profile)) {
    const r = state.lastRuns[runKey(profile.id, t.id)];
    if (r) last[t.id] = r;
    const f = state.fixes[runKey(profile.id, t.id)];
    if (f) fixes[t.id] = f;
  }
  return {
    profile: profile.id,
    profiles: profiles.list().map((p) => ({ id: p.id, name: p.name, server: mediaServer.serverOf(p), serverLabel: mediaServer.labelOf(mediaServer.serverOf(p)) })),
    server, serverLabel: mediaServer.labelOf(server), serverConfigured: mediaServer.isConfigured(server),
    musicDir: profile.musicDir,
    busy: busyReason(),
    tools: toolsFor(profile).map((t) => ({ ...toolView(t, profile), ready: Object.fromEntries([...t.actions.filter((a) => a.after).map((a) => [a.id, analysisReady(profile.id, t, a)]),
      ...t.actions.filter((a) => a.available).map((a) => [a.id, a.available(profile)])]) })),
    lastRuns: last,
    lastFixes: fixes,
    job: jobView(job)
  };
}

const wrap = (fn) => async (req, res) => {
  try { res.json({ success: true, ...(await fn(req, res)) }); } catch (err) {
    res.status(err instanceof HttpError ? err.status : 500).json({ success: false, message: err.message });
  }
};

function registerToolsRoutes(app) {
  app.get('/api/tools', wrap((req) => overview(String(req.query.profile || ''))));
  app.post('/api/tools/run', wrap(async (req) => ({ job: await start(req.body || {}) })));
  app.post('/api/tools/stop', wrap(() => ({ job: stop() })));
  // Lignes de la course en cours (ou de la dernière) à partir de « since » (page qui s'ouvre, version légère)
  app.get('/api/tools/job', wrap((req) => {
    const since = Math.max(0, Number(req.query.since) || 0);
    if (!job) return { job: null, from: 0, lines: [] };
    const from = Math.max(since, lineBase);
    return { job: jobView(job), from, lines: job.lines.slice(from - lineBase) };
  }));
  app.get('/api/tools/runs', wrap(async () => ({ runs: await listRuns() })));
  // Résultat détaillé de la dernière analyse d'un outil (albums éclatés, santé de la bibliothèque)
  app.get('/api/tools/results/:tool', wrap(async (req) => {
    const profile = profiles.byId(String(req.query.profile || '')) || profiles.current();
    const pluginTool = toolsFor(profile).find((t) => t.id === String(req.params.tool) && t.results);
    let results;
    if (pluginTool) {
      // Résultat d'un outil de plugin : même forme que ceux de l'application (voir docs/PLUGINS.md), complétée au besoin
      try { results = await pluginTool.results(profile); } catch (err) { throw new HttpError(500, `${i18n.t('tools.plugin_x_x', pluginTool.pluginName, err.message)}`); }
      if (results) {
        results = { title: pluginTool.title, summary: '', explain: [], legend: [], filters: [], bulk: [], ...results };
        results.items = (results.items || []).map((i, n) => ({ id: String(i.id ?? n), title: '', filter: 'all', sections: [], parts: [], actions: [], ...i }));
      }
    } else results = await resultsFor(String(req.params.tool), profile.id);
    if (!results) throw new HttpError(404, i18n.t('tools.no_result_yet_run_the_analysis'));
    // Boutons des résultats : possibles maintenant ? (même règle que sur la carte)
    const ready = (toolId, actionId) => {
      const t = toolsFor(profile).find((x) => x.id === toolId);
      const a = t && t.actions.find((x) => x.id === actionId);
      return Boolean(a && analysisReady(profile.id, t, a));
    };
    results.bulk = results.bulk.map((b) => ({ ...b, ready: ready(b.tool, b.action) }));
    results.items = results.items.map((i) => ({ ...i, actions: i.actions.map((a) => ({ ...a, ready: ready(a.tool, a.action) })) }));
    if (results.selection) results.selectionReady = ready(results.selection.tool, results.selection.action);
    return { results };
  }));
  app.get('/api/tools/runs/:file', async (req, res) => {
    const name = path.basename(String(req.params.file));
    const file = path.join(RUNS_DIR, name);
    if (!/^[\w.-]+\.log$/.test(name) || !await fs.pathExists(file)) return res.status(404).json({ success: false, message: 'Rapport introuvable.' });
    res.type('text/plain; charset=utf-8');
    if (req.query.download) res.attachment(name);
    res.sendFile(file);
  });
  // Image d'un dossier de la bibliothèque (pochettes proposées par « Choisir et réunir… ») : seulement une image rangée
  // dans le dossier de musique d'un profil, ou une pochette intégrée copiée par l'analyse
  app.get('/api/tools/image', async (req, res) => {
    const file = path.resolve(String(req.query.path || ''));
    const embedded = path.join(process.env.LIBRARY_HEALTH_DIR || path.join(ROOT_DIR, 'data', 'library-health'), 'pochettes-integrees') + path.sep;
    // Aperçus de « Nettoyage des tags » (pochette actuelle / pochette trouvée)
    const previews = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(ROOT_DIR, 'data', 'settings.json')), 'library-cleanup', 'apercus') + path.sep;
    const why = !/\.(jpe?g|png|webp)$/i.test(file) ? 'img_not_image' : !(profiles.ownerOf(file) || file.startsWith(embedded) || file.startsWith(previews)) ? 'img_outside_x'
      : !await fs.pathExists(file) ? 'img_missing_x' : null;
    if (why) return imageRefused(res, why, file);
    res.set('Cache-Control', 'private, max-age=60');
    res.sendFile(file);
  });
  /** Image non servie : raison en clair (lien « pourquoi ? » sous « Image indisponible »). */
  function imageRefused(res, key, detail, status = 404) {
    const roots = profiles.list().map((p) => p.musicDir).filter(Boolean).join(', ');
    res.status(status).type('text/plain; charset=utf-8').set('Cache-Control', 'no-store').send(i18n.t(`tools.${key}`, detail, roots));
  }
  // Image envoyée pour une pochette (page « Pochettes ») : JPEG ou PNG, 12 Mo au plus -> jeton relu par « cover-set »
  app.post('/api/tools/cover-upload', express.raw({ type: ['image/jpeg', 'image/png', 'application/octet-stream'], limit: '12mb' }), async (req, res) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : null;
    const jpg = buf && buf.length > 100 && buf[0] === 0xff && buf[1] === 0xd8;
    const png = buf && buf.length > 100 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    if (!jpg && !png) return res.status(400).json({ error: i18n.t('tools.cover_upload_jpeg_png') });
    const token = `${require('crypto').randomBytes(16).toString('hex')}.${png ? 'png' : 'jpg'}`;
    await fs.outputFile(path.join(UPLOAD_DIR, token), buf);
    res.json({ token });
  });
  // Lecteur › album › « Changer la pochette » : image reçue, dossier de l'album retrouvé d'après ses morceaux (serveur de
  // musique -> fichiers de MusicAmp), puis la même action que la page « Pochettes » (journal, console, annulation)
  app.post('/api/player/album-cover', express.raw({ type: ['image/jpeg', 'image/png', 'application/octet-stream'], limit: '12mb' }), wrap(async (req) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : null;
    const jpg = buf && buf.length > 100 && buf[0] === 0xff && buf[1] === 0xd8;
    const png = buf && buf.length > 100 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    if (!jpg && !png) throw new HttpError(400, i18n.t('tools.cover_upload_jpeg_png'));
    const { profile, dirs, files } = await require('./playerLibrary').albumDirs({ id: req.query.id, profile: req.query.profile || undefined });
    const name = require('crypto').randomBytes(16).toString('hex'); const token = `${name}.${png ? 'png' : 'jpg'}`;
    await fs.outputFile(path.join(UPLOAD_DIR, token), buf);
    await fs.outputJson(path.join(UPLOAD_DIR, `${name}.json`), files); // les fichiers de l'album, pas tout le dossier : il peut contenir d'autres albums
    const j = await start({ tool: 'cover-manager', action: 'cover-set', fields: { dir: dirs[0].dir, upload: token, files: `${name}.json` }, profile });
    return { job: j && j.id, dir: dirs[0].dir, otherDirs: dirs.length - 1 };
  }));
  // Pochette intégrée à un morceau de la bibliothèque (vue « Résultats » de « Nettoyage des tags », analyses sans aperçus)
  app.get('/api/tools/embedded-cover', async (req, res) => {
    const file = path.resolve(String(req.query.path || ''));
    const why = !/\.(mp3|flac|m4a|mp4|aac|ogg|oga|opus|wma|wav|aiff?|alac|ape|wv|dsf|dff)$/i.test(file) ? 'img_not_audio' : !profiles.ownerOf(file) ? 'img_outside_x'
      : !await fs.pathExists(file) ? 'img_missing_x' : null;
    if (why) return imageRefused(res, why, file);
    const pic = require('./promoArt').pictureData(file);
    if (!pic) return imageRefused(res, 'img_no_picture_x', file);
    require('./security').sandboxProxied(res); // le type annoncé vient du fichier : une image, ou rien d'exécutable
    res.set('Cache-Control', 'private, max-age=60').type(/^image\/[\w.+-]+$/i.test(pic.type) ? pic.type : 'image/jpeg').send(pic.data);
  });
  // Pochette officielle trouvée (Deezer, Apple, Cover Art Archive), relayée par le serveur : seulement ces sites-là
  app.get('/api/tools/remote-cover', async (req, res) => {
    const u = String(req.query.u || '');
    const cover = await require('./promoArt').fetchCover(u);
    if (!cover) return imageRefused(res, 'img_source_x', (() => { try { return new URL(u).host; } catch (e) { return u.slice(0, 80); } })(), 502);
    require('./security').sandboxProxied(res);
    res.set('Cache-Control', 'private, max-age=3600').type(cover.type).send(cover.data);
  });
  // Fichier produit par un outil (ex. titres Deezer manquants, à charger dans la page Import)
  app.get('/api/tools/output/:tool', async (req, res) => {
    const tool = allTools().find((t) => t.id === req.params.tool && t.output);
    const file = tool && path.join(ROOT_DIR, tool.output);
    if (!file || !await fs.pathExists(file)) return res.status(404).json({ success: false, message: 'Fichier pas encore créé : lance l\'outil.' });
    res.download(file, path.basename(file));
  });
}

module.exports = { registerToolsRoutes, setSocketServer, registerPluginTool, overrideTool, _internals: { TOOLS, splitQuery, splitAssignments, start, stop, overview, analysisReady, toolsFor } };
