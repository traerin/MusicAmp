'use strict';
/**
 * Site sans mot de passe : est-il ouvert depuis chez soi, ou par une adresse d'Internet ? D'après l'adresse tapée dans le navigateur : IP privée, nom sans
 * point, .local, .lan, Tailscale… Sert seulement à choisir l'avertissement affiché (public/js/open-warning.js), jamais à autoriser quoi que ce soit.
 */
const net = require('net');
const LOCAL_NAME = /(?:^|\.)(?:localhost|local|lan|home|internal|intranet|localdomain|home\.arpa|ts\.net|test)$/i;
function isPrivateHost(host) {
  const h = String(host || '').trim().replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase(); if (!h) return true;
  if (net.isIPv4(h)) { const [a, b] = h.split('.').map(Number); return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127); }
  if (net.isIPv6(h)) return h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  return !h.includes('.') || LOCAL_NAME.test(h);
}
/** '' : une connexion protège le site ; 'private' ou 'public' : sans mot de passe, et d'où il est ouvert. */
function openAccess(req) {
  if (require('./settingsStore').getAuth().enabled) return '';
  return isPrivateHost(String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0]) ? 'private' : 'public';
}
module.exports = { isPrivateHost, openAccess };
