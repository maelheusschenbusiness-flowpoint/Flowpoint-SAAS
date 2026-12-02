# Procédure finale — bascule de `flowpoint.pro` vers Render

## Périmètre et autorisations

Cette procédure vise uniquement le service Web Render marketing déjà existant
et le PostgreSQL Render déjà existant. Elle ne crée pas de service, base,
instance, plan ou add-on payant. Elle ne touche pas à `app.flowpoint.pro`, aux
branches protégées, aux données Replit, ni à la publication Replit.

Le code et ce document sont préparés dans une PR. Les contrôles PostgreSQL
Render en lecture seule ont été effectués par l’utilisateur le 26 novembre 2026 ;
leurs résultats et les seuls contrôles restants sont consignés dans le
[rapport de préparation actualisé](./flowpoint-render-readiness.md).
Cette mise à jour ne réalise aucun changement DNS, secret Render, déploiement,
schéma, écriture de base, audit, formulaire ou e-mail réel. Toute bascule DNS et toute activation d’écriture en production
restent soumises à une autorisation explicite distincte.

**Le service Replit et toutes les données historiques Replit restent actifs et
intacts pendant toute la migration.** Ne pas le désactiver, le dépublier, le
modifier ou le republier pour cette procédure.

## Valeurs DNS observées en lecture seule

Relevé via DNS public le 24 novembre 2026. Les TTL publics diminuent avec le
temps; vérifier à nouveau les enregistrements dans Namecheap juste avant une
opération autorisée.

| Nom | État observé | Rôle dans la procédure |
| --- | --- | --- |
| Serveurs DNS | `dns1.registrar-servers.com`, `dns2.registrar-servers.com` | Namecheap est actuellement autoritaire. Vérifier dans le compte que les serveurs n’ont pas changé. |
| `@` A | `34.111.179.208`, TTL public d’environ 30 minutes | Valeur de retour à l’origine Replit; la conserver dans une note avant toute modification. |
| `@` AAAA | Aucun enregistrement observé | Ne pas en créer. Render indique que son service custom-domain utilise IPv4. |
| `www` CNAME | `flowpoint.pro.`, TTL public d’environ 30 minutes | Cet alias existe déjà. Le conserver tel quel; le changement de l’apex fera suivre sa résolution à Render. Render peut enregistrer son alias automatique et rediriger `www` vers l’apex. |
| `@` MX | Les cinq serveurs Google Workspace étaient présents | Ne modifier ni les MX ni leur priorité. |
| `@` TXT | SPF Google/Resend et validations Replit/Google présents | Préserver tous les TXT existants; ne pas remplacer la ligne SPF ni recopier des valeurs dans le code. |

**Enregistrement Render requis pour l’apex chez Namecheap :**

| Type | Host | Valeur cible | TTL |
| --- | --- | --- | --- |
| `A` | `@` | `216.24.57.1` | `1 min` (recommandation de Render) |

Render documente cette IP comme son load balancer pour un domaine racine avec
Namecheap. Au moment de la bascule, remplacer les anciens enregistrements `A`
de `@` par cette valeur; ne pas conserver deux origines en parallèle. Ne pas
ajouter de `AAAA`, de CNAME `www`, de redirection URL, ni de nouvel enregistrement
MX/TXT. Si Render affiche une exigence de vérification supplémentaire dans le
tableau de bord, copier exactement le nom et la valeur qu’il fournit; ne pas
inventer de jeton DNS.

## Étapes dans Render — avant tout changement DNS

1. Ouvrir le service Web existant qui sert
   `flowpoint-marketing-staging.onrender.com`. Ne pas créer de service, base,
   Blueprint, environnement partagé ou plan supérieur.
2. Vérifier que le dépôt, la branche et le SHA sont ceux de la PR approuvée vers
   `marketing-render-staging`, puis lancer un déploiement manuel de ce SHA dans
   le service existant. Garder les déploiements automatiques désactivés.
3. Dans **Settings → Build & Deploy**, confirmer le répertoire `marketing`, le
   démarrage `corepack pnpm start`, le contrôle `/healthz` et le build :
   `corepack pnpm install --frozen-lockfile && VITE_ANALYTICS_DISABLED=false corepack pnpm run build`.
   Ne pas appliquer le `render.yaml` du dépôt.
