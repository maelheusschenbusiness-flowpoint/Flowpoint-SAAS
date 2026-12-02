# État de préparation — PR #556

État actualisé le 30 novembre 2026. La PR reste ouverte vers
`marketing-render-staging`. Les résultats PostgreSQL portent uniquement sur
`flowpoint_audit_staging`, depuis le Web Shell de
`flowpoint-marketing-staging`; ils ne certifient aucune base de production.

## PostgreSQL staging — vérifications clôturées

Tous les contrôles communiqués sont acquis. Ne pas les relancer :

- 9/9 colonnes conformes au schéma du moteur.
- `quota_delete`, `public_usage`, `quota_resolution_ok`,
  `slots_resolution_ok` et `purge_index_conforme` sont `true`.
- SELECT/INSERT/UPDATE, clés primaires, contraintes et absence de RLS confirmés.
- Limites du rôle et de la base : `-1` (pas de limite spécifique);
  `max_connections=103`, 8 connexions au relevé précédent.
- Deux slots et zéro compteur au relevé précédent; c’est l’état initial attendu.

Aucune commande ni écriture SQL n’a été effectuée sur
`flowpoint_audit_staging` ou une base de production. Un cluster PostgreSQL
jetable local a uniquement servi au nouveau test anti-rejeu et a été supprimé.

## Quotas Render confirmés

Le 30 novembre 2026, l’utilisateur a confirmé que les quatre valeurs du staging
sont conformes : `PUBLIC_AUDIT_TEST_MODE=false`,
`PUBLIC_AUDIT_DAILY_LIMIT=10`, `PUBLIC_AUDIT_NETWORK_DAILY_LIMIT=5` et
`PUBLIC_AUDIT_MAX_CONCURRENT=2`. Les marqueurs Render précédents ne montraient
pas les valeurs brutes; cette confirmation vient de l’utilisateur, et aucune
variable n’a été changée ici.

Ne jamais afficher ni copier `SESSION_SECRET`. L’audit est déjà activé sur le
service Render mesuré. Son démarrage déclenche une purge DELETE et une purge
horaire; aucune variable n’a été changée ici.

## IP réseau et limite de confiance — passerelle préparée, bascule NO-GO

Trois GET de diagnostic effectués sur le staging ont retourné :

| Appel | Empreinte Edge (HMAC) | `requestIpMatchesEdgeClient` | `spoofedForwardedForSelected` | `spoofCanaryPresentInForwardedFor` |
| --- | --- | --- | --- | --- |
| 1 | `bf31e01258eeb50daa769197` | `false` | `false` | `true` |
| 2 | `bf31e01258eeb50daa769197` | `false` | `false` | `true` |
| 3 | `ae804393cb8111ac955a7c70` | `false` | `false` | `true` |

Cela établit que les appels 1 et 2 partagent la même IP Edge, le troisième
utilise une sortie réseau différente, et que le canari `X-Forwarded-For` arrive
jusqu’à l’application sans être sélectionné par `req.ip`. `req.ip` ne correspond
à l’adresse Edge sur aucun des trois appels.

Le résolveur de quota (`resolvePublicAuditNetworkIp`) utilise uniquement
`req.publicAuditClientIp`, posé après validation de la signature HMAC; il ne lit
ni `req.ip`, ni `CF-Connecting-IP`, ni `X-Forwarded-For`. `getNetworkKey` dérive
la clé HMAC réseau à partir de cette valeur validée. Les tests unitaires passent.
La preuve antérieure du plafond de cinq réservations réparties sur six
processus Node reste valide; ce test de quota n’a pas été relancé.

**Cause exacte du blocage :** le serveur Render peut recevoir des appels privés
qui contournent Cloudflare et falsifient `CF-Connecting-IP`. Render Hobby ne
permet pas l’isolation native entre environnements. Aucun de ces en-têtes
(`CF-Connecting-IP`, `CF-Ray`, `Rndr-Id` ou `Host`) ne prouve seul le passage
par l’entrée publique.

La PR prépare une passerelle Cloudflare Worker pour les seuls endpoints
`GET /api/public-audit/quota` et `POST /api/public-audit`. L’IP fournie par
l’entrée Cloudflare est signée avec HMAC-SHA-256 et liée à la méthode, au
chemin, au corps, à l’origine, à un nonce et à un timestamp court. Le backend
vérifie la signature et consomme le nonce par insertion atomique dans la clé
unique existante avant de lire ou réserver un quota. Le même nonce ne peut donc
pas être accepté par deux processus. L’IP est extraite uniquement de la
signature validée; les en-têtes `CF-Connecting-IP`, `X-Forwarded-For` et
`req.ip` reçus par Render sont ignorés.

