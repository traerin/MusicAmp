/**
 * Les machines à états de l'application, déclarées en un seul endroit.
 *
 * Beaucoup d'objets ont un champ `status` qui passe d'une valeur à l'autre (une demande « en attente » devient « en cours »,
 * puis « terminée »…). Avant, ces valeurs et leurs enchaînements n'existaient que dispersés dans le code. Ici, chaque
 * machine dit : ses états (avec le libellé montré aux gens et ce qu'ils veulent dire), son état de départ, ses états
 * finaux, les passages autorisés, et ce que devient un état après un redémarrage du serveur.
 *
 * Trois usages :
 *   - transition(machine, objet, nouvelÉtat) : la seule façon de changer un `status` dans src/. Elle fait le changement
 *     (exactement comme `objet.status = …`) et écrit un avertissement dans les logs si ce passage n'est pas déclaré ici.
 *     Elle ne bloque jamais rien : un oubli dans ce fichier se voit dans les logs, sans casser l'application.
 *   - npm run check:states : vérifie que chaque valeur de `status` écrite dans le code est un état déclaré ici
 *     (à lancer après avoir touché à un état).
 *   - npm run docs:states : régénère docs/ETATS.md (tableaux et schémas) à partir de ce fichier.
 *
 * Pour ajouter un état : le déclarer ici (libellé, sens, passages), puis l'utiliser avec transition().
 */

const i18n = require('./i18n');
/**
 * @typedef {object} Machine
 * @property {string} title           nom lisible
 * @property {string} entity          ce que l'objet représente
 * @property {string[]} files         fichiers qui changent cet état (ceux que vérifie check:states)
 * @property {string} [stored]        où l'objet est enregistré (sinon : en mémoire seulement)
 * @property {string[]} [shownIn]     où ces états sont affichés : à mettre à jour si un état change de sens ou de nom
 * @property {string} initial         état à la création
 * @property {string[]} [alsoInitial] autres états possibles à la création
 * @property {Object<string, {label: string, meaning: string}>} states
 * @property {string[]} final         états d'où l'on ne repart plus (l'objet peut ensuite être retiré de la liste)
 * @property {Object<string, string[]>} transitions   état -> états suivants autorisés
 * @property {Object<string, string>} [onRestart]    état au moment d'un redémarrage -> état au redémarrage
 * @property {string} [exit]          ce qui fait disparaître l'objet (s'il n'a pas d'état final)
 */