4. Dans **Settings → Custom Domains**, conserver le domaine Render
   `flowpoint-marketing-staging.onrender.com`, puis ajouter `flowpoint.pro`.
   Render peut aussi créer automatiquement son alias `www` et le rediriger vers
   l’apex; cette paire automatique est autorisée. Ne pas ajouter manuellement
   un second alias.
5. Vérifier que Render a enregistré l’apex et, le cas échéant, son alias
   automatique. L’alias `www` est acceptable seulement si Render l’ajoute
   automatiquement sans nouveau coût hors des ressources/domaines inclus déjà
   payés. Si un coût supplémentaire est affiché, arrêter avant toute bascule.
   Le certificat TLS peut rester en attente tant que le DNS ne pointe pas vers
   Render; ne pas présenter le site au public avant que TLS soit actif.
6. Dans **Environment**, configurer les variables ci-dessous dans le service
   existant seulement après l’autorisation de configurer la production. Les
   valeurs secrètes ne doivent être saisies que dans l’interface sécurisée,
   jamais dans Git, les journaux ou le chat. Ne pas copier des identifiants
   Replit.

| Variable | Préparation de production |
| --- | --- |
| `NODE_ENV` | `production` |
| `DATABASE_URL` | URL existante du PostgreSQL Render; vérifier en lecture seule que le schéma et le rôle sont corrects avant de l’utiliser. |
| `PUBLIC_AUDIT_DATABASE_URL` | URL vers le PostgreSQL existant. Elle peut viser la même base que `DATABASE_URL` si les tables de quotas approuvées y existent déjà. Ne pas créer de base ni écrire le schéma sans approbation. |
| `SESSION_SECRET` | Secret propre au service d’au moins 32 caractères. |
| `PUBLIC_AUDIT_ENABLED` | `true` pour la bascule et le service public uniquement après validation de tous les contrôles en lecture seule ci-dessous. Si un contrôle ne peut pas être confirmé, ne pas basculer le DNS. |
| `PUBLIC_AUDIT_TEST_MODE` | `false` pour le profil de production. |
| `PUBLIC_AUDIT_DAILY_LIMIT` | `10` audits globaux par jour UTC. |
| `PUBLIC_AUDIT_NETWORK_DAILY_LIMIT` | `5` audits par IP normalisée exacte et par jour UTC. |
| `PUBLIC_AUDIT_MAX_CONCURRENT` | `2`. La limite visiteur est fixée à 3 par jour dans le code. |
| `VITE_ANALYTICS_DISABLED` | `false` pendant le build partagé; les contrôles de domaine gardent staging et les hôtes inconnus hors tracking. |
| `RESEND_API_KEY` | Clé Resend autorisée pour le service, entrée comme secret; les e-mails restent non testés jusqu’à autorisation. |
| `RESEND_FROM_EMAIL` | Adresse expéditrice déjà vérifiée chez Resend. |
| `CONTACT_TO_EMAIL` | `support@flowpoint.pro`, ou destinataire approuvé. |

### Porte de sécurité obligatoire pour l’audit gratuit

Les contrôles structurels PostgreSQL de `flowpoint_audit_staging` communiqués
par l’utilisateur le 26 novembre 2026 restent clôturés; **ne pas les relancer**.
Le test fonctionnel antérieur du quota a utilisé une instance jetable locale et
a vérifié le partage du quota entre six processus Node indépendants. Cette mise
à jour a exécuté uniquement un nouveau test ciblé sur le rejeu : deux processus
Node concurrents contre un PostgreSQL jetable local, un nonce accepté une seule
fois. Aucune base de production n’a été consultée.

Les trois observations Render confirment que `req.ip` diffère de l’empreinte
Edge et que le canari `X-Forwarded-For` est présent mais non sélectionné.
Toutefois, un appel privé Render peut encore falsifier directement
`CF-Connecting-IP`. La passerelle et son contrôle backend sont maintenant
préparés dans la PR : l’IP de l’entrée Cloudflare est liée par HMAC à la
méthode, au chemin, au corps, à l’origine, au timestamp et à un nonce à usage
unique. Les deux endpoints sont les seuls que le Worker relaie. Le backend
refuse les appels directs non signés et ne lit plus les en-têtes IP reçus de
Render. Les quotas 10/5/2 restent inchangés.

