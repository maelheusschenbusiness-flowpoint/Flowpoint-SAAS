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
Le seul test PostgreSQL exécuté pour ce chantier a utilisé une instance jetable
locale et a vérifié le partage du quota entre six processus Node indépendants.
Aucune base de production n’a été consultée.

Les trois observations Render confirment que `req.ip` diffère de l’empreinte
Edge et que le canari `X-Forwarded-For` est présent mais non sélectionné. Le
quota utilise maintenant `CF-Connecting-IP` pour les requêtes publiques.
Toutefois, Render documente que les appels par réseau privé contournent
Cloudflare et peuvent falsifier directement cet en-tête. L’application ne
dispose pas d’un signal d’ingress authentifié pour distinguer les deux chemins.
**État actuel : NO-GO tant que l’isolation réseau Render de l’environnement
existant n’est pas résolue. Le workspace est confirmé Hobby; le service et la
base semblent partager un environnement, mais cette affectation n’est pas sûre.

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

Les règles IP entrantes de service sont réservées à Scale/Enterprise et ne
couvrent que le trafic Internet public; elles ne règlent pas l’accès privé.
Documentation : [réseau privé](https://render.com/docs/private-network),
[projets et isolation](https://render.com/docs/projects),
[règles IP](https://render.com/docs/inbound-ip-rules) et
[services gratuits](https://render.com/docs/free),
[tarifs](https://render.com/pricing). Aucun service ni plan n’a été ajouté.

Si une passerelle est autorisée plus tard, elle devra signer l’IP client par
HMAC et le backend devra refuser toute requête d’audit non signée. Une
passerelle Render Free coûte 0 USD en calcul mais s’endort après 15 minutes et
met environ une minute à se réveiller; elle n’est pas adaptée à la disponibilité
attendue. Une Cloudflare Worker peut rester à 0 USD sous 100 000 requêtes/jour,
ou coûter au minimum 5 USD/mois sur le plan payant; elle requiert une zone
Cloudflare et un domaine personnalisé. Dans les deux cas, un sous-domaine
même-site et une entrée DNS sont nécessaires pour préserver le cookie visiteur
`HttpOnly; SameSite=Lax`. Ne créer ni service ni route DNS avant approbation.

Utiliser cette procédure unique après qu’une option a été approuvée, sans
répéter les contrôles PostgreSQL structurels :

1. Si l’option Pro est explicitement autorisée, confirmer le plan, l’environnement
   dédié, ses seuls services de confiance et la base quota; activer l’isolation
   inter-environnements puis redémarrer le staging de façon contrôlée. Sinon,
   conserver le NO-GO jusqu’à l’approbation d’une passerelle et de son DNS.
2. Conserver les quatre quotas déjà confirmés par l’utilisateur :
   `PUBLIC_AUDIT_TEST_MODE=false`, `PUBLIC_AUDIT_DAILY_LIMIT=10`,
   `PUBLIC_AUDIT_NETWORK_DAILY_LIMIT=5` et `PUBLIC_AUDIT_MAX_CONCURRENT=2`.
   Ne pas les modifier.
3. Dans Render staging, supprimer `PUBLIC_AUDIT_IP_DIAGNOSTIC_TOKEN` et
   désactiver `PUBLIC_AUDIT_IP_DIAGNOSTIC` si la variable existe.
4. Attendre l’autorisation explicite de déploiement, puis déployer le SHA final
   examiné de la PR #556 sur le service existant; ne pas appliquer `render.yaml`.
5. Vérifier en lecture seule `/healthz`, le code HTTP, `X-Robots-Tag` sur
   `.onrender.com`, le rendu SSR, les routes publiques et l’absence de tracking.
   Ne pas lancer de POST d’audit réel ni de commande PostgreSQL structurelle.
6. Vérifier que la sonde temporaire n’existe plus dans le bundle déployé et que
   les contrôles GitHub de la PR sont au vert. Si le blocage réseau privé reste
   ouvert, arrêter ici : ne pas fusionner et ne pas basculer le DNS.
7. Après un GO explicite et une autorisation DNS distincte, appliquer uniquement
   la modification DNS prévue plus bas; garder Replit actif jusqu’aux contrôles
   de production et au plan de retour arrière.

Voir le [rapport de préparation](./flowpoint-render-readiness.md) pour les
empreintes, le test de quota inter-processus et l’analyse de falsification.
Cette préparation ne déploie rien, ne modifie pas le DNS et ne fusionne pas la
PR #556.

## Étapes chez Namecheap — uniquement après approbation DNS explicite

1. Dans **Domain List → Manage → Nameservers**, confirmer que les serveurs
   restent `dns1.registrar-servers.com` et `dns2.registrar-servers.com`. Si
   Namecheap n’est plus l’autorité DNS, ne pas éditer cette zone; arrêter et
   identifier l’autorité actuelle.
2. Ouvrir **Advanced DNS → Host Records**. Enregistrer la zone actuelle et le
   TTL avant toute modification. Vérifier le relevé ci-dessus dans l’interface.
3. Modifier seulement l’enregistrement `A`, hôte `@`, en remplaçant
   `34.111.179.208` par `216.24.57.1`; choisir le TTL `1 min` si disponible.
   S’il existe plusieurs A records, un AAAA `@`, une redirection de domaine,
   ou un autre enregistrement inattendu, s’arrêter au lieu de supprimer
   d’autres lignes.
4. Ne pas ajouter d’enregistrement DNS pour `www`, ni modifier le CNAME `www`
   existant, les MX, les TXT, le SPF, les enregistrements de vérification ou
   les noms de serveurs. Le CNAME `www → flowpoint.pro` existe déjà et suivra
   l’apex vers Render.
5. Après propagation, vérifier avec un résolveur public que `A flowpoint.pro`
   renvoie uniquement `216.24.57.1`, et que les MX/TXT préexistants sont
   toujours présents. Revenir dans Render et cliquer **Verify** pour
   `flowpoint.pro`; attendre la vérification et l’émission TLS avant le
   contrôle de production.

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
remettre uniquement l’enregistrement `A @` à la valeur relevée avant la
bascule (`34.111.179.208`) et restaurer son TTL antérieur. Ne pas supprimer ou
réinitialiser le PostgreSQL Render; identifier d’abord les leads reçus sur
Render et les réconcilier séparément après autorisation. Les caches DNS peuvent
retarder le retour complet.

Ne désactiver aucun service avant que le fonctionnement Render ait été validé
explicitement et qu’une autorisation distincte ait été donnée. Il n’existe
aucune opération de suppression Replit dans cette procédure.

## Sources

- [Render — custom domains](https://render.com/docs/custom-domains)
- [Render — Namecheap DNS](https://render.com/docs/configure-namecheap-dns)
- [Namecheap — host records](https://www.namecheap.com/support/knowledgebase/article.aspx/434/2237/how-do-i-set-up-host-records-for-a-domain/)