/** @type {Object<string, Machine>} */
const MACHINES = {
  failure: {
    title: 'Demande en échec',
    entity: 'une recherche qui n\'a rien donné, dans la liste « Échecs » (réessayée automatiquement)',
    files: ['src/failedStore.js', 'src/downloads/retries.js'],
    shownIn: ['public/views/downloads.html (onglet Échecs)', 'public/lite/failures.html'],
    stored: 'data/failed-searches.json',
    initial: 'waiting',
    states: {
      waiting: { label: 'En attente', meaning: 'attend son prochain essai (automatique, ou à la main)' },
      retrying: { label: 'Recherche en cours', meaning: 'un essai cherche une source en ce moment' },
      downloading: { label: 'Téléchargement en cours', meaning: 'une source a été trouvée ; l\'entrée reste jusqu\'à la fin du transfert' }
    },
    final: [],
    transitions: {
      waiting: ['retrying', 'downloading'],
      retrying: ['waiting', 'downloading'],
      downloading: ['waiting']
    },
    onRestart: { retrying: 'waiting', downloading: 'waiting' },
    exit: 'retirée de la liste quand le téléchargement se termine (elle passe dans l\'historique des réussites), ou à la main'
  },

  externalRequest: {
    title: 'Demande d\'une application externe',
    entity: 'un titre demandé par l\'API externe (/api/ext)',
    files: ['src/extApi.js'],
    shownIn: ['l\'application externe (réponse de /api/ext)'],
    stored: 'data/ext-requests.json',
    initial: 'queued',
    states: {
      queued: { label: 'En file', meaning: 'attend son tour (plusieurs demandes sont traitées en même temps, pas toutes)' },
      searching: { label: 'Recherche', meaning: 'recherche sur Soulseek en cours' },
      downloading: { label: 'Téléchargement', meaning: 'une source a été trouvée, le transfert tourne' },
      waiting: { label: 'Nouvel essai prévu', meaning: 'rien trouvé pour l\'instant : la demande est dans « Échecs » et sera réessayée' },
      done: { label: 'Terminée', meaning: 'téléchargée et rangée dans la bibliothèque' },
      failed: { label: 'Abandonnée', meaning: 'erreur, abandon après tous les essais, ou retirée des « Échecs » à la main' },
      cancelled: { label: 'Annulée', meaning: 'téléchargement annulé dans MusicAmp' }
    },
    final: ['done', 'failed', 'cancelled'],
    transitions: {
      queued: ['searching', 'cancelled'], // cancelled : annulée depuis la page « Téléchargements » du lecteur
      searching: ['downloading', 'waiting', 'failed'],
      downloading: ['done', 'waiting', 'cancelled', 'failed'],
      waiting: ['searching', 'downloading', 'done', 'failed', 'cancelled'] // searching : redemandé à la main (relance immédiate)
    },
    onRestart: { searching: 'queued' }
  },

  batchItem: {
    title: 'Ligne d\'import par lot',
    entity: 'une ligne de la page Import (liste collée ou fichier)',
    files: ['src/batchImport.js'],
    shownIn: ['public/views/batch.html', 'public/lite/import.html'],
    stored: 'data/batch-import.json',
    initial: 'pending',
    states: {
      pending: { label: 'En attente', meaning: 'pas encore traitée' },
      working: { label: 'Recherche', meaning: 'recherche de la source en cours' },
      started: { label: 'Lancée', meaning: 'téléchargement lancé, on attend qu\'il se termine' },
      done: { label: 'Ajoutée', meaning: 'téléchargée et rangée dans la bibliothèque' },
      failed: { label: 'Sans source', meaning: 'rien trouvé, ou transfert échoué : la demande est dans « Échecs »' },
      error: { label: 'Erreur', meaning: 'erreur pendant le traitement (réseau, ligne illisible…) : peut être réessayée' },
      cancelled: { label: 'Annulée', meaning: 'annulée avant traitement, ou téléchargement annulé' }
    },
    final: ['done', 'failed', 'cancelled'],
    transitions: {
      pending: ['working', 'cancelled'],
      working: ['started', 'failed', 'error'],
      started: ['done', 'failed', 'cancelled', 'error'], // error : téléchargement perdu (serveur redémarré pendant le transfert)
      error: ['pending']
    },
    onRestart: { working: 'pending' }
  },

  setAnalysis: {
    title: 'Reconnaissance des morceaux d\'un set',
    entity: 'une analyse « Reconnaître les morceaux à l\'écoute »',
    files: ['src/setRecognition.js'],
    shownIn: ['public/views/batch.html (Playlists et sets)', 'public/lite/import.html'],
    stored: 'data/set-recognition.json',
    initial: 'queued',
    states: {
      queued: { label: 'En attente', meaning: 'attend la fin des analyses lancées avant (une seule à la fois)' },
      running: { label: 'Écoute', meaning: 'analyse en cours' },
      done: { label: 'Terminée', meaning: 'analyse finie' },
      cancelled: { label: 'Arrêtée', meaning: 'arrêtée à la demande (les morceaux déjà reconnus sont gardés)' },
      error: { label: 'Erreur', meaning: 'l\'analyse a échoué' },
      interrupted: { label: 'Interrompue', meaning: 'le serveur a redémarré pendant l\'analyse : à relancer' }
    },
    final: ['done', 'cancelled', 'error', 'interrupted'],
    transitions: {
      queued: ['running', 'cancelled', 'interrupted'],
      running: ['done', 'cancelled', 'error', 'interrupted']
    },
    onRestart: { running: 'interrupted' },
    exit: 'les analyses en attente reprennent après un redémarrage ; celles qui n\'étaient plus dans la file passent « interrompue »'
  },

  upload: {
    title: 'Envoi de fichiers',
    entity: 'un envoi de fichiers depuis l\'ordinateur (Import › Fichiers)',
    files: ['src/localUpload.js'],
    initial: 'receiving',
    shownIn: ['public/views/batch.html (Fichiers)', 'public/lite/import.html'],
    states: {
      receiving: { label: 'Réception', meaning: 'les fichiers arrivent' },
      queued: { label: 'En attente', meaning: 'tous les fichiers sont arrivés, le rangement va commencer' },
      importing: { label: 'Rangement', meaning: 'Beets range les dossiers reçus' },
      done: { label: 'Terminé', meaning: 'tout est rangé' },
      error: { label: 'Erreur', meaning: 'au moins un dossier n\'a pas pu être rangé, ou l\'envoi a échoué' },
      cancelled: { label: 'Annulé', meaning: 'envoi annulé' }
    },
    final: ['done', 'error', 'cancelled'],
    transitions: {
      receiving: ['queued', 'error', 'cancelled'],
      queued: ['importing', 'error', 'cancelled'],
      importing: ['done', 'error']
    },
    exit: 'en mémoire seulement : un redémarrage efface les envois (les fichiers restés plus de 24 h sont supprimés au démarrage)'
  },

  uploadFolder: {
    title: 'Dossier d\'un envoi de fichiers',
    entity: 'un dossier (album) à l\'intérieur d\'un envoi',
    files: ['src/localUpload.js'],
    initial: 'waiting',
    states: {
      waiting: { label: 'En attente', meaning: 'reçu, pas encore rangé' },
      importing: { label: 'Rangement', meaning: 'Beets le range' },
      done: { label: 'Rangé', meaning: 'dans la bibliothèque' },
      error: { label: 'Erreur', meaning: 'introuvable, sans fichier audio, ou refusé par Beets' }
    },
    final: ['done', 'error'],
    transitions: { waiting: ['importing'], importing: ['done', 'error'] }
  },

  activity: {
    title: 'Activité récente',
    entity: 'une demande affichée dans « Recherches en cours » (page Téléchargements)',
    files: ['src/activity.js'],
    shownIn: ['public/views/downloads.html (Recherches en cours)', 'public/lite/downloads.html'],
    initial: 'searching',
    states: {
      searching: { label: 'Recherche', meaning: 'recherche de la source en cours' },
      started: { label: 'Lancée', meaning: 'source trouvée, téléchargement lancé' },
      failed: { label: 'Sans source', meaning: 'rien trouvé : la demande est dans « Échecs »' },
      error: { label: 'Erreur', meaning: 'erreur pendant la recherche' }
    },
    final: ['started', 'failed', 'error'],
    transitions: { searching: ['started', 'failed', 'error'] },
    exit: 'en mémoire seulement'
  },

  albumTrack: {
    title: 'Piste d\'un album suivi piste par piste',
    entity: 'une piste d\'un album téléchargé avec sa liste officielle (plusieurs sources possibles)',
    files: ['src/downloads/albumJobs.js', 'src/downloads/monitor.js'],
    initial: 'pending',
    states: {
      pending: { label: 'À trouver', meaning: 'pas encore de source' },
      downloading: { label: 'Téléchargement', meaning: 'une source la transfère' },
      replacing: { label: 'Autre source', meaning: 'le transfert a échoué : recherche d\'une autre source' },
      completed: { label: 'Reçue', meaning: 'fichier reçu (ou déjà dans la bibliothèque)' },
      missing: { label: 'Introuvable', meaning: 'aucune autre source : l\'album sera rangé sans elle (ou réessayé)' }
    },
    final: ['completed'],
    transitions: {
      pending: ['downloading', 'completed', 'replacing', 'missing'],
      downloading: ['completed', 'replacing', 'missing'],
      replacing: ['downloading', 'missing'],
      missing: ['downloading', 'replacing']
    },
    exit: 'en mémoire seulement : un redémarrage interrompt le suivi'
  },

  transfer: {
    title: 'Fichier en cours de transfert',
    entity: 'un fichier suivi pendant son téléchargement (page Téléchargements)',
    files: ['src/downloads/transfers.js', 'src/downloads/monitor.js', 'src/downloads/albumJobs.js'],
    initial: 'downloading',
    alsoInitial: ['searching'], // ligne d'attente créée directement dans cet état, puis remplacée par le vrai transfert
    states: {
      searching: { label: 'Recherche', meaning: 'ligne d\'attente affichée pendant qu\'on cherche une autre source pour une piste' },
      downloading: { label: 'Téléchargement', meaning: 'demandé à slskd, en file chez la source ou en transfert' },
      completed: { label: 'Reçu', meaning: 'fichier reçu ; le rangement (Beets) suit' }
    },
    final: ['completed'],
    transitions: { downloading: ['completed'] },
    exit: 'retiré du suivi après le rangement, en cas d\'échec du transfert, ou au redémarrage (le suivi est en mémoire)'
  },

  toolRun: {
    title: 'Outil de la page Outils',
    entity: 'une course d\'un outil (analyse, réparation, action Beets ou serveur) lancée depuis la page Outils',
    files: ['src/tools.js'],
    shownIn: ['public/views/tools.html', 'public/lite/tools.html'],
    initial: 'running',
    states: {
      running: { label: 'En cours', meaning: 'le script ou la commande Beets tourne ; sa sortie s\'affiche en direct' },
      done: { label: 'Terminé', meaning: 'fini sans erreur ; son résumé s\'affiche sur la carte de l\'outil' },
      failed: { label: 'Échec', meaning: 'fini avec une erreur (voir la sortie)' },
      stopped: { label: 'Arrêté', meaning: 'arrêté avec le bouton « Arrêter »' }
    },
    final: ['done', 'failed', 'stopped'],
    transitions: { running: ['done', 'failed', 'stopped'] },
    exit: 'en mémoire pendant la course (un redémarrage l\'interrompt) ; le résultat de la dernière course de chaque outil est gardé dans data/tools/state.json'
  },

  downloadCard: {
    title: 'Carte de la page Téléchargements',
    entity: 'un album ou un titre affiché dans « Téléchargements » (regroupe les fichiers en transfert)',
    files: ['src/downloads/state.js'],
    shownIn: ['public/views/downloads.html', 'public/js/download-toast.js', 'public/lite/downloads.html'],
    derived: 'recalculé à chaque affichage à partir des fichiers en transfert : jamais enregistré, jamais changé à la main',
    initial: 'downloading',
    states: {
      downloading: { label: 'En cours', meaning: 'au moins un fichier n\'est pas encore reçu' },
      processing: { label: 'Rangement', meaning: 'tout est reçu, Beets range les fichiers' },
      completed: { label: 'Terminé', meaning: 'reçu et rangé' }
    },
    final: ['completed'],
    transitions: { downloading: ['processing', 'completed'], processing: ['completed'] }
  }
};