Les requêtes directes non signées vers le backend reçoivent 401; une clé ou un
stockage de nonce absent fait échouer en 503 plutôt que de revenir à une IP
non fiable. Les marqueurs de rejeu sont des clés HMAC distinctes dans l’espace
des compteurs visiteurs; ils n’augmentent pas les compteurs de quota et ne
nécessitent pas de DDL. Le test d’intégration ciblé a fait consommer
simultanément le même nonce à deux processus Node contre un PostgreSQL jetable
local : un seul a réussi, l’autre a été rejeté. Aucun contrôle structurel déjà
validé ni test de quota antérieur n’a été relancé.

La passerelle respecte le cookie visiteur existant via un sous-domaine même-site,
CORS strict par origine configurée, credentials et transmission de `Set-Cookie`.
Le staging et la production ont des origines et secrets séparés. La partie
Worker est préparée dans la PR mais n’est pas déployée. Les noms
`audit.flowpoint.pro` et `audit-staging.flowpoint.pro` n’existent pas encore en DNS.

Sources officielles : [Render — client IP et proxy de confiance](https://render.com/articles/host-pocketbase-on-render),
[Render — réseau privé](https://render.com/docs/private-network),
[Render — projets et isolation réseau](https://render.com/docs/projects),
[Render — règles IP entrantes](https://render.com/docs/inbound-ip-rules),
[Render — web services gratuits](https://render.com/docs/free) et
[tarifs Render](https://render.com/pricing).

## Tests de cette mise à jour

- `pnpm run check` : réussi.
- `pnpm run test:public-audit` : 48/48 réussis, dont les tests de falsification,
  signature, timestamp, nonce et sélection d’IP.
- Build Worker compilé et tests du bundle : 11/11 réussis.
- `pnpm run test:render-security` : 12/12 réussis.
- `pnpm run build` dans `marketing` : réussi; `dist/index.cjs` et le bundle SSR
  ont été générés.
- Test HTTP du bundle compilé contre un PostgreSQL jetable local : les deux
  endpoints rejettent les appels directs avec IP falsifiées (401), un GET signé
  atteint le handler puis échoue fermé (503, audit désactivé), le rejeu reçoit
  401, le POST signé atteint également son handler (503) et la page SSR répond
  200 avec un `<title>`. Les deux seuls marqueurs en base correspondent aux
  requêtes signées acceptées; le rejeu n’en ajoute aucun.
- `pnpm run seo:validate` interroge le site public actuel et échoue déjà sur
  `/resources/how-to-perform-website-seo-audit` (404, absent du hub et du
  sitemap; titres/descriptions dupliqués). Cette route n’est pas touchée par la
  passerelle; aucun changement SEO n’a été fait ici.
- Le Worker n’a pas été déployé sur Cloudflare; la validation réelle via le
  domaine de staging dépend des autorisations et opérations DNS décrites dans
  [la procédure](./flowpoint-cloudflare-gateway-dns.md).

### Render, forfait Cloudflare et DNS

Render propose le blocage natif du trafic privé entre environnements de projet,
mais le workspace confirmé est sur **Hobby**. Cette option exige Pro ou
supérieur et ne serait pas suffisante si un client non fiable partageait le même
environnement. Aucun changement de forfait n’est demandé.

Un service Web **Free** ne reçoit pas de connexions privées. Attention :
Hobby désigne le plan du workspace; le plan de calcul du service est distinct.
Le Web Shell Render utilisé pour les vérifications indique que le service est
probablement sur un plan de calcul payant, car Render ne fournit pas de shell
aux services Web Free. Le plan exact n’a toutefois pas été communiqué.

Si le service est déjà Free et le reste, l’absence d’ingress privé est une
protection Render native sans coût supplémentaire. Si le service est payant, le
passer à Free est techniquement possible mais dégrade la disponibilité : un
service Free peut s’endormir après 15 minutes, mettre environ une minute à
redémarrer et consomme un quota de 750 heures partagé dans le workspace. Render
déconseille les services Free pour la production. Ne pas rétrograder sans accord;
une mise à niveau ultérieure réactiverait l’accès privé.

Le Worker préparé utilise les limites gratuites documentées de Cloudflare :
100 000 requêtes par jour et 10 ms de CPU par invocation. Le plafond FlowPoint
est de 10 audits globaux par jour. Le plan Workers payant (à partir de
5 USD/mois) n’est pas nécessaire selon ce volume et n’est pas autorisé.

Cloudflare exige une zone active pour un domaine personnalisé. Au relevé du
30 novembre, les serveurs DNS publics étaient encore chez Namecheap; depuis,
Cloudflare est actif et les serveurs NS publics ont été vérifiés. L’inventaire
initial est dans [la procédure passerelle et DNS](./flowpoint-cloudflare-gateway-dns.md);
il inclut Google Workspace, SPF, les deux sélecteurs DKIM publiés, DMARC,
Search Console, `flowpoint.pro` et `app.flowpoint.pro`. La vérification du
2 décembre confirme les 16 enregistrements initiaux et le nouveau CNAME
`marketing-staging`; aucune modification DNS n’a été faite par cette PR.

Les règles IP entrantes des services Web requièrent Scale ou Enterprise, mais
ne couvrent pas le réseau privé. Aucun changement de plan, DNS, Worker ou Render
n’a été effectué par cette PR. La passerelle est seulement préparée dans le
code. Le statut reste **NO-GO pour l’audit public via Worker** jusqu’à la
configuration manuelle du secret partagé, au déploiement staging autorisé et
aux vérifications réelles de bout en bout.

La sonde temporaire a été entièrement retirée du code, du bundle et des tests
après collecte des trois résultats. Les variables Render de la sonde doivent
être supprimées manuellement du service staging; aucun changement Render n’a été
effectué par cette mise à jour.

## Préparation de la fusion et de la bascule

- La PR #556 demeure ouverte; aucune fusion n’a été effectuée.
- Le Worker et sa validation HMAC sont préparés sur la branche isolée de
  diagnostic; la PR #556 reste ouverte et aucune fusion n’a été effectuée.
- Aucun contrôle structurel PostgreSQL déjà validé ni le test quota
  multi-processus antérieur n’a été relancé. Le nouveau test ciblé a utilisé
  uniquement un PostgreSQL jetable local pour vérifier que deux processus
  concurrents ne peuvent consommer le même nonce qu’une fois.
- Avant fusion autorisée : terminer les tests de la PR et effectuer la revue.
- Avant déploiement manuel autorisé : les vérifications DNS et l’activation
  Cloudflare sont déjà faites; configurer uniquement le secret staging et
  l’URL Worker, puis tester les endpoints sur le domaine staging.
- Avant bascule autorisée : vérifier SSR, routes SEO, noindex et absence de
  tracking sur staging; confirmer domaines/TLS, retour arrière et disponibilité
  de Replit. Aucun audit POST réel n’est lancé par ces contrôles.

`flowpoint.pro` reste servi par Replit. Aucun DNS, service public, base de
production, branche `Flowpoint` ou `Test-Replit` n’a été modifié. Aucune
infrastructure payante n’a été créée.

## Mise à jour du 2 décembre 2026 — PR #556

Les noms autoritaires publics sont maintenant `augustus.ns.cloudflare.com` et
`rosalie.ns.cloudflare.com`. L’apex garde `34.111.179.208`; les 16 entrées
initiales, dont les MX Google, SPF, DKIM, DMARC, Search Console, les alias
`api`, `app` et `www`, ont les valeurs attendues. Le seul ajout DNS est
`marketing-staging CNAME flowpoint-marketing-staging.onrender.com`. Aucun
enregistrement existant n’a été changé par cette PR.

Le site staging répond en HTTPS avec `/healthz` HTTP 200 et une page d’accueil
SSR HTTP 200. Les réponses incluent `X-Robots-Tag: noindex, nofollow`; les
canonical/hreflang pointent vers `https://flowpoint.pro/`. `app.flowpoint.pro`
redirige vers `/signin.html`. Le probe depuis ce workspace reçoit un 403
Cloudflare sur `api.flowpoint.pro`, tandis que son hôte Render direct répond
200 à `/api/healthz`; l’accessibilité de l’API à travers le défi public reste à
confirmer depuis un navigateur/utilisateur autorisé.

La configuration staging préparée pour le Worker utilise
`PUBLIC_SITE_ORIGIN=https://marketing-staging.flowpoint.pro` et conserve
`BACKEND_ORIGIN=https://flowpoint-marketing-staging.onrender.com`. Le serveur
Render doit recevoir la même origine dans
`PUBLIC_AUDIT_GATEWAY_SITE_ORIGIN`; le build frontend devra recevoir
`VITE_PUBLIC_AUDIT_GATEWAY_URL=https://audit-staging.flowpoint.pro`.
L’origine du POST est désormais admise par le contrôle secondaire uniquement
si elle correspond à l’origine staging configurée, après validation HMAC.

Validations ciblées : `pnpm run check` réussi; tests des routes et signatures
backend 10/10; tests du Worker et de son bundle compilé 12/12; build frontend,
SSR et backend réussi avec l’URL Worker staging vérifiée dans le bundle. Le
build conserve l’avertissement de chunk frontend >500 kB déjà présent.

Le domaine `audit-staging.flowpoint.pro` ne résout pas encore, le Worker n’est
pas déployé et aucun test réel via Cloudflare n’a été effectué. Aucun audit
POST, contrôle PostgreSQL, changement DNS, secret, déploiement Render ou fusion
n’a été réalisé pendant cette mise à jour.
