'use strict';
/**
 * node-taglib-sharp, corrigé une fois au chargement (sans toucher à node_modules : la correction survit aux mises à jour).
 *
 * Trame ID3v2 UFID (identifiant unique : MusicBrainz, boutiques…) : la bibliothèque coupe son contenu à chaque octet nul.
 * Quand l'identifiant (binaire) en contient un, la trame n'est pas comprise, son propriétaire reste vide, et la réécriture
 * du fichier échoue (« Argument null: text was not provided ») : plus aucun tag ne peut être écrit dans ce fichier.
 * Norme ID3 : propriétaire jusqu'au PREMIER octet nul, puis l'identifiant tel quel. Lue ainsi, la trame est réécrite à
 * l'identique (rien n'est perdu).
 */
let patched = false;
module.exports = function taglib() {
  const t = require('node-taglib-sharp');
  if (patched) return t;
  patched = true;
  try {
    const Ufid = require('node-taglib-sharp/dist/id3v2/frames/uniqueFileIdentifierFrame').default;
    const { ByteVector, StringType } = t;
    const original = Ufid.prototype.parseFields;
    Ufid.prototype.parseFields = function parseFields(data) {
      const zero = data.find(ByteVector.getTextDelimiter(StringType.Latin1));
      if (zero < 0) return original.call(this, data);
      this._owner = data.subarray(0, zero).toString(StringType.Latin1);
      this._identifier = data.subarray(zero + 1).toByteVector();
    };
  } catch (e) { /* autre version de la bibliothèque : laissée telle quelle */ }
  return t;
};
