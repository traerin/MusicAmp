/**
 * Titres de vidéos musicales : [titre brut, chaîne, artiste attendu (null : aucun), titre attendu].
 * Mêmes cas dans l'extension MusicAmp pour Firefox (tests/title-cleaning.test.js) : les deux doivent donner le même résultat.
 */
module.exports = [
  // Crochets ordinaires : label ou chaîne retiré, version et invité gardés, titre jamais vidé
  ['Donald Dust - The Muscle and the Sinew (The Wicked Dub) [Enter Planet Dust]', 'Enter Planet Dust', 'Donald Dust', 'The Muscle and the Sinew (The Wicked Dub)'],
  ['Artist - Song [Some Label]', '', 'Artist', 'Song'],
  ['Artist - Song [Club Remix] [LABEL012]', '', 'Artist', 'Song [Club Remix]'],
  ['Artist - Song [feat. Joe]', '', 'Artist', 'Song [feat. Joe]'],
  ['[Some Label] Artist - Song', '', 'Artist', 'Song'],
  ['marino2 - Wildest Word【useless seconds】', 'useless seconds', 'marino2', 'Wildest Word'],
  ['Wildest Word【useless seconds】', 'marino2', null, 'Wildest Word'],
  ['Artist - Song【Club Remix】', '', 'Artist', 'Song [Club Remix]'],
  ['Artist - Song【Extended Mix】【Some Label】', '', 'Artist', 'Song [Extended Mix]'],
  ['Artist - Song【Radio Edit】', '', 'Artist', 'Song [Radio Edit]'],
  ['Artist - Song【Original Mix】', '', 'Artist', 'Song'],
  ['Artist - Song（feat. Joe）', '', 'Artist', 'Song (feat. Joe)'],
  ['Artist - Song❨feat. Joe❩', '', 'Artist', 'Song (feat. Joe)'],
  ['Artist - Song⟪VIP Mix⟫', '', 'Artist', 'Song [VIP Mix]'],
  ['Artist - Song〔Label〕', '', 'Artist', 'Song'],
  ['Artist - Song〖Label〗', '', 'Artist', 'Song'],
  ['Artist - Song［Label］', '', 'Artist', 'Song'],
  ['Artist - Song｛Label｝', '', 'Artist', 'Song'],
  ['Artist - Song❲Label❳', '', 'Artist', 'Song'],
  ['Artist - Song 〈Official Audio〉', '', 'Artist', 'Song'],
  ['Artist － Song', '', 'Artist', 'Song'],
  ['Artist ― Song', '', 'Artist', 'Song'],
  ['Artist　-　Song　【Label】', '', 'Artist', 'Song'],
  ['米津玄師 MV「Lemon」', '米津玄師', '米津玄師', 'Lemon'],
  ['YOASOBI「アイドル」 Official Music Video', 'Ayase / YOASOBI', 'YOASOBI', 'アイドル'],
  ['LiSA 『紅蓮華』 -MUSiC CLiP-', 'LiSA Official YouTube', 'LiSA', '紅蓮華'],
  ['Ado「うっせぇわ」(Remix)', 'Ado', 'Ado', 'うっせぇわ (Remix)'],
  ['IU(아이유) _ 〈Palette〉 (feat. G-DRAGON) MV', '이지금 [IU Official]', 'IU(아이유)', 'Palette (feat. G-DRAGON)'],
  ['ヨルシカ - 「だから僕は音楽を辞めた」', 'ヨルシカ / n-buna Official', 'ヨルシカ', 'だから僕は音楽を辞めた'],
  ['Artist - Song「MV」', '', 'Artist', 'Song'],
  ['周杰倫 Jay Chou【告白氣球 Love Confession】Official MV', '周杰倫 Jay Chou', '周杰倫 Jay Chou', '告白氣球 Love Confession'],
  ['Artist - Song «Live»', '', 'Artist', 'Song «Live»'],
  ['Artist - Song (Interlude)', '', 'Artist', 'Song (Interlude)'],
  ['Artist - Song【open', '', 'Artist', 'Song【open'],
  ['Normal Title', 'Some Channel', null, 'Normal Title']
];