// =============================================================================
// Vérification à l'exécution
// =============================================================================

const reported = new Set();

/** Le passage `from` -> `to` est-il déclaré pour cette machine ? (rester dans le même état l'est toujours) */
function isAllowed(machineName, from, to) {
  const machine = MACHINES[machineName];
  if (!machine || !machine.states[to]) return false;
  if (from === to) return true;
  if (from === undefined || from === null) return true; // création de l'objet
  return (machine.transitions[from] || []).includes(to);
}

/**
 * Change l'état d'un objet : `objet[champ] = nouvelÉtat`, exactement comme une affectation.
 * Un passage non déclaré dans MACHINES est signalé une fois dans les logs (jamais bloqué).
 * @param {string} machineName  clé de MACHINES
 * @param {object} entity       l'objet dont l'état change
 * @param {string} to           nouvel état
 * @returns {object} l'objet
 */
function transition(machineName, entity, to, field = 'status') {
  const from = entity[field];
  if (!isAllowed(machineName, from, to)) {
    const key = `${machineName}:${from}>${to}`;
    if (!reported.has(key)) {
      reported.add(key);
      const machine = MACHINES[machineName];
      const why = !machine ? 'machine inconnue' : !machine.states[to] ? `« ${to} » n'est pas un état déclaré` : 'passage non déclaré';
      require('./logger').log(`${i18n.t('log.states_x_x_x_x_in', machine ? machine.title : machineName, from, to, why)}`);
    }
  }
  entity[field] = to;
  return entity;
}

/** État à donner au redémarrage à un objet relu depuis le disque (inchangé s'il n'y a rien de prévu). */
const afterRestart = (machineName, state) => (MACHINES[machineName].onRestart || {})[state] || state;

/** Libellé d'un état, pour l'affichage. */
const labelOf = (machineName, state) => MACHINES[machineName]?.states[state]?.label || state;

/** L'état est-il final ? */
const isFinal = (machineName, state) => (MACHINES[machineName]?.final || []).includes(state);

module.exports = { MACHINES, transition, isAllowed, afterRestart, labelOf, isFinal };
