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

Aucune nouvelle commande SQL ou écriture PostgreSQL n’est demandée ni effectuée.
Aucune base de production n’a été consultée.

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

## IP réseau et limites de confiance — NO-GO pour la bascule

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

Le résolveur de quota (`resolvePublicAuditNetworkIp`) lit directement
`CF-Connecting-IP`, normalise l’adresse et refuse les valeurs absentes,
malformées ou en chaîne. `getNetworkKey` dérive la clé HMAC à partir de cette
valeur; il ne lit ni `req.ip` ni `X-Forwarded-For`. Un test unitaire protège ce
choix. Le compteur réseau reste partagé via les upserts atomiques dans
`public_audit_quota_counters`, et le test fonctionnel isolé a confirmé le
plafond de cinq réservations réparties sur six processus Node distincts.

**Blocage de sécurité restant : Render indique que Cloudflare rejette une
requête publique qui fournit son propre `CF-Connecting-IP`, mais que les appels
par le réseau privé Render contournent Cloudflare et peuvent définir cet
en-tête eux-mêmes.** Le serveur HTTP du service accepte aussi le trafic privé;
les en-têtes seuls (`CF-Connecting-IP`, `CF-Ray`, `Rndr-Id` ou `Host`) ne
constituent pas une preuve cryptographique de passage par l’entrée publique.
Le résolveur actuel ne peut donc pas distinguer un appel public d’un appel
privé qui falsifie l’Edge. Les trois appels fournis ne testent pas ce chemin
privé.

Sources officielles : [Render — client IP et proxy de confiance](https://render.com/articles/host-pocketbase-on-render),
[Render — réseau privé](https://render.com/docs/private-network),
[Render — projets et isolation réseau](https://render.com/docs/projects),
[Render — règles IP entrantes](https://render.com/docs/inbound-ip-rules),
[Render — web services gratuits](https://render.com/docs/free) et
[tarifs Render](https://render.com/pricing).

### Options Render et passerelle : coût et limites

Render propose le blocage natif du trafic privé entre environnements de projet,
mais l’utilisateur a confirmé que le workspace est actuellement sur **Hobby**.
Cette option est réservée à Pro ou supérieur (Pro : 25 USD/mois hors calcul).
Elle n’est donc pas disponible dans l’état actuel. Si Pro était autorisé plus
tard, elle ne suffirait que si le service marketing et la base quota sont dans
un environnement dédié, sans service non fiable; les services du même
environnement restent joignables entre eux. Render précise que l’activation ne
termine pas les connexions existantes. Un redémarrage staging pourrait les
fermer, avec une brève indisponibilité possible.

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

Si le workspace reste Hobby et que le service conserve son plan actuel, la
solution stricte nécessite une passerelle publique qui ne reçoit pas le réseau
privé. Le backend doit refuser toute requête d’audit non signée; la passerelle
valide l’IP Cloudflare, signe l’IP avec HMAC lié à la méthode, au chemin, au
corps et à une date courte, puis relaie uniquement les routes d’audit au backend
privé. Sans vérification HMAC côté backend, un appel direct au service Render
contournerait la passerelle.

Options de passerelle non créées :

- **Render Web Service Free** : coût de calcul 0 USD, mais nouveau service
  sujet aux délais d’endormissement et limites ci-dessus. Le cookie visiteur
  actuel est `HttpOnly; SameSite=Lax`; un hôte séparé `.onrender.com` est
  cross-site pour `flowpoint.pro`. Un sous-domaine même-site, CORS avec
  credentials et transfert du cookie demanderaient une entrée DNS.
- **Cloudflare Worker** : le plan Free comprend 100 000 requêtes/jour et 10 ms
  CPU par invocation. Le plan payant coûte au minimum 5 USD/mois et inclut
  10 millions de requêtes et 30 millions de millisecondes CPU/mois, puis usage
  facturé. Un Worker signerait l’IP à l’entrée publique; le backend n’accepterait
  que la signature. Un domaine personnalisé requiert une zone Cloudflare active.
  `workers.dev` évite le DNS, mais ne préserverait pas le cookie HttpOnly
  `SameSite=Lax` depuis `flowpoint.pro` sans refonte du flux.

Les règles IP entrantes des services Web requièrent Scale ou Enterprise, mais
filtrent uniquement Internet public et ne bloquent pas le réseau privé. Aucun
plan, service ou réglage Render n’a été ajouté. Le service et la base quota sont
supposés partager un environnement, mais l’utilisateur a indiqué ne pas en être
certain; la liste des autres services n’est pas vérifiée. Sous Hobby avec un
service Web payant, aucune option native ne respecte simultanément les exigences
de sécurité, disponibilité et coût. Le statut reste **NO-GO**. Ne rien
rétrograder, créer, facturer ni router sans accord explicite.

La sonde temporaire a été entièrement retirée du code, du bundle et des tests
après collecte des trois résultats. Les variables Render de la sonde doivent
être supprimées manuellement du service staging; aucun changement Render n’a été
effectué par cette mise à jour.

## Préparation de la fusion et de la bascule

- La PR #556 demeure ouverte; aucune fusion n’a été effectuée.
- Le code et le rapport sont préparés sur la branche isolée de diagnostic; la
  PR #556 reste ouverte et aucune fusion n’a été effectuée.
- Aucun contrôle structurel PostgreSQL déjà validé n’a été relancé. Le test
  multi-processus a utilisé uniquement une instance PostgreSQL jetable locale.
- Avant fusion autorisée : choisir une solution d’ingress approuvée, confirmer
  l’environnement Render et attendre les validations exigées par la branche.
- Avant déploiement manuel autorisé : vérifier le SHA approuvé et `/healthz`
  sur le service Render existant.
- Avant bascule autorisée : vérifier SSR, routes SEO, noindex et absence de
  tracking sur staging; confirmer domaines/TLS, retour arrière et disponibilité
  de Replit. Aucun audit POST réel n’est lancé par ces contrôles.

`flowpoint.pro` reste servi par Replit. Aucun DNS, service public, base de
production, branche `Flowpoint` ou `Test-Replit` n’a été modifié. Aucune
infrastructure payante n’a été créée.
