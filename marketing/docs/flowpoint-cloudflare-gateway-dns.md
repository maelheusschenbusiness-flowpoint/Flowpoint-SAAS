# Passerelle d’audit Cloudflare et migration DNS

Préparé le 30 novembre 2026 pour la PR #556. Ce document ne crée aucun service,
ne change aucun DNS, ne déploie aucun code et ne modifie pas Render.

## Architecture préparée

- Un Cloudflare Worker sur le forfait gratuit ne traite que
  `GET /api/public-audit/quota` et `POST /api/public-audit`. Il n’est ni un proxy
  générique ni une route vers les autres API du site.
- Le Worker accepte uniquement l’origine exacte configurée par environnement :
  `https://marketing-staging.flowpoint.pro` en staging et
  `https://flowpoint.pro` en production. Il transmet les cookies vers le backend
  et retransmet `Set-Cookie`; CORS n’autorise que cette origine et les credentials.
- `audit-staging.flowpoint.pro` et `audit.flowpoint.pro` sont des sous-domaines
  du même site que leurs pages correspondantes. Le cookie
  `HttpOnly; SameSite=Lax` reste limité au sous-domaine du Worker; la page utilise
  `credentials: "include"`. HTTPS et le domaine enregistrable commun
  `flowpoint.pro` rendent la requête same-site, sans partage du cookie de session
  principal de l’application.
- Le Worker signe avec HMAC-SHA-256 la version, la méthode, le chemin, l’heure,
  un nonce aléatoire, l’IP donnée par l’entrée Cloudflare, l’origine et le hash
  du corps. Il supprime les en-têtes d’IP fournis par le client et les
  en-têtes d’authentification préexistants, puis fixe lui-même les en-têtes
  signés.
- Le backend Render vérifie l’origine, le timestamp (60 secondes maximum, 5
  secondes de dérive future), le chemin, le corps et la signature avant les
  quotas. Il consomme ensuite le nonce par une insertion atomique avec la clé
  unique déjà validée dans `public_audit_quota_counters`. Le nonce est stocké
  sous un HMAC préfixé dans l’espace des compteurs visiteurs; il ne correspond
  jamais à une clé visiteur normale et ne change aucun plafond. La purge
  existante enlève les marqueurs expirés. Aucun DDL ni contrôle structurel
  PostgreSQL supplémentaire n’est requis.
- Les deux routes ignorent désormais `req.ip`, `CF-Connecting-IP` et
  `X-Forwarded-For` côté Render. Un appel direct sans signature valide reçoit
  401; une configuration de passerelle manquante ou une panne du stockage du
  nonce échoue en 503, sans repli non sécurisé.
- Les valeurs configurées restent 10 audits globaux par jour, 5 par IP réseau,
  2 audits simultanés et 3 par cookie visiteur.

Une signature copiée et rejouée est refusée grâce à la contrainte de clé
primaire déjà présente : seule la première insertion du nonce réussit, y compris
si plusieurs processus Render reçoivent le même appel. La date courte rejette
également les signatures expirées. Le Worker ne révèle jamais l’enveloppe
signée au navigateur.

## Coût et limites du forfait gratuit

Les limites Cloudflare documentées sont 100 000 invocations Worker par jour et
10 ms de CPU par invocation. La passerelle effectue un hash, une signature et un
appel réseau; le temps d’attente réseau ne compte pas dans le CPU Worker. Le
plafond FlowPoint de 10 audits/jour est très inférieur à la limite gratuite.
Le plan Workers payant (à partir de 5 USD/mois) n’est ni nécessaire ni demandé.
Une zone DNS Cloudflare gratuite suffit pour le domaine personnalisé; aucun
Durable Object, stockage externe ou service Render supplémentaire n’est prévu.

Cloudflare exige une zone active pour lier un domaine personnalisé au Worker.
Le domaine utilise actuellement les serveurs DNS Namecheap; il faudra donc
transférer l’autorité DNS vers Cloudflare et recopier toute la zone. Ce n’est pas
une modification isolée d’un seul CNAME. L’ajout du domaine Worker crée ensuite
automatiquement son entrée DNS et son certificat.

