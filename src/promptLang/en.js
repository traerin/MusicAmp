'use strict';
/**
 * Paquet de langue de la playlist sur mesure : anglais. Même forme que fr.js (voir src/promptLang/index.js).
 * Mots repliés (sans accents, en minuscules).
 */
module.exports = {
  code: 'en',
  countries: {
    FR: ['french', 'france'], US: ['american', 'usa', 'america', 'united states', 'us rap'],
    GB: ['british', 'english', 'uk', 'england', 'britain', 'great britain', 'scottish', 'scotland', 'welsh', 'wales'], BE: ['belgian', 'belgium'],
    CA: ['canadian', 'canada', 'quebecois'], CH: ['swiss', 'switzerland'], DE: ['german', 'germany'], IT: ['italian', 'italy'], ES: ['spanish', 'spain'],
    PT: ['portuguese', 'portugal'], JM: ['jamaican', 'jamaica'], BR: ['brazilian', 'brazil'], JP: ['japanese', 'japan'], KR: ['korean', 'korea', 'south korea'],
    ML: ['malian'], SN: ['senegalese'], NG: ['nigerian'], CI: ['ivorian', 'ivory coast'], CD: ['congolese'], CM: ['cameroonian'], MA: ['moroccan', 'morocco'],
    DZ: ['algerian', 'algeria'], TN: ['tunisian'], SE: ['swedish', 'sweden'], NO: ['norwegian', 'norway'], NL: ['dutch', 'netherlands', 'holland'],
    IE: ['irish', 'ireland'], AU: ['australian', 'australia'], MX: ['mexican'], CU: ['cuban'], CO: ['colombian'], AR: ['argentinian', 'argentinean'],
    ZA: ['south african', 'south africa'], GH: ['ghanaian'], ET: ['ethiopian'], IS: ['icelandic', 'iceland'], FI: ['finnish', 'finland'], RU: ['russian'],
    GR: ['greek', 'greece'], TR: ['turkish'], IN: ['indian', 'india'], AT: ['austrian'], PL: ['polish', 'poland'], DK: ['danish', 'denmark']
  },
  regions: {
    africa: ['african', 'africa'], latam: ['latin', 'latino', 'latinos', 'latin american', 'south american'], europe: ['european', 'europe'],
    nordic: ['scandinavian', 'nordic'], caribbean: ['caribbean', 'west indian'], northam: ['north american'], maghreb: ['maghreb', 'north african']
  },
  genreSyn: {
    'hip-hop': 'rap', 'hip hop': 'rap', hiphop: 'rap', electro: 'electronic', 'electronic music': 'electronic', 'drum and bass': 'dnb', 'drum & bass': 'dnb',
    'drum n bass': 'dnb', 'd&b': 'dnb', rnb: 'r&b', 'r and b': 'r&b', 'rhythm and blues': 'r&b', 'classical music': 'classical', 'world music': 'world',
    'french chanson': 'chanson', afro: 'afrobeat', 'k-pop': 'pop', 'rock and roll': 'rock', "rock 'n' roll": 'rock', 'rock n roll': 'rock'
  },
  energy: {
    calm: ['calm', 'chill', 'chilled', 'chilled out', 'relaxing', 'relax', 'soft', 'gentle', 'slow', 'quiet', 'to sleep', 'for sleeping', 'sleep', 'to work', 'for work', 'for working', 'working', 'to study', 'for studying', 'focus', 'zen'],
    groove: ['danceable', 'dancing', 'to dance', 'for dancing', 'groovy', 'groove', 'upbeat', 'festive', 'catchy', 'feel good', 'feel-good'],
    energy: ['energetic', 'high energy', 'intense', 'fast', 'powerful', 'workout', 'gym', 'running', 'to run', 'for running', 'sport', 'sports', 'pumped', 'hype', 'banging', 'hard hitting', 'loud']
  },
  moods: {
    aggressive: ['aggressive'], angry: ['angry', 'furious'], atmospheric: ['atmospheric', 'spacey'], bittersweet: ['bittersweet'], brooding: ['brooding'],
    calm: ['peaceful calm'], celebratory: ['celebratory', 'celebration'], cheerful: ['cheerful', 'cheery'], confident: ['confident'], dark: ['dark'],
    dreamy: ['dreamy'], elegant: ['elegant', 'classy'], ethereal: ['ethereal'], fun: ['fun', 'funny'], gloomy: ['gloomy', 'depressing'],
    happy: ['happy', 'good mood'], hypnotic: ['hypnotic'], intimate: ['intimate'], 'laid back': ['laid back', 'laid-back', 'laidback'], mellow: ['mellow'],
    melancholy: ['melancholy', 'melancholic'], mysterious: ['mysterious'], nostalgic: ['nostalgic', 'nostalgia'], 'party time': ['party', 'partying', 'party time'],
    passionate: ['passionate'], peaceful: ['peaceful', 'serene'], playful: ['playful'], poignant: ['poignant', 'moving'], reflective: ['reflective', 'contemplative', 'introspective'],
    relaxed: ['relaxed'], romantic: ['romantic', 'love songs', 'in love'], rousing: ['rousing', 'motivating', 'motivational', 'uplifting'], sad: ['sad'],
    sensual: ['sensual', 'sexy'], sentimental: ['sentimental'], sophisticated: ['sophisticated', 'refined'], soothing: ['soothing', 'comforting'], sweet: ['sweet'],
    tender: ['tender'], warm: ['warm'], wistful: ['wistful'], yearning: ['yearning']
  },
  stop: ['i', 'i\'d', 'id', 'want', 'wanna', 'would', 'like', 'love', 'make', 'me', 'my', 'give', 'create', 'generate', 'play', 'put', 'a', 'an', 'the', 'some', 'any', 'of', 'from',
    'with', 'for', 'in', 'on', 'to', 'by', 'or', 'playlist', 'list', 'songs', 'song', 'tracks', 'track', 'tunes', 'music', 'stuff', 'things', 'style', 'genre', 'type',
    'years', 'year', 'era', 'bit', 'little', 'lot', 'lots', 'mostly', 'mainly', 'also', 'rather', 'very', 'really', 'please', 'pls', 'mix', 'good', 'best', 'great',
    'between', 'friends', 'family', 'vibe', 'vibes', 'mood', 'just', 'only', 'more', 'something', 'kind', 'sort', 'old', 'school', 'that', 'which', 'is', 'are', 'be', 'can', 'you', 'we', 'it', 'era', 'decade', 'us'],
  countWords: ['songs', 'tracks', 'titles', 'tunes'],
  hourWords: ['h', 'hr', 'hrs', 'hour', 'hours'],
  minuteWords: ['min', 'mins', 'minute', 'minutes'],
  exclude: "(?:(?:do\\s+not|don'?t|dont|doesn'?t)\\s+(?:want|like|need|include)|but\\s+not|nothing\\s+(?:by|from)|none\\s+of|no\\s+more|not)\\s+(?:any\\s+)?|(?:without|except|excluding|exclude|avoid|avoiding|minus|no)\\s+(?:any\\s+)?",
  excludeEnd: ['and', 'then', 'but', 'with', 'rather', 'instead'],
  separators: ['and', 'then', 'plus'],
  glue: ['of', 'the', 'a', 'an', 'for', 'with', 'in', 'on', 'to', 'at', 'and', 'between', 'among'],
  said: { dr: ['doctor'], mc: ['em see', 'emcee'], dj: ['deejay', 'dee jay'], st: ['saint'], mr: ['mister'], jr: ['junior'] },
  elision: []
};
