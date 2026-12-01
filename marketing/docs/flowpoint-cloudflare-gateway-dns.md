# Passerelle d’audit Cloudflare et migration DNS

Préparé le 30 novembre 2026 pour la PR #556. Ce document ne crée aucun service,
ne change aucun DNS, ne déploie aucun code et ne modifie pas Render.

## Architecture préparée

- Un Cloudflare Worker sur le forfait gratuit ne traite que
  `GET /api/public-audit/quota` et `POST /api/public-audit`. Il n’est ni un proxy
  générique ni une route vers les autres API du site.
- Le Worker accepte uniquement l’origine `https://flowpoint.pro`, transmet les
  cookies vers le backend et retransmet `Set-Cookie`. Les réponses CORS
  n’autorisent que cette origine et les credentials.
- `audit.flowpoint.pro` est un sous-domaine du même site. Le cookie
  `HttpOnly; SameSite=Lax` reste limité à ce sous-domaine lorsqu’il est émis par
  le Worker; la page utilise `credentials: "include"`.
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

## Inventaire DNS public relevé en lecture seule

Relevé DNS public du 30 novembre 2026 via le résolveur Google Public DNS,
complété par les captures Namecheap du 1er décembre 2026. Les TTL publics
continueront à diminuer; l’interface affiche les TTL des Host Records comme
« Automatic ». Les captures confirment aussi un CNAME `api` et un TXT de
vérification dont le nom et la valeur sont tronqués à l’écran. Avant tout
transfert, recopier ces deux entrées directement depuis Namecheap et comparer
chaque enregistrement avec la zone faisant autorité. Une interrogation DNS
publique ne peut pas énumérer tous les noms d’une zone.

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
| `_flowpoint-verif…` / TXT | Capture tronquée (`fpv_…`); nom et valeur complets à relever dans Namecheap | Automatic (Namecheap) | Enregistrement de vérification visible dans Advanced DNS. Ne pas l’omettre ni recréer sa valeur à partir de la capture. |
| `google._domainkey` / TXT | `v=DKIM1;k=rsa;p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqdNVKg15tBK4/VubfMWwXZT7uNRuYx5s7NZNhJDDI2qmlZmSI1tonrYcaCg/4dkwMmQ7EZQ4SbaVyPI7zEEJXnmMNKFTME6uv9zeuaocSlCRxyxljHU4BqRy241pmyulUy5s5jn7PqOhPHhPA/suOARTGMTfBAQdG8llKMBlbkEFsLgDlH8pxp29NafJ7BJDk6nEJJ9WIIp8A89nLu1yc/e7opp1JNUT4fc1fzCsK+BKMIIG+vZd9iERt/ab2rqQSDeP7xB8oP1s9WNGDP8uJaTaYi0OUVzbi+8HMKhWC7y8nXOFlUv8V6FiPeRuBtvcbNOkOZaEMH4IXPI0nUXeswIDAQAB` | ~1 780 s | Google Workspace, sélecteur `google`; copier sans altérer. |
| `resend._domainkey` / TXT | `p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDTqxp6j1G3Jz6+A5Yzf5tcu+y9YYMwX9+ziG5OGG0qudagCGQKkbCej8kaJv5/zqTZ0JWk983qkNP0D5i0QRXt9m93HsuR59ixhb8It5bI/lnGxGMt5/8zwzCs3SAFp9njcAgPRRK4udKbDDhB7mO75S6ar8aBkFVoxCLuyqiCYwIDAQAB` | ~1 800 s | Resend; copier sans altérer. |
| `_dmarc` / TXT | `v=DMARC1; p=quarantine; rua=mailto:support@flowpoint.pro` | ~1 800 s | Conserver la politique et le rapport DMARC. |
| `@` / CAA | Aucun observé | — | Ne pas créer de CAA pendant la migration. |
| Zone / DS et DNSKEY | Aucun observé publiquement | — | Vérifier aussi le réglage DNSSEC dans Namecheap avant le changement d’autorité. |
| `audit` / A, AAAA, CNAME, TXT | Aucun observé | — | Le nom Worker de production n’existe pas encore; Cloudflare le créera après liaison du domaine personnalisé. |
| `audit-staging` / A, AAAA, CNAME, TXT | Aucun observé | — | Le nom Worker de staging n’existe pas encore; Cloudflare le créera après liaison du domaine personnalisé. |

Les captures Namecheap montrent aussi **DNSSEC désactivé**, **Dynamic DNS
désactivé**, **Mail Settings : Custom MX** et **Standard Nameservers**. Le mode
Custom MX est cohérent avec les cinq MX Google ci-dessus. Le CNAME `api` n’était
pas visible dans le relevé public précédent; la copie Cloudflare doit donc
explicitement le conserver.

Les clés DKIM sont des valeurs publiques dans le DNS; la procédure demande de les
copier depuis la zone source plutôt que de recopier une transcription susceptible
d’être tronquée. Il faut aussi relever dans Namecheap toute entrée non visible
dans cette photographie : CNAME de vérification, domaines d’envoi, sous-domaines,
CAA, MX/TXT additionnels et éventuels enregistrements de service.

## Procédure DNS — uniquement après autorisation distincte

1. Dans Namecheap, ouvrir **Advanced DNS** et enregistrer une copie lisible de
   tous les Host Records, y compris les types, noms, valeurs, priorités, TTL et
   états éventuels. Confirmer que Namecheap est toujours l’autorité.
2. Ajouter `flowpoint.pro` à Cloudflare sur le forfait gratuit. Importer les
   enregistrements, puis comparer chaque ligne avec l’export Namecheap. Ne pas
   se fier uniquement à l’import automatique.
