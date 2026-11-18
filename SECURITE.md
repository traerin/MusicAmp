# Sécurité : mise en route

Ce que fait l'application (module `src/security.js`) :

| Protection | Détail |
|---|---|
| Connexion | identifiant + mot de passe pour **tout** : pages, API, logs, Socket.IO. Blocage d'une IP après 10 échecs en 15 min (Socket.IO compris). |
| Proxys fermés | `/api/cover`, `/api/proxy/*`, `/api/soundcloud/preview`, `/api/metadata` et le bot Telegram ne contactent plus que des sites musicaux connus, en HTTPS, jamais le réseau interne (adresse vérifiée aussi au moment de la connexion et à chaque redirection). Les contenus relayés sont servis « en bac à sable » (aucun script). |
| Erreurs | jamais de détail technique (pile d'appels, chemins) dans les réponses ; le détail est dans les logs. |
| Anti-CSRF | un autre site ne peut plus déclencher un téléchargement avec ta session. |
| Limitation de débit | par IP, 240 requêtes/min (API), 600/min (pochettes, extraits), 60/min (Soulseek). |
| En-têtes | nosniff, anti-iframe, no-referrer, HSTS (en HTTPS), politique CSP. |
| Telegram | liste blanche d'identifiants de discussion. |

## 1. Variables à ajouter (docker-compose, section `environment` du service music-automation)

```yaml
      - AUTH_USER=ton_identifiant
      - AUTH_PASSWORD=un_mot_de_passe_long_et_unique   # 16+ caractères
      - AUTH_SECRET=une_longue_chaine_aleatoire        # openssl rand -hex 32 (garde les sessions après redémarrage)
      - TRUST_PROXY=1                                  # seulement derrière un reverse proxy (voir §3)
      - TELEGRAM_ALLOWED_CHAT_IDS=123456789            # ton identifiant Telegram (voir §2)
```

Sans `AUTH_USER` / `AUTH_PASSWORD`, l'application démarre **sans connexion** et l'écrit en avertissement dans les logs.

## 2. Telegram : trouver ton identifiant
Le plus simple : écris un message à ton bot, puis ouvre la page Réglages (roue crantée) → Sécurité → Telegram. Ta discussion
s'affiche dans « Discussions récentes » avec un bouton « Ajouter à la liste » (voir §7).

Sans la page Réglages : mets d'abord `TELEGRAM_ALLOWED_CHAT_IDS=0` (valeur bidon), redémarre, écris un message au bot, puis lis les logs :
`⛔ [TELEGRAM] Message ignoré : discussion 123456789 …`. Remplace le `0` par ce nombre et redémarre.

## 3. HTTPS : indispensable si le site est sur Internet
Le mot de passe passe en clair sur du HTTP. Mets un reverse proxy HTTPS devant (Nginx Proxy Manager, Caddy, Traefik) et n'ouvre que
les ports 80/443 vers lui, jamais le 3000. Exemple Caddy :

```
musique.ton-domaine.fr {
    reverse_proxy music-automation:3000
}
```
Les WebSockets passent sans réglage particulier. Pour Nginx Proxy Manager : cocher « Websockets Support » et « Force SSL ».

Mieux encore : ne rien exposer et passer par un VPN (WireGuard, Tailscale).

## 4. Politique CSP
Elle est en mode « signalement » : le navigateur affiche d'éventuelles violations dans la console sans rien bloquer.
Après quelques jours sans message `Content Security Policy`, ajoute `CSP_ENFORCE=true` pour la rendre bloquante.

## 5. Autres sites autorisés pour les pochettes / extraits / liens
`PROXY_ALLOWED_HOSTS=exemple.com,autre.org` (les sous-domaines sont inclus).

## 6. Hors application (à vérifier sur le serveur)
- Ne redirige pas les ports de Proxmox, slskd, qBittorrent, Plex, Jellyfin, Navidrome… : chacun doit être derrière le reverse proxy avec authentification, ou le VPN.
- Docker : pas de montage de `/var/run/docker.sock`, conteneurs mis à jour régulièrement, `npm audit` de temps en temps.
- Garde les clés (`SLSKD_API_KEY`, `PLEX_TOKEN`, `JELLYFIN_API_KEY`, `NAVIDROME_PASSWORD`, token Telegram) dans un fichier `.env` en lecture seule, hors de tout dépôt.

## 7. Page Réglages (roue crantée dans l'en-tête)
Onglet **Sécurité** : identifiant et mot de passe de connexion, identifiants Telegram autorisés, politique CSP bloquante, sites
supplémentaires autorisés. Onglet **Cache** : durée de conservation des pochettes inutilisées, fréquence du nettoyage, bouton « Nettoyer maintenant ».

- Les changements s'appliquent **tout de suite**, sans redémarrage.
- Ils sont enregistrés dans `data/settings.json` (dans le dossier du projet, donc conservé) et **l'emportent sur le docker-compose**.
  « Revenir au docker-compose » (ou « Retirer ce réglage ») efface le réglage de la page et rétablit la variable d'environnement.
- Le mot de passe saisi n'est stocké que sous forme d'empreinte (scrypt), jamais en clair. Changer ou retirer les identifiants demande
  le mot de passe actuel ; changer de mot de passe déconnecte les autres appareils.
- Mot de passe oublié, ou page inutilisable : supprime `data/settings.json` et redémarre le conteneur, les variables du docker-compose reprennent la main.
- Restent dans le docker-compose (non modifiables depuis la page) : `TRUST_PROXY`, `AUTH_SECRET`, `TELEGRAM_TOKEN`.
- Sans connexion activée, **n'importe qui pouvant joindre le site peut modifier ces réglages** : active-la avant d'exposer le site.


## 8. Clés d'API (accès d'autres applications)

Réglages › Sécurité › « Accès pour d'autres applications » crée des clés pour l'API `/api/ext/v1` (ex. fadarr) :

- une clé ne permet que de **chercher** et de **demander des téléchargements** (rangés dans le profil choisi) : pas de réglages, pas de suppression, pas d'historique ;
- elle est envoyée dans l'en-tête `Authorization: Bearer …`, jamais dans l'adresse ; le serveur n'en garde que l'empreinte (SHA-256) et ne l'affiche qu'une fois ;
- elle est faite pour un appel **de serveur à serveur** sur le réseau local : ne la mets jamais dans une page web ou un script public ;
- supprimer la clé coupe l'accès immédiatement ; la date de dernière utilisation est affichée.
