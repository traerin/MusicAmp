# Sécurité : mise en route

Ce que fait l'application (module `src/security.js`) :

| Protection | Détail |
|---|---|
| Connexion | page `/login` aux couleurs de Musicamp pour **tout** : pages, API, logs, Socket.IO. Plus de fenêtre grise du navigateur, et plus d'accès « Basic » (identifiant dans l'en-tête) : les autres applications passent par les clés d'API (§8). |
| Sessions | enregistrées sur le serveur (`data/sessions.json`, seule l'empreinte du jeton est gardée), cookie `HttpOnly`, `SameSite=Lax`, `Secure` en HTTPS. « Se souvenir de moi » : 90 jours ; sinon session du navigateur (fermée aussi après 12 h sans activité). Liste et fermeture à distance : Réglages › Sécurité › Appareils connectés. Changer le mot de passe ferme toutes les sessions. |
| Essais de connexion | même message que l'identifiant existe ou non ; délai qui s'allonge à chaque échec (0,5 s → 8 s) ; à partir du 3e échec, vérification anti-robot auto-hébergée (preuve de travail, sans service tiers ni traçage) ; blocage de l'adresse après 10 échecs en 15 min. |
| Proxys fermés | `/api/cover`, `/api/proxy/*`, `/api/soundcloud/preview`, `/api/metadata` et le bot Telegram ne contactent plus que des sites musicaux connus, en HTTPS, jamais le réseau interne (adresse vérifiée aussi au moment de la connexion et à chaque redirection). Les contenus relayés sont servis « en bac à sable » (aucun script). |
| Erreurs | jamais de détail technique (pile d'appels, chemins) dans les réponses ; le détail est dans les logs. |
| Anti-CSRF | un autre site ne peut plus déclencher un téléchargement avec ta session. |
| Limitation de débit | par IP, 240 requêtes/min (API), 600/min (pochettes, extraits), 60/min (Soulseek). L'écoute (déjà connectée) n'a qu'un plafond de sécurité de 3 000 requêtes/min, pour ne jamais couper la musique. Chaque groupe est compté à part : une longue liste de pochettes ne bloque jamais le reste. |
| En-têtes | nosniff, anti-iframe, no-referrer, HSTS (en HTTPS), politique CSP. |
| Telegram | liste blanche d'identifiants de discussion. |

## 1. Variables à ajouter (docker-compose, section `environment` du service music-automation)

```yaml
      - AUTH_USER=ton_identifiant
      - AUTH_PASSWORD=un_mot_de_passe_long_et_unique   # 16+ caractères
      - AUTH_SECRET=une_longue_chaine_aleatoire        # openssl rand -hex 32 (optionnel : signe les vérifications anti-robot)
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

Le HTTPS sert aussi chez soi : le navigateur n'autorise l'installation du lecteur (`/player`) en application, ses pochettes gardées sur l'appareil et la **musique hors ligne** qu'avec une adresse en `https://` (ou sur la machine elle-même, `localhost`). Avec `http://192.168.x.x:3000`, ces fonctions restent indisponibles : la page « Sur l'appareil » du lecteur l'explique.

## 4. Politique CSP
Elle est **bloquante** par défaut : le navigateur refuse tout script, style, image ou connexion qui ne vient pas de l'application.
Si une page ne s'affiche plus correctement (plugin, thème installé qui charge une ressource extérieure…), repasse-la en mode
« signalement » dans Réglages › Sécurité (ou `CSP_ENFORCE=false`) : les violations s'affichent alors dans la console du
navigateur sans rien bloquer. Un choix enregistré dans Réglages l'emporte sur la variable.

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
- Mot de passe oublié : voir « Récupérer l'accès » ci-dessous. Ne supprime pas `data/settings.json` : il contient aussi tous tes autres réglages.

### Récupérer l'accès (mot de passe oublié)
Tout se fait sur le serveur, rien n'est effacé :

1. Dans le docker-compose (section `environment` de music-automation), mets un identifiant et un mot de passe provisoires, et active la récupération :
   ```yaml
         - AUTH_USER=ton_identifiant
         - AUTH_PASSWORD=mot_de_passe_provisoire
         - AUTH_RESET=true
   ```
2. `docker compose up -d music-automation`. Les logs indiquent « AUTH_RESET actif ». Les identifiants de la page Réglages sont alors **ignorés** (pas effacés), et toutes les sessions ouvertes sont fermées.
3. Connecte-toi avec les identifiants provisoires, puis choisis ton nouveau mot de passe dans Réglages › Sécurité.
4. Retire la ligne `AUTH_RESET=true` (et le mot de passe provisoire si tu ne veux plus l'utiliser), puis relance le conteneur. Le nouveau mot de passe s'applique.
- Restent dans le docker-compose (non modifiables depuis la page) : `TRUST_PROXY`, `AUTH_SECRET`, `TELEGRAM_TOKEN`.
- Sans connexion activée, **n'importe qui pouvant joindre le site peut modifier ces réglages** : active-la avant d'exposer le site.


## 8. Clés d'API (accès d'autres applications)

Réglages › Sécurité › « Accès pour d'autres applications » crée des clés pour l'API `/api/ext/v1` (ex. fadarr, ou l'extension de navigateur Musicamp, projet séparé) :

- une clé ne permet que de **chercher** et de **demander des téléchargements** (rangés dans le profil choisi) : pas de réglages, pas de suppression, pas d'historique ;
- elle est envoyée dans l'en-tête `Authorization: Bearer …`, jamais dans l'adresse ; le serveur n'en garde que l'empreinte (SHA-256) et ne l'affiche qu'une fois ;
- elle est faite pour une autre application (serveur à serveur, ou l'extension de navigateur, qui la garde dans son stockage local) : ne la mets jamais dans une page web ou un script public ;
- une clé **par application ou par navigateur** : tu peux en révoquer une seule sans toucher aux autres ;
- le lecteur (« Trouver en ligne ») utilise les mêmes routes, mais avec ta session (`/api/player/online`) : il n'a pas besoin de clé ;
- supprimer la clé coupe l'accès immédiatement ; la date de dernière utilisation est affichée.
