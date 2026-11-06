#!/usr/bin/env node
/**
 * Diagnostic réseau des recherches, depuis le conteneur (ne modifie rien) :
 *   docker exec music-automation node scripts/diag-reseau.js
 *
 * Pour chaque site interrogé par les recherches et les pochettes, 3 essais :
 *   - DNS (résolveur du conteneur, donc celui du serveur : AdGuard Home, Unbound…), puis le même nom via un DNS public
 *     (1.1.1.1) pour comparer ;
 *   - connexion, chiffrement (TLS) et première réponse d'une vraie requête HTTPS, et le total.
 * Le 1er essai montre le cas « rien en cache » ; les suivants, l'effet du cache DNS.
 * Puis une rafale de 60 résolutions simultanées (ce que provoque une recherche) : révèle une limite de débit du DNS local
 * (ex. « Limite de taux » d'AdGuard Home) par des réponses retardées de 4 s.
 */
const dns = require('dns');
const https = require('https');
const fs = require('fs');

const HOSTS = [
  ['Deezer (API)', 'api.deezer.com', '/search?q=test&limit=1'],
  ['Deezer (pochettes)', 'e-cdns-images.dzcdn.net', '/'],
  ['MusicBrainz', 'musicbrainz.org', '/ws/2/artist/?query=test&limit=1&fmt=json'],
  ['Cover Art Archive', 'coverartarchive.org', '/'],
  ['archive.org (pochettes)', 'ia800000.us.archive.org', '/'],
  ['SoundCloud (API)', 'api-v2.soundcloud.com', '/'],
  ['SoundCloud (pochettes)', 'i1.sndcdn.com', '/'],
  ['YouTube Music', 'music.youtube.com', '/'],
  ['Bandcamp', 'bandcamp.com', '/'],
  ['Beatport', 'www.beatport.com', '/']
];

const ms = (v) => (v == null ? '—' : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(1).replace('.', ',')} s`);
const pad = (s, n) => String(s).padEnd(n);

function lookupLocal(host) {
  const t = process.hrtime.bigint();
  return new Promise((resolve) => dns.lookup(host, (err, address) => resolve({ ms: Number(process.hrtime.bigint() - t) / 1e6, err: err && err.code, address })));
}

function lookupPublic(host) {
  const r = new dns.Resolver({ timeout: 3000, tries: 1 });
  r.setServers(['1.1.1.1']);
  const t = process.hrtime.bigint();
  return new Promise((resolve) => r.resolve4(host, (err) => resolve({ ms: Number(process.hrtime.bigint() - t) / 1e6, err: err && err.code })));
}

/** Une requête HTTPS (nouvelle connexion) : durée de chaque étape. */
function timedGet(host, path) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const at = () => Number(process.hrtime.bigint() - t0) / 1e6;
    const out = { dns: null, connect: null, tls: null, firstByte: null, total: null, status: null, err: null };
    const req = https.get({ host, path, agent: false, timeout: 15000, headers: { 'User-Agent': 'MusicApp-diagnostic' } }, (res) => {
      out.firstByte = at(); out.status = res.statusCode;
      res.resume();
      res.on('end', () => { out.total = at(); resolve(out); });
    });
    req.on('socket', (s) => {
      s.on('lookup', () => { out.dns = at(); });
      s.on('connect', () => { out.connect = at(); });
      s.on('secureConnect', () => { out.tls = at(); });
    });
    req.on('timeout', () => { req.destroy(new Error('délai dépassé (15 s)')); });
    req.on('error', (e) => { out.err = e.code || e.message; out.total = at(); resolve(out); });
  });
}

(async () => {
  let resolvConf = '';
  try { resolvConf = fs.readFileSync('/etc/resolv.conf', 'utf8').split('\n').filter((l) => /^nameserver/.test(l)).join(', '); } catch (e) { /* illisible */ }
  console.log(`Résolveur DNS du conteneur : ${resolvConf || 'inconnu'}`);
  console.log('Colonnes : DNS local (3 essais) | DNS public 1.1.1.1 | requête HTTPS : DNS, connexion, TLS, 1re réponse, total\n');
  for (const [label, host, path] of HOSTS) {
    const local = [];
    for (let i = 0; i < 3; i++) local.push(await lookupLocal(host));
    const pub = await lookupPublic(host);
    const req = await timedGet(host, path);
    const localTxt = local.map((l) => (l.err ? l.err : ms(l.ms))).join(' / ');
    const reqTxt = req.err && req.firstByte == null
      ? `ERREUR ${req.err} après ${ms(req.total)}`
      : `DNS ${ms(req.dns)}, connexion ${ms(req.connect)}, TLS ${ms(req.tls)}, réponse ${ms(req.firstByte)} (HTTP ${req.status}), total ${ms(req.total)}`;
    console.log(`${pad(label, 24)} ${pad(localTxt, 26)} | public ${pad(pub.err ? pub.err : ms(pub.ms), 9)} | ${reqTxt}`);
  }
  // Rafale : 60 résolutions en même temps (comme une recherche et ses pochettes), sans le cache DNS de l'application
  const names = HOSTS.map((h) => h[1]);
  let slow = 0; const t0 = Date.now();
  const times = await Promise.all(Array.from({ length: 60 }, (_, i) => new Promise((r) => {
    const t = Date.now(); dns.lookup(names[i % names.length], () => { const d = Date.now() - t; if (d > 1000) slow++; r(d); });
  })));
  console.log(`\nRafale de 60 résolutions simultanées : ${ms(Date.now() - t0)} au total, ${slow} de plus d'1 s, la plus lente ${ms(Math.max(...times))}.`);
  console.log('(Avec un DNS sain : moins d\'1 s au total et 0 lente. Des pertes donnent des paliers de 4 s.)');
  console.log('\nÀ lire : un DNS local nettement plus lent que le DNS public (surtout au 1er essai), ou des erreurs, montrent un souci de DNS.');
  console.log('Une « réponse » longue avec un DNS rapide montre un site lent, pas un souci de réseau local.');
})();
