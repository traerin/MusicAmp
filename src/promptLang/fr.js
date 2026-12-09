'use strict';
/**
 * Paquet de langue de la playlist sur mesure : français. Mots repliés (sans accents, en minuscules).
 * Les libellés affichés (pays, ambiances, énergies…) ne sont pas ici : ils viennent des fichiers lang/ (clés « prompt.* »)
 * ou du navigateur (noms de pays). Voir src/promptLang/index.js pour la forme d'un paquet.
 */
module.exports = {
  code: 'fr',
  // Pays : nationalités et noms → code ISO
  countries: {
  FR: ['francais', 'francaise', 'france', 'fr', 'francophone'], US: ['americain', 'americaine', 'us', 'usa', 'etats-unis', 'etats unis', 'amerique', 'ricain', 'ricains', 'cainri'],
  GB: ['anglais', 'anglaise', 'britannique', 'uk', 'angleterre', 'royaume-uni', 'ecossais', 'gallois'], BE: ['belge', 'belgique'], CA: ['canadien', 'canadienne', 'canada', 'quebecois', 'quebec'],
  CH: ['suisse'], DE: ['allemand', 'allemande', 'allemagne'], IT: ['italien', 'italienne', 'italie'], ES: ['espagnol', 'espagnole', 'espagne'], PT: ['portugais', 'portugaise', 'portugal'],
  JM: ['jamaicain', 'jamaicaine', 'jamaique'], BR: ['bresilien', 'bresilienne', 'bresil'], JP: ['japonais', 'japonaise', 'japon'], KR: ['coreen', 'coreenne', 'coree', 'k-pop', 'kpop'],
  ML: ['malien', 'malienne', 'mali'], SN: ['senegalais', 'senegalaise', 'senegal'], NG: ['nigerian', 'nigeriane', 'nigeria'], CI: ['ivoirien', 'ivoirienne', "cote d'ivoire"],
  CD: ['congolais', 'congolaise', 'congo'], CM: ['camerounais', 'camerounaise', 'cameroun'], MA: ['marocain', 'marocaine', 'maroc'], DZ: ['algerien', 'algerienne', 'algerie'], TN: ['tunisien', 'tunisienne', 'tunisie'],
  SE: ['suedois', 'suedoise', 'suede'], NO: ['norvegien', 'norvegienne', 'norvege'], NL: ['neerlandais', 'hollandais', 'pays-bas', 'hollande'], IE: ['irlandais', 'irlandaise', 'irlande'],
  AU: ['australien', 'australienne', 'australie'], MX: ['mexicain', 'mexicaine', 'mexique'], CU: ['cubain', 'cubaine', 'cuba'], CO: ['colombien', 'colombienne', 'colombie'], AR: ['argentin', 'argentine'],
  ZA: ['sud-africain', 'sud-africaine', 'afrique du sud'], GH: ['ghaneen', 'ghana'], ET: ['ethiopien', 'ethiopienne', 'ethiopie'], IS: ['islandais', 'islande'], FI: ['finlandais', 'finlande'],
  RU: ['russe', 'russie'], GR: ['grec', 'grecque', 'grece'], TR: ['turc', 'turque', 'turquie'], IN: ['indien', 'indienne', 'inde'], AT: ['autrichien', 'autrichienne', 'autriche'], PL: ['polonais', 'pologne'], DK: ['danois', 'danemark']
},
  // Régions : plusieurs pays d'un coup (identifiants : src/promptLang/index.js)
  regions: {
    africa: ['africain', 'africaine', 'africains', 'afrique'], latam: ['latino', 'latine', 'latinos', 'sudamericain', 'sud-americain'],
    europe: ['europeen', 'europeenne', 'europe'], nordic: ['scandinave', 'nordique'], caribbean: ['caribeen', 'antillais', 'antilles', 'caraibes'],
    northam: ['nord-americain'], maghreb: ['maghrebin', 'maghreb']
  },
  // Synonymes de genres → mots de genre (ceux de trackFeatures.genreWords)
  genreSyn: { 'hip-hop': 'rap', 'hip hop': 'rap', hiphop: 'rap', electro: 'electronic', electronique: 'electronic', 'drum and bass': 'dnb', 'drum & bass': 'dnb', 'drum n bass': 'dnb', 'd&b': 'dnb', rnb: 'r&b', 'r\'n\'b': 'r&b', variete: 'variete', 'chanson francaise': 'chanson', classique: 'classical', 'musique classique': 'classical', metal: 'metal', 'jazz manouche': 'jazz', afro: 'afrobeat', 'k-pop': 'pop', reggaeton: 'reggaeton', 'musique du monde': 'world', 'musiques du monde': 'world' },
  // Énergie
  energy: {
  calm: ['calme', 'calmes', 'pose', 'posee', 'poses', 'chill', 'tranquille', 'tranquilles', 'doux', 'douce', 'relax', 'relaxant', 'detente', 'zen', 'pour dormir', 'pour travailler', 'lent', 'lents', 'lente'],
  groove: ['dansant', 'dansante', 'dansants', 'entrainant', 'entrainante', 'groovy', 'groove', 'festif', 'festive', 'pour danser', 'soiree'],
  energy: ['energique', 'energiques', 'enerve', 'enervee', 'enerves', 'pechu', 'pechue', 'a fond', 'pour courir', 'sport', 'muscu', 'intense', 'rapide', 'rapides', 'bourrin', 'violent', 'qui bouge', 'qui envoie']
},
  // Ambiances (« Moods » de Plex, en anglais dans la bibliothèque) : mots qui les désignent dans une phrase
  moods: {aggressive: ['agressif', 'agressive'], angry: ['colere', 'rageur', 'rageuse'], atmospheric: ['atmospherique', 'planant', 'planante'], bittersweet: ['doux amer', 'douce amere'], brooding: ['sombre', 'sombres', 'tenebreux'], calm: ['apaise', 'apaisant', 'apaisante'], celebratory: ['celebration'], cheerful: ['joyeux', 'joyeuse', 'gai', 'gaie'], confident: ['assure', 'confiant'], dark: ['noir', 'noire'], dreamy: ['reveur', 'reveuse', 'onirique'], elegant: ['elegant', 'elegante', 'chic'], energetic: [], ethereal: ['ethere', 'etheree', 'aerien', 'aerienne'], fun: ['fun', 'rigolo', 'amusant'], gloomy: ['morose', 'deprimant'], happy: ['heureux', 'heureuse', 'bonne humeur'], hypnotic: ['hypnotique'], intense: [], intimate: ['intime', 'intimiste'], 'laid back mellow': ['decontracte', 'cool'], 'laid back': ['decontracte'], mellow: [], melancholy: ['melancolique', 'melancoliques', 'melancolie', 'nostalgique', 'triste', 'tristes'], mysterious: ['mysterieux', 'mysterieuse'], nostalgic: ['nostalgie'], 'party time': ['fete', 'faire la fete'], passionate: ['passionne', 'passionnee'], peaceful: ['paisible', 'serein', 'sereine'], playful: ['espiegle', 'leger', 'legere'], poignant: ['poignant', 'emouvant', 'emouvante'], reflective: ['contemplatif', 'contemplative', 'introspectif'], relaxed: ['detendu', 'detendue'], romantic: ['romantique', 'romantiques', 'amoureux', 'love'], rousing: ['galvanisant', 'motivant', 'motivante'], sad: ['chagrin'], sensual: ['sensuel', 'sensuelle', 'sexy'], sentimental: ['sentimental', 'sentimentale'], sophisticated: ['raffine', 'raffinee'], soothing: ['reconfortant'], sweet: ['mignon'], tender: ['tendre', 'tendresse'], warm: ['chaleureux', 'chaleureuse', 'chaleur'], wistful: ['regret'], yearning: ['langoureux', 'langoureuse']},
  stop: ['je', 'j', 'veux', 'voudrais', 'aimerais', 'peux', 'tu', 'me', 'moi', 'fais', 'fait', 'faire', 'cree', 'creer', 'genere', 'generer', 'une', 'un', 'des', 'de', 'du', 'd', 'la', 'le', 'les', 'l', 'a', 'au', 'aux', 'en', 'et', 'ou', 'avec', 'pour', 'sur', 'dans', 'playlist', 'liste', 'morceaux', 'morceau', 'titres', 'titre', 'chansons', 'musique', 'musiques', 'son', 'sons', 'son', 'trucs', 'truc', 'style', 'genre', 'type', 'annees', 'annee', 'ans', 'peu', 'beaucoup', 'surtout', 'aussi', 'plutot', 'bien', 'tres', 'que', 'qui', 'quelques', 'stp', 'svp', 's\'il', 'plait', 'mix', 'mixe', 'melange', 'old', 'school', 'bon', 'bons', 'bonne', 'bonnes', 'meilleur', 'meilleurs', 'quoi', 'genre', 'mais', 'puis', 'ensuite', 'entre', 'potes', 'amis', 'copains', 'famille', 'moment', 'ambiance', 'vibe', 'vibes'],
  // Nombre de titres, durée
  countWords: ['titres', 'morceaux', 'chansons', 'sons', 'tracks'],
  hourWords: ['h', 'heure', 'heures'],
  minuteWords: ['min', 'minutes', 'mn'],
  // Exclusions : « pas de X », « sans X »… (motif d'expression régulière, sur le texte replié)
  exclude: "(?:(?:veux|veut|voulons|voudrais|souhaite|aime|mais)\\s+pas|pas\\s+(?:trop\\s+)?(?=(?:de|d'|du|des)\\b))\\s*(?:(?<de>de|d'|du|des)\\b\\s*)?|(?:sans|sauf|hors|aucun|aucune|ni|excepte|exclure|evite[rz]?)\\b\\s*",
  // Fin d'une exclusion, séparateurs de blocs
  excludeEnd: ['et', 'puis', 'mais', 'avec', 'plutot', 'par contre'],
  separators: ['et', 'puis', 'plus'],
  // Petits mots qui relient une expression inconnue (« diner entre amis »)
  glue: ['de', 'du', 'des', 'd', 'la', 'le', 'les', 'l', 'pour', 'entre', 'en', 'a', 'au', 'aux', 'avec', 'un', 'une', 'et'],
  // Abréviations dites à voix haute dans les noms d'artistes
  said: { dr: ['docteur'], mc: ['emsi'], dj: ['didji'], st: ['saint'], mr: ['mister'], jr: ['junior'] },
  elision: ['de', 'd', 'le', 'la', 'l']
};
