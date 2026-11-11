/**
 * Lecture d'une liste à importer (Import › Import par liste) : texte collé, fichier .txt, .csv ou .json.
 * Partagé par la page Import du site normal (views/batch.html) et celle de la version light (lite/import.html).
 *
 * Chaque ligne devient { kind: 'url', url } ou { kind: 'text', text } / { kind: 'text', artist, title, album },
 * avec éventuellement mode ('track' | 'album'), quality ('greater' | 'exact' | 'lower') et pick (choix déjà fait).
 */
(function () {
  const strip = (s) => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const isUrl = (s) => /^https?:\/\/\S+$/i.test(String(s || '').trim());

  /** Nom de colonne / de champ -> champ interne. */
  function fieldOf(name) {
    const n = strip(name);
    if (!n) return null;
    if (/\b(uri|isrc|id)\b/.test(n) && !/\b(url|link)\b/.test(n)) return null;
    if (/\b(url|link|lien)\b/.test(n)) return 'url';
    if (/\b(artist|artists|artiste|artistes|interprete)\b/.test(n)) return 'artist';
    if (/\b(album|release)\b/.test(n)) return 'album';
    if (/\b(title|titre|track|song|morceau|name|nom)\b/.test(n)) return 'title';
    if (/\b(query|recherche|search|text|texte|q|ligne|line)\b/.test(n)) return 'text';
    if (/\b(mode|type)\b/.test(n)) return 'mode';
    if (/\bqualit/.test(n)) return 'quality';
    return null;
  }

  function parseMode(v) {
    const n = strip(v);
    if (/^(album|lp|ep|disque)/.test(n)) return 'album';
    if (/^(track|morceau|titre|single|song)/.test(n)) return 'track';
    return '';
  }

  function parseQuality(v) {
    const n = strip(v);
    if (!n) return '';
    if (/(flac|greater|lossless|sans perte|wav|alac)/.test(n)) return 'greater';
    if (/(320|exact)/.test(n)) return 'exact';
    if (/(lower|mp3|128|192|256|lossy|inferieur)/.test(n)) return 'lower';
    return '';
  }

  /** Une ligne de texte libre : lien, « Artiste - Titre » (si l'option est cochée) ou recherche par mots. */
  function lineToItem(line, split, defaultMode) {
    const text = String(line || '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    if (isUrl(text)) return { kind: 'url', url: text };
    if (split) {
      const m = text.match(/^(.+?)\s+[-–—]\s+(.+)$/);
      if (m) return defaultMode === 'album' ? { kind: 'text', artist: m[1].trim(), album: m[2].trim() } : { kind: 'text', artist: m[1].trim(), title: m[2].trim() };
    }
    return { kind: 'text', text };
  }

  /** Un enregistrement (champs déjà nommés) -> ligne d'aperçu. */
  function recordToItem(rec, split, defaultMode) {
    const get = (k) => String(rec[k] == null ? '' : rec[k]).replace(/\s+/g, ' ').trim();
    const mode = parseMode(get('mode'));
    const quality = parseQuality(get('quality'));
    let item = null;
    if (get('url')) {
      item = isUrl(get('url')) ? { kind: 'url', url: get('url') } : null;
    } else if (get('artist') && (get('title') || get('album'))) {
      item = { kind: 'text', artist: get('artist'), title: get('title'), album: get('album') };
    } else if (get('text')) {
      item = lineToItem(get('text'), split, mode || defaultMode);
    } else if (get('title') || get('album')) {
      item = lineToItem(get('title') || get('album'), false, defaultMode);
    }
    if (!item) return null;
    if (mode) item.mode = mode;
    else if (item.kind === 'text' && item.album && !item.title) item.mode = 'album';
    if (quality) item.quality = quality;
    return item;
  }

  /** CSV : séparateur détecté sur la 1re ligne, guillemets et sauts de ligne entre guillemets gérés. */
  function parseCsv(text) {
    const head = text.split(/\r?\n/, 1)[0] || '';
    const count = (ch) => { let n = 0; let q = false; for (const c of head) { if (c === '"') q = !q; else if (c === ch && !q) n++; } return n; };
    const delim = [',', ';', '\t'].map((d) => [d, count(d)]).sort((a, b) => b[1] - a[1])[0];
    const sep = delim[1] > 0 ? delim[0] : null;
    const out = [];
    let row = [];
    let cell = '';
    let quoted = false;
    const endCell = () => { row.push(cell); cell = ''; };
    const endRow = () => { endCell(); if (row.some((c) => c.trim() !== '')) out.push(row); row = []; };
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c;
      } else if (c === '"' && cell === '') quoted = true;
      else if (sep && c === sep) endCell();
      else if (c === '\n') endRow();
      else if (c === '\r') { /* ignoré (\r\n) */ } else cell += c;
    }
    if (cell !== '' || row.length) endRow();
    return out;
  }

  function csvToItems(text, split, defaultMode) {
    const table = parseCsv(text);
    if (!table.length) return [];
    const fields = table[0].map(fieldOf);
    const hasHeader = fields.some(Boolean);
    const items = [];
    if (hasHeader) {
      for (const cells of table.slice(1)) {
        const rec = {};
        fields.forEach((f, i) => { if (f && rec[f] === undefined) rec[f] = cells[i]; }); // 1re colonne de chaque champ
        items.push(recordToItem(rec, split, defaultMode));
      }
    } else {
      for (const cells of table) {
        if (cells.length === 1) items.push(recordToItem({ text: cells[0] }, split, defaultMode));
        else items.push(recordToItem({ artist: cells[0], title: cells[1], album: cells[2] }, false, defaultMode));
      }
    }
    return items;
  }

  function jsonToItems(text, split, defaultMode) {
    let data = JSON.parse(text);
    if (!Array.isArray(data)) {
      const list = data && typeof data === 'object' ? Object.values(data).find(Array.isArray) : null;
      if (!list) throw new Error('Le JSON doit être une liste (ou contenir une liste).');
      data = list;
    }
    return data.map((entry) => {
      if (typeof entry === 'string') return recordToItem({ text: entry }, split, defaultMode);
      if (entry && typeof entry === 'object') {
        const rec = {};
        for (const [key, value] of Object.entries(entry)) {
          const f = fieldOf(key);
          if (f && rec[f] === undefined && (typeof value === 'string' || typeof value === 'number')) rec[f] = value;
        }
        const item = recordToItem(rec, split, defaultMode);
        // Fichier exporté depuis la file : le résultat choisi dans les propositions est repris tel quel
        const p = entry.pick;
        if (item && p && typeof p === 'object' && (p.type === 'track' || p.type === 'album') && typeof p.title === 'string' && p.title) {
          item.pick = p;
          item.mode = p.type;
        }
        return item;
      }
      return null;
    });
  }

  function textToItems(text, split, defaultMode) {
    return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('//')).map((l) => lineToItem(l, split, defaultMode));
  }

  /**
   * Détecte le format (extension, sinon contenu) et renvoie { items, ignored } : les lignes reconnues, et le nombre de
   * lignes ignorées (doublons, vides). Texte vide : { items: [], ignored: null } (le compteur précédent reste affiché).
   * @param {{ split: boolean, defaultMode: 'track'|'album' }} options « Artiste - Titre » séparés, type par défaut
   */
  function parseInput(rawText, filename, { split, defaultMode }) {
    const text = String(rawText || '').replace(/^﻿/, '');
    const name = String(filename || '').toLowerCase();
    const trimmed = text.trim();
    if (!trimmed) return { items: [], ignored: null };

    let items;
    if (name.endsWith('.json') || (!name && /^[\[{]/.test(trimmed))) items = jsonToItems(trimmed, split, defaultMode);
    else if (name.endsWith('.csv') || name.endsWith('.tsv')) items = csvToItems(text, split, defaultMode);
    else {
      // texte collé : un CSV n'est reconnu que si sa 1re ligne est un en-tête (« artist;title »…)
      const first = trimmed.split(/\r?\n/, 1)[0];
      const cols = first.split(/[;\t,]/);
      const looksCsv = cols.length > 1 && cols.map(fieldOf).filter(Boolean).length >= 2;
      items = looksCsv ? csvToItems(text, split, defaultMode) : textToItems(text, split, defaultMode);
    }

    const out = [];
    const seen = new Set();
    let ignored = 0;
    for (const item of items) {
      if (!item) { ignored++; continue; }
      const key = `${item.kind}|${item.mode || defaultMode}|${(item.url || labelOf(item)).toLowerCase()}`;
      if (seen.has(key)) { ignored++; continue; }
      seen.add(key);
      out.push(item);
    }
    return { items: out, ignored };
  }

  function labelOf(item) {
    if (item.kind === 'url') return item.url;
    if (item.artist) return `${item.artist} – ${item.title || item.album || ''}`;
    return item.text || '';
  }

  window.ImportParse = { parseInput, labelOf };
})();