3. Conserver `@ A → 34.111.179.208`, `www CNAME → flowpoint.pro`, `api CNAME
   → flowpoint-saas-1.onrender.com` et `app CNAME → flowpoint-saas-1.onrender.com`
   à l’identique. Garder ces enregistrements DNS-only; ne pas modifier le
   routage de `api.flowpoint.pro` ou `app.flowpoint.pro`. Recopier tous les MX,
   SPF, DKIM, DMARC, Search Console, les vérifications et les enregistrements
   non listés dans la photographie publique.
4. Vérifier que la zone Cloudflare est activée et que les valeurs MX/TXT et les
   domaines du site sont identiques. Si un enregistrement source manque ou
   diffère, arrêter avant le changement de serveurs DNS.
5. Après autorisation DNS explicite, remplacer dans Namecheap les deux
   serveurs autoritaires par les valeurs exactes fournies par Cloudflare.
   Ne pas inventer ces valeurs. Garder la zone Namecheap intacte pour le retour
   arrière.
6. Après propagation, vérifier les serveurs NS, l’accueil `flowpoint.pro`,
   `www.flowpoint.pro`, `api.flowpoint.pro`, `app.flowpoint.pro`, les cinq MX
   Google, le SPF, les deux sélecteurs DKIM, le DMARC, Search Console et le TXT
   de vérification Flowpoint.
7. Seulement lorsque la zone Cloudflare est active et les opérations autorisées,
   déployer d’abord le Worker **staging** sur `audit-staging.flowpoint.pro`. Le
   domaine personnalisé crée son entrée DNS automatiquement. Garder l’apex,
   `api.flowpoint.pro` et `app.flowpoint.pro` inchangés.
8. Après revue et autorisations distinctes de production, lier le Worker
   **production** à `audit.flowpoint.pro`; ne pas réutiliser le secret staging.

Le transfert de serveurs DNS n’est **pas autorisé** par la présente préparation.
Il doit rester une décision distincte, car il déplace l’autorité de tous les
enregistrements du domaine.

## Préparation et contrôles de la passerelle — déploiement non autorisé

1. Pour le staging seulement, créer le Worker à partir de `wrangler.jsonc`,
   environnement `staging`, sur Cloudflare Workers Free. Sa cible est
   `flowpoint-marketing-staging.onrender.com`, son origine autorisée est ce
   même hôte Render et son URL frontend est
   `https://audit-staging.flowpoint.pro`.
2. Générer une valeur aléatoire de 32 octets par environnement dans un terminal
   de confiance, par exemple `openssl rand -hex 32`. Saisir directement chaque
   valeur dans le secret Worker et dans le secret Render correspondant. Ne
   jamais l’écrire dans Git, une commande visible, les journaux ou le chat.
   Les secrets staging et production doivent être distincts.
3. Dans Render, définir `PUBLIC_AUDIT_GATEWAY_SITE_ORIGIN` sur
   `https://flowpoint-marketing-staging.onrender.com` pour le service de staging
   et sur `https://flowpoint.pro` pour la production. La valeur doit correspondre
   exactement à `PUBLIC_SITE_ORIGIN` du Worker.
4. Définir `VITE_PUBLIC_AUDIT_GATEWAY_URL=https://audit-staging.flowpoint.pro`
   pour le build staging; pour la production, utiliser
   `https://audit.flowpoint.pro` uniquement après autorisation de production.
   Conserver les variables de quotas existantes :
   `PUBLIC_AUDIT_TEST_MODE=false`, `PUBLIC_AUDIT_DAILY_LIMIT=10`,
   `PUBLIC_AUDIT_NETWORK_DAILY_LIMIT=5`,
   `PUBLIC_AUDIT_MAX_CONCURRENT=2`.
5. Après autorisation de déployer, se placer dans `marketing` et lancer le
   Worker staging avec Wrangler :

   ```sh
   pnpm dlx wrangler@4 secret put PUBLIC_AUDIT_GATEWAY_SECRET --env staging
   pnpm dlx wrangler@4 deploy --env staging
   ```

   Wrangler demande le secret en saisie masquée. Ne pas le passer comme argument
   de commande. La variable `BACKEND_ORIGIN` est déjà fixée à l’hôte Render
   staging dans la configuration. Déployer le frontend staging avec sa valeur
   `VITE_PUBLIC_AUDIT_GATEWAY_URL`.
6. Tester sur le staging uniquement : GET quota, prévol CORS et conservation du
   cookie; audit POST seulement avec autorisation d’effectuer un audit réel.
   Appeler directement les deux endpoints `.onrender.com` avec de faux
   `CF-Connecting-IP`/`X-Forwarded-For` doit retourner 401 sans consommer de
   quota. Les tests locaux vérifient déjà la signature, le corps, l’IP, le
   timestamp, le rejeu et les routes; les vérifications réellement routées par
   Cloudflare restent à exécuter après autorisation de créer et déployer le Worker.
7. Pour une future production approuvée seulement : remplacer `BACKEND_ORIGIN`
   de l’environnement `production` par l’hôte `.onrender.com` exact affiché dans
   Render, saisir un nouveau secret propre à la production avec
   `pnpm dlx wrangler@4 secret put PUBLIC_AUDIT_GATEWAY_SECRET --env production`,
   puis déployer avec `pnpm dlx wrangler@4 deploy --env production`. Configurer
   le même secret dans Render et `VITE_PUBLIC_AUDIT_GATEWAY_URL` dans son build.
8. Ne basculer aucun nom de site vers Render, ne fusionner aucune branche et ne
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
