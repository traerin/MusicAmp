/** Choix du fichier d'un morceau : le bon mot au mauvais endroit (album, artiste, « thank » pour « hank ») n'est pas le bon titre. */
const assert = require('assert');
const { judge, holdsWord } = require('../../src/downloads/titleCheck');
const words = (t) => t.toLowerCase().split(/[^a-z0-9àéè]+/).filter((w) => w.length > 1);
const T = (artist, title, file) => judge({ artist, title }, file);
const W = (text, file) => judge({ text, words: words(text) }, file);
const CREDITS = 'Bryce Dessner; Kronos Quartet/2013 - Dessner Aheym/04 - David Harrington, John Sherba, Hank Dutt, David Cossin, Bryce Dessner, Lisa Kaplan, Dave Nelson, Jeffrey Zeigler, Brooklyn Youth Chorus, Dianne Berkun - Tour Eiffel.flac';
const cases = [
  // Demande avec artiste et titre
  ['no', T('Kaplan', 'Hank', 'M/Hank - Tour Eiffel.flac')], ['no', T('Kaplan', 'Hank', 'M/Kaplan - Hank - 03 - Tour Eiffel.flac')], ['no', T('Kaplan', 'Hank', 'Kaplan/Hank/Kaplan - Hank - Tour Eiffel.flac')],
  ['no', T('Kaplan', 'Hank', 'Kaplan/Thank you.flac')], ['no', T('Kaplan', 'Hank', 'Kaplan/Bank.flac')], ['doubt', T('Kaplan', 'Hank', 'M/Kaplan - Hank - Some Label.flac')],
  ['ok', T('Kaplan', 'Hank', 'M/Kaplan - Hank.flac')], ['ok', T('Kaplan', 'Hank', 'Kaplan/Hank/01 Hank.flac')], ['ok', T('Kaplan', 'Hank', 'M/Hank - Kaplan.flac')], ['ok', T('Kaplan', 'Hank', 'M/03 - Hank (feat. X).flac')],
  ['ok', T('Kaplan', 'Hank', 'M/Kaplan - Hank - Radio Edit.flac')], ['ok', T('Kaplan', 'Hank', 'M/03-kaplan-hank-0f07bff3.flac')], ['ok', T('Kaplan', 'Hank', 'M/kaplanhank.flac')], ['ok', T('Kaplan', 'Hank', 'M/Kaplan_-_Hank.flac')],
  ['ok', T('Daft Punk', 'One More Time', 'Daft Punk/Discovery/01. One More Time.flac')], ['ok', T('Daft Punk', 'One More Time', 'x/DaftPunk - OneMoreTime.flac')], ['ok', T('AC/DC', 'T.N.T.', 'x/ACDC - T.N.T..flac')],
  ['ok', T('Beyoncé', 'Déjà Vu', 'x/Beyonce - Deja Vu (ft. Jay-Z).flac')], ['ok', T('Queen', "Don't Stop Me Now", 'x/Queen - Dont Stop Me Now.flac')], ['ok', T('Air', 'La Femme d’Argent', "Air/Moon Safari/01 - La femme d'argent.flac")],
  ['ok', T('Médine', 'Grenier à seum', 'x/01 - Médine x Booba - Grenier à seum.flac')], ['ok', T('Orelsan', 'La Quête', 'x/Orelsan - Civilisation - 02 - La Quête.flac')], ['ok', T('Fugees', 'Fu-Gee-La', 'x/Fugees - Fu-Gee-La.flac')],
  ['ok', T('Metallica', 'Metallica', 'x/Metallica - Metallica.flac')], ['no', T('Metallica', 'Metallica', 'x/Metallica - One.flac')], ['ok', T('', 'Hank', 'x/Hank.flac')], ['ok', T('東京', '愛', 'x/東京 - 愛.flac')],
  ['ok', T('Kaplan & Friends', 'Hank', 'x/Hank - Kaplan.flac')], ['ok', T('Moby', 'Porcelain', 'x/Moby - Porcelain (2015 Remaster).flac')],
  // Recherche par mots
  ['no', W('Kaplan - Hank', 'Kaplan/Hank/03 Tour Eiffel.flac')], ['no', W('Kaplan - Hank', 'Hank/Kaplan - Tour Eiffel.flac')], ['no', W('Kaplan - Hank', 'x/Kaplan - Hank - 03 - Tour Eiffel.flac')], ['no', W('Kaplan Hank', 'Kaplan/Hank/03 Tour Eiffel.flac')],
  ['ok', W('Kaplan - Hank', 'x/Kaplan - Hank.flac')], ['ok', W('Kaplan - Hank', 'x/Hank - Kaplan.flac')], ['ok', W('Kaplan - Hank', 'Kaplan/Best of/07 Hank.flac')], ['ok', W('Hank - Kaplan', 'Kaplan/Best of/07 Hank.flac')],
  ['ok', W('Kaplan Hank', 'Kaplan/Hank/01 Hank.flac')], ['ok', W('daft punk discovery one more time', 'Daft Punk/Discovery/01 One More Time.flac')], ['ok', W('moby porcelain', 'Moby/Play/03 Porcelain.flac')]
  , // Musiciens crédités dans le nom du fichier (cas réel : Hank Dutt et Lisa Kaplan)
  ['no', T('Kaplan', 'Hank', CREDITS)], ['no', W('Kaplan - Hank', CREDITS)], ['no', W('Kaplan Hank', CREDITS)], ['ok', T('Bryce Dessner', 'Tour Eiffel', CREDITS)], ['ok', W('Bryce Dessner Tour Eiffel', CREDITS)], ['ok', W('Bryce Dessner - Tour Eiffel', CREDITS)],
  ['doubt', T('Kaplan', 'Hank', 'x/Kaplan - Hank Goes To Paris.flac')], ['ok', T('Kaplan', 'Hank', 'x/Kaplan & Friends - Hank.flac')], ['ok', W('one more time daft punk', 'x/One More Time - Daft Punk.flac')], ['ok', W('kaplan hank', 'x/Kaplan Hank - 320.flac')]
];
cases.forEach(([want, got], i) => assert.strictEqual(got, want, `cas ${i + 1} : attendu ${want}, obtenu ${got}`));
assert(!holdsWord(['thanks'], 'hank') && holdsWord(['hanks'], 'hank') && holdsWord(['daftpunk'], 'punk', ['daft', 'punk']) && holdsWord(['acdc'], 'dc', ['ac', 'dc']));
console.log(`✓ Choix du morceau : ${cases.length} cas, tout est bon.`);