**État actuel : NO-GO pour le déploiement et la bascule.** Le workspace est
confirmé Hobby; le service et la base semblent partager un environnement, mais
cette affectation n’est pas sûre. Le Worker et son secret ne sont pas déployés.

Render offre un blocage natif des connexions privées inter-environnements, mais
il requiert Pro ou supérieur. Le workspace Hobby n’y a pas accès; Pro coûte
25 USD/mois hors calcul et dépasse le plafond autorisé. Ne pas mettre à niveau.
Même avec Pro, les services d’un même environnement restent connectés entre
eux. Il faudrait isoler le service et sa base quota des autres services, activer
le blocage inter-environnements et redémarrer le staging pour fermer d’anciennes
connexions. Ce redémarrage peut causer une brève indisponibilité.

Un service Web Free ne reçoit pas de trafic privé, mais Hobby est le plan du
workspace, pas le plan de calcul du service. Le Web Shell utilisé dans les
vérifications suggère que le service marketing est payant; confirmer son plan
exact avant tout changement. Passer à Free imposerait des réveils pouvant durer
environ une minute après 15 minutes d’inactivité; Render déconseille ce plan
pour la production, et une mise à niveau ultérieure réactiverait l’accès privé.

Les règles IP entrantes Render sont réservées à Scale/Enterprise et ne couvrent
que le trafic Internet public; elles ne règlent pas l’accès privé. La solution
préparée est un Cloudflare Worker sur le forfait gratuit : 100 000 requêtes par
jour et 10 ms de CPU par invocation, contre le plafond FlowPoint de 10 audits
globaux par jour. Le forfait Workers payant à partir de 5 USD/mois n’est pas
nécessaire. Références : [réseau privé Render](https://render.com/docs/private-network),
[projets Render](https://render.com/docs/projects),
[limites Cloudflare Workers](https://developers.cloudflare.com/workers/platform/limits/)
et [domaines Worker](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).

Un domaine personnalisé exige une zone Cloudflare active. Les serveurs DNS
publics pointent encore vers Namecheap; la procédure doit donc transférer
l’autorité DNS complète vers Cloudflare et préserver chaque enregistrement.
L’inventaire public et les étapes de migration/retour sont dans
[la procédure passerelle et DNS](./flowpoint-cloudflare-gateway-dns.md).

Procédure unique après autorisations distinctes, sans répéter les contrôles
PostgreSQL structurels :

1. Garder les quotas confirmés sans changement :
   `PUBLIC_AUDIT_TEST_MODE=false`, `PUBLIC_AUDIT_DAILY_LIMIT=10`,
   `PUBLIC_AUDIT_NETWORK_DAILY_LIMIT=5`,
   `PUBLIC_AUDIT_MAX_CONCURRENT=2`.
2. Conserver les enregistrements Namecheap initiaux et la zone Cloudflare
   actuelle. Les serveurs NS Cloudflare, les 16 enregistrements antérieurs et
   le CNAME `marketing-staging` ont été vérifiés publiquement; ne pas modifier
   l’apex, les MX, SPF, DKIM, DMARC, Search Console, `www`, `api` ou `app`.
3. Après autorisation de création/déploiement, déployer d’abord le Worker
   staging sur `audit-staging.flowpoint.pro`; cette opération ajoutera seulement
   son nouveau domaine personnalisé, sans modifier les enregistrements existants.
   Utiliser un secret staging identique dans Cloudflare et Render.
   Configurer `PUBLIC_AUDIT_GATEWAY_SITE_ORIGIN=https://marketing-staging.flowpoint.pro`,
   `VITE_PUBLIC_AUDIT_GATEWAY_URL=https://audit-staging.flowpoint.pro` et garder
   `BACKEND_ORIGIN=https://flowpoint-marketing-staging.onrender.com`. Pour la
   production, ne lier `audit.flowpoint.pro` et ne configurer ses secrets qu’avec
   autorisation distincte; ne jamais publier ou transmettre une valeur secrète.
4. Déployer manuellement le SHA approuvé sur le service Render existant
   seulement après autorisation; ne pas appliquer `render.yaml`.
5. Vérifier `/healthz`, SSR, les routes SEO, `noindex` du domaine Render, CORS,
   le cookie, le rejet 401 des appels directs non signés et l’absence de
   tracking hors domaine public. Ne pas lancer un audit réel ni une commande
   PostgreSQL structurelle sans autorisation spécifique.
6. Garder Replit actif et les zones DNS des deux fournisseurs intactes pendant
   l’observation. Toute bascule de l’apex vers Render et toute fusion demandent
   une autorisation distincte.

Voir le [rapport de préparation](./flowpoint-render-readiness.md) pour les
empreintes, les résultats complets des tests et l’unique test PostgreSQL ciblé
du rejeu. La préparation ne déploie rien, ne modifie pas le DNS et ne fusionne
pas la PR #556.

## Bascule de l’apex — uniquement après approbation DNS distincte

Après le transfert Namecheap → Cloudflare et l’approbation explicite de la
bascule, remplacer dans la zone Cloudflare seulement l’origine de `@` par
l’enregistrement A indiqué par Render pour `flowpoint.pro` (la valeur observée
dans la procédure précédente était `216.24.57.1`; vérifier la valeur actuelle
dans Render avant usage). Garder `www → flowpoint.pro`, les MX et tous les
enregistrements TXT/DKIM/DMARC intacts. Garder Replit actif jusqu’à la fin des
vérifications. Les instructions exhaustives de migration et de retour figurent
dans [la procédure passerelle et DNS](./flowpoint-cloudflare-gateway-dns.md).

## Vérifications après la bascule

Tant que le DNS se propage, des visiteurs peuvent atteindre des caches pointant
encore vers Replit. Garder les deux services disponibles. Vérifier
`https://flowpoint.pro` : négociation TLS, accueil SSR, pages publiques,
canonical `https://flowpoint.pro`, favicon et absence de l’en-tête
`X-Robots-Tag: noindex`. Vérifier que `https://www.flowpoint.pro` redirige vers
`https://flowpoint.pro`, puis vérifier l’URL `.onrender.com` pour
`noindex, nofollow` et l’absence de trackers. Le code garde une politique
noindex et sans tracking si un hôte alternatif atteint directement l’application
au lieu d’être redirigé.

Limiter les premières vérifications à des requêtes GET. Ne pas appeler l’audit,
soumettre le formulaire de contact/de lead, déclencher un e-mail, créer une
conversation persistante, ou envoyer un événement commercial réel pendant
cette validation. Si l’audit ne peut pas être activé à cause d’un contrôle
manquant, ne pas effectuer la bascule.

Les envois de formulaire reçus sur Replit pendant la propagation restent dans
la base Replit; les nouveaux envois sur Render restent dans le PostgreSQL
Render. Comparer leurs volumes et suivre le plan
[`flowpoint-replit-data-migration.md`](./flowpoint-replit-data-migration.md)
seulement si une copie est nécessaire et autorisée. Ne rien supprimer de
l’historique.

## Retour arrière

Si Render échoue, garder Replit actif. Après autorisation DNS explicite,
remettre uniquement l’enregistrement `A @` de la zone Cloudflare à la valeur
relevée avant la bascule (`34.111.179.208`) et restaurer son TTL antérieur. Si
l’autorité Cloudflare doit elle-même être annulée, remettre les serveurs NS
Namecheap d’origine après avoir confirmé que la zone Namecheap intacte contient
tous les enregistrements actuels. Ne pas supprimer ou réinitialiser le
PostgreSQL Render; identifier d’abord les leads reçus sur Render et les
réconcilier séparément après autorisation. Les caches DNS peuvent retarder le
retour complet.

Ne désactiver aucun service avant que le fonctionnement Render ait été validé
explicitement et qu’une autorisation distincte ait été donnée. Il n’existe
aucune opération de suppression Replit dans cette procédure.

## Sources

- [Render — custom domains](https://render.com/docs/custom-domains)
- [Render — Namecheap DNS](https://render.com/docs/configure-namecheap-dns)
- [Namecheap — host records](https://www.namecheap.com/support/knowledgebase/article.aspx/434/2237/how-do-i-set-up-host-records-for-a-domain/)