Références officielles :

- [Workers — limites et forfaits](https://developers.cloudflare.com/workers/platform/limits/)
- [Durable Objects — tarifs](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Workers — domaines personnalisés](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
- [En-têtes HTTP Cloudflare et CF-Connecting-IP](https://developers.cloudflare.com/fundamentals/reference/http-headers/)

## Inventaire DNS initial relevé en lecture seule

Relevé DNS public du 30 novembre 2026 via le résolveur Google Public DNS,
complété par les captures Namecheap du 1er décembre 2026 et la confirmation
ultérieure des champs coupés à l’écran. Les TTL publics continueront à
diminuer; l’interface affiche les TTL des Host Records comme « Automatic ».
Cet inventaire est le point de comparaison initial, avant l’activation de
Cloudflare. Une interrogation DNS publique ne peut pas énumérer tous les noms
d’une zone.

| Nom / type | Valeur observée | TTL | Rôle / action lors d’un transfert |
| --- | --- | ---: | --- |
| Zone / NS | `dns1.registrar-servers.com`, `dns2.registrar-servers.com` | — | Namecheap est actuellement autoritaire. Ne changer les serveurs qu’après copie et comparaison complète de la zone Cloudflare. |
| `@` / A | `34.111.179.208` | Automatic (Namecheap) | Origine Replit actuelle. Garder cette valeur jusqu’à une bascule Render autorisée distinctement. |
| `@` / AAAA | Aucun observé | — | Ne pas en créer pendant cette migration. |
| `api` / CNAME | `flowpoint-saas-1.onrender.com.` | Automatic (Namecheap) | Confirmé par la capture et la résolution publique. Conserver exactement et laisser DNS-only sur Cloudflare. |
| `app` / CNAME | `flowpoint-saas-1.onrender.com.` | Automatic (Namecheap) | Conserver exactement; `app.flowpoint.pro` reste hors de cette migration. |
| `www` / CNAME | `flowpoint.pro.` | Automatic (Namecheap) | Conserver; suit l’origine de l’apex. |
| `@` / MX | `1 aspmx.l.google.com.` | ~1 780 s | Google Workspace; conserver la priorité et la cible. |
| `@` / MX | `5 alt1.aspmx.l.google.com.` | ~1 780 s | Google Workspace; conserver la priorité et la cible. |
| `@` / MX | `5 alt2.aspmx.l.google.com.` | ~1 780 s | Google Workspace; conserver la priorité et la cible. |
| `@` / MX | `10 alt3.aspmx.l.google.com.` | ~1 780 s | Google Workspace; conserver la priorité et la cible. |
| `@` / MX | `10 alt4.aspmx.l.google.com.` | ~1 780 s | Google Workspace; conserver la priorité et la cible. |
| `@` / TXT | `v=spf1 include:_spf.google.com include:spf.resend.com ~all` | ~1 780 s | SPF combiné Google Workspace + Resend. Conserver ce seul SPF; ne pas en ajouter un deuxième. |
| `@` / TXT | `google-site-verification=6ZBgFcguYhYc7khNRhz9HH4aqoL0MJC22hVsv0liSPo` | ~1 780 s | Vérification Search Console observée; recopier sans modification. |
| `@` / TXT | `replit-verify=f84710ef-853d-4e10-ae71-9633c111c9e9` | ~1 780 s | Vérification Replit; la conserver pendant la période de retour arrière. |
| `_flowpoint-verify.custom-test` / TXT | `fpv_465af05581f1893c2d998727f97bbfad77ebef441b0b85d316044b0f83e2f90d` | Automatic (Namecheap) | Enregistrement de vérification Flowpoint confirmé depuis Namecheap; conserver exactement. |
| `google._domainkey` / TXT | `v=DKIM1;k=rsa;p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqdNVKg15tBK4/VubfMWwXZT7uNRuYx5s7NZNhJDDI2qmlZmSI1tonrYcaCg/4dkwMmQ7EZQ4SbaVyPI7zEEJXnmMNKFTME6uv9zeuaocSlCRxyxljHU4BqRy241pmyulUy5s5jn7PqOhPHhPA/suOARTGMTfBAQdG8llKMBlbkEFsLgDlH8pxp29NafJ7BJDk6nEJJ9WIIp8A89nLu1yc/e7opp1JNUT4fc1fzCsK+BKMIIG+vZd9iERt/ab2rqQSDeP7xB8oP1s9WNGDP8uJaTaYi0OUVzbi+8HMKhWC7y8nXOFlUv8V6FiPeRuBtvcbNOkOZaEMH4IXPI0nUXeswIDAQAB` | ~1 780 s | Google Workspace, sélecteur `google`; copier sans altérer. |
| `resend._domainkey` / TXT | `p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDTqxp6j1G3Jz6+A5Yzf5tcu+y9YYMwX9+ziG5OGG0qudagCGQKkbCej8kaJv5/zqTZ0JWk983qkNP0D5i0QRXt9m93HsuR59ixhb8It5bI/lnGxGMt5/8zwzCs3SAFp9njcAgPRRK4udKbDDhB7mO75S6ar8aBkFVoxCLuyqiCYwIDAQAB` | ~1 800 s | Resend; copier sans altérer. |
| `_dmarc` / TXT | `v=DMARC1; p=quarantine; rua=mailto:support@flowpoint.pro` | ~1 800 s | Conserver la politique et le rapport DMARC. |
| `@` / CAA | Aucun observé | — | Ne pas créer de CAA pendant la migration. |
| Zone / DS et DNSKEY | Aucun observé publiquement | — | Vérifier aussi le réglage DNSSEC dans Namecheap avant le changement d’autorité. |
| `audit` / A, AAAA, CNAME, TXT | Aucun observé | — | Le nom Worker de production n’existe pas encore; Cloudflare le créera après liaison du domaine personnalisé. |
| `audit-staging` / A, AAAA, CNAME, TXT | Aucun observé | — | Le nom Worker de staging n’existe pas encore; Cloudflare le créera après liaison du domaine personnalisé. |

## État DNS public après activation de Cloudflare — lecture seule

Vérification du 2 décembre 2026 : les serveurs autoritaires publics sont
`augustus.ns.cloudflare.com` et `rosalie.ns.cloudflare.com`. Les 16
enregistrements de l’inventaire initial sont toujours résolus avec les mêmes
cibles/valeurs; le seul ajout observé est
`marketing-staging CNAME flowpoint-marketing-staging.onrender.com`, qui répond
en HTTPS. Les CNAME publics `api`, `app`, `www` et `marketing-staging` résolvent
encore vers leurs cibles déclarées, ce qui confirme qu’ils ne sont pas proxifiés
dans les réponses DNS observées. L’apex A reste `34.111.179.208`.

Les cinq MX Google, le SPF unique Google/Resend, les TXT Google Search Console
et Replit, le DMARC, les deux sélecteurs DKIM et le TXT
`_flowpoint-verify.custom-test` ont été lus publiquement et concordent avec le
tableau initial. Les valeurs publiques complètes restent dans le tableau
ci-dessus. L’absence d’un nom ne peut pas être prouvée par énumération DNS :
`audit-staging.flowpoint.pro` ne résout toujours pas et n’a pas été créé par
cette mise à jour. Le déploiement du Worker avec son domaine personnalisé
créera cette nouvelle entrée, séparément des 16 enregistrements existants.

Contrôles HTTPS en lecture seule : `marketing-staging.flowpoint.pro/` répond
200 avec du HTML SSR, `X-Robots-Tag: noindex, nofollow`, un canonical et des
hreflang vers `https://flowpoint.pro/`; son `robots.txt` répond 200. `app.flowpoint.pro`
redirige vers `/signin.html`. Le domaine public `api.flowpoint.pro` répond 403
depuis le point de contrôle utilisé, avec une page de défi Cloudflare; le même
endpoint de santé est joignable sur la cible Render directe. Cela ne prouve pas
une panne de l’API, mais n’atteste pas son accès public à travers ce défi.

Les captures Namecheap initiales montrent **DNSSEC désactivé**, **Dynamic DNS
désactivé**, **Mail Settings : Custom MX** et **Standard Nameservers** avant le
changement d’autorité. Le mode Custom MX est cohérent avec les cinq MX Google
ci-dessus. Le CNAME `api` n’était pas visible dans le relevé public précédent;
il a été inclus dans l’inventaire et reste résolu vers la même cible.

Les clés DKIM sont des valeurs publiques dans le DNS; la procédure demande de les
copier depuis la zone source plutôt que de recopier une transcription susceptible
d’être tronquée. Il faut aussi relever dans Namecheap toute entrée non visible
dans cette photographie : CNAME de vérification, domaines d’envoi, sous-domaines,
CAA, MX/TXT additionnels et éventuels enregistrements de service.

## Préservation DNS et prochaines étapes — aucun changement fait par cette PR

1. Garder une copie de la zone Namecheap et comparer les valeurs à Cloudflare
   avant toute modification DNS. Cloudflare est maintenant l’autorité publique;
   ne pas remplacer ses serveurs DNS ni changer les enregistrements existants.
2. Conserver `@ A → 34.111.179.208`, `www CNAME → flowpoint.pro`, `api CNAME
   → flowpoint-saas-1.onrender.com` et `app CNAME → flowpoint-saas-1.onrender.com`
   à l’identique. Garder ces enregistrements DNS-only; ne pas modifier le
   routage de `api.flowpoint.pro` ou `app.flowpoint.pro`. Recopier tous les MX,
   SPF, DKIM, DMARC, Search Console, les vérifications et les enregistrements
   non listés dans la photographie publique.
3. La zone Cloudflare est active et les serveurs NS publics ont été vérifiés.
   Ne pas répéter l’import ni toucher à l’autorité DNS dans le cadre du
   déploiement Worker.
4. Après déploiement Worker staging autorisé, revérifier l’accueil `flowpoint.pro`,
   `www.flowpoint.pro`, `api.flowpoint.pro`, `app.flowpoint.pro`, les cinq MX
   Google, le SPF, les deux sélecteurs DKIM, le DMARC, Search Console et le TXT
   de vérification Flowpoint.
5. Déployer le Worker **staging** uniquement après l’autorisation de déploiement
   correspondante sur `audit-staging.flowpoint.pro`. Le domaine personnalisé
   crée une nouvelle entrée DNS automatiquement. Garder l’apex,
   `api.flowpoint.pro` et `app.flowpoint.pro` inchangés.
6. Après revue et autorisations distinctes de production, lier le Worker
   **production** à `audit.flowpoint.pro`; ne pas réutiliser le secret staging.

Le transfert d’autorité vers Cloudflare est déjà effectué. Cette PR n’apporte
aucune modification de zone; le déploiement du Worker ajoutera uniquement le
nom `audit-staging.flowpoint.pro` après approbation de cette opération.

## Préparation et contrôles de la passerelle — déploiement non autorisé

1. Générer une valeur aléatoire d’au moins 32 octets avec un gestionnaire de
   mots de passe. Ne pas la placer dans Git, une commande, des journaux ou le
   chat; les secrets production et staging doivent rester distincts.
2. Dans le service Render staging, préparer ensemble
   `PUBLIC_AUDIT_GATEWAY_SECRET`,
   `PUBLIC_AUDIT_GATEWAY_SITE_ORIGIN=https://marketing-staging.flowpoint.pro`
   et `VITE_PUBLIC_AUDIT_GATEWAY_URL=https://audit-staging.flowpoint.pro`.
   Choisir **Save only** : Render conserve ces variables sans redéployer et
   continue d’utiliser les valeurs actives jusqu’au prochain déploiement
   ([documentation Render](https://render.com/docs/configure-environment-variables)).
   Garder les quotas confirmés :
   `PUBLIC_AUDIT_TEST_MODE=false`, `PUBLIC_AUDIT_DAILY_LIMIT=10`,
   `PUBLIC_AUDIT_NETWORK_DAILY_LIMIT=5`,
   `PUBLIC_AUDIT_MAX_CONCURRENT=2`.
3. Après approbation, fusionner la PR #556 vers `marketing-render-staging`.
   Laisser l’auto-déploiement Render effectuer son unique build, ou, si
   l’auto-déploiement est désactivé, déployer manuellement le SHA fusionné une
   seule fois. Ne pas faire les deux. Jusqu’à la création et l’activation du
   Worker, l’audit staging reste temporairement indisponible; l’endpoint direct
   non signé du nouveau backend répond 401.
4. Après que ce déploiement Render est sain, se placer dans `marketing` et
   lancer le Worker :

   ```sh
   pnpm dlx wrangler@4 deploy --env staging
   ```

   Ce premier déploiement crée seulement le nouveau domaine personnalisé
   `audit-staging.flowpoint.pro` et son entrée DNS; les enregistrements existants
   ne doivent pas changer. Tant que le secret Worker n’est pas ajouté, la
   passerelle échoue volontairement en 503.
5. Dans Cloudflare, ouvrir **Workers & Pages → Overview →**
   `flowpoint-public-audit-gateway-staging` **→ Settings → Variables and
   Secrets → Add → Secret**. Nommer le secret
   `PUBLIC_AUDIT_GATEWAY_SECRET`, saisir la même valeur que dans Render puis
   enregistrer/déployer. Cloudflare masque ensuite sa valeur. Ne jamais passer
   le secret comme argument Wrangler ni le mettre dans un fichier versionné.
6. Quand le secret Worker est enregistré, Cloudflare déploie sa version
   configurée. Le frontend utilise déjà l’URL compilée à l’étape 3, donc aucun
   second build Render n’est nécessaire. La configuration Wrangler garde
   `BACKEND_ORIGIN=https://flowpoint-marketing-staging.onrender.com`. Pour la
   production, utiliser `https://audit.flowpoint.pro` uniquement après
   autorisation distincte.
7. Sur staging seulement, vérifier le GET de quota, le prévol CORS, l’absence
   d’erreur CORS et la conservation du cookie visiteur `HttpOnly; Secure;
   SameSite=Lax`. Les appels directs non signés aux deux endpoints backend
   `.onrender.com` avec des faux `CF-Connecting-IP`/`X-Forwarded-For` doivent
   retourner 401 sans consommer de quota. Un POST d’audit réel va chercher le
   site saisi et consomme le quota; ne le faire qu’après autorisation explicite.
   Les tests locaux vérifient déjà signature, corps, IP, timestamp, rejeu et
   routes; les tests Cloudflare réels restent à effectuer après déploiement.
8. Pour une future production approuvée seulement : remplacer `BACKEND_ORIGIN`
   de l’environnement `production` par l’hôte `.onrender.com` exact affiché dans
   Render, saisir un nouveau secret propre à la production avec
   `pnpm dlx wrangler@4 secret put PUBLIC_AUDIT_GATEWAY_SECRET --env production`,
   puis déployer avec `pnpm dlx wrangler@4 deploy --env production`. Configurer
   le même secret dans Render et `VITE_PUBLIC_AUDIT_GATEWAY_URL` dans son build.
 9. Ne basculer aucun nom de site vers Render, ne fusionner aucune branche et ne
   supprimer aucune infrastructure avant validation et autorisation dédiées.

## Retour arrière

- **Avant la bascule du site** : restaurer les serveurs NS Namecheap d’origine
  dans le compte registrar si le changement d’autorité DNS doit être annulé.
  Garder la zone Cloudflare et l’export Namecheap intacts jusqu’à confirmation
  complète des services. Vérifier les mêmes enregistrements web et e-mail après
  propagation.
- **Incident de passerelle** : ne jamais réactiver la confiance envers
  `CF-Connecting-IP`, `X-Forwarded-For` ou `req.ip` directement dans le backend.
  Le site public peut rester servi par son origine précédente; si l’audit est
  affecté, le désactiver sur le service concerné jusqu’au rétablissement du
  Worker signé.
- **Après une éventuelle bascule d’origine** : le retour de `flowpoint.pro` à
  l’A record Replit `34.111.179.208` est une opération DNS séparée et nécessite
  son autorisation. Garder Replit actif et ne pas toucher aux enregistrements
  `app.flowpoint.pro`, MX, SPF, DKIM, DMARC ou Search Console.
