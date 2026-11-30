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

## Quatre variables Render à régler

Render rapporte `production=true`, `session_secret_min_32=true` et
`audit_enabled_now=true`. Les indicateurs `test_mode_false`, `global_10`,
`network_5` et `concurrency_2` sont faux; ils ne révèlent pas les valeurs brutes.

Valeurs par défaut effectives dans le code :

- Le test mode n’est actif que si `PUBLIC_AUDIT_TEST_MODE` vaut exactement
  `"true"`; une variable absente agit donc comme test mode false.
- La limite globale retombe à 10 si `PUBLIC_AUDIT_DAILY_LIMIT` est absente,
  invalide ou non positive. Une autre valeur positive est utilisée, jusqu’à
  10 000 en mode production.
- La limite réseau retombe à 5 si `PUBLIC_AUDIT_NETWORK_DAILY_LIMIT` est
  absente, invalide ou non positive. Une autre valeur positive est utilisée,
  jusqu’à 500 en mode production.
- La simultanéité retombe à 2 si `PUBLIC_AUDIT_MAX_CONCURRENT` est absente,
  invalide ou non positive; une valeur positive différente est utilisée,
  plafonnée à 4.

Les valeurs de repli sont sûres, mais les indicateurs false ne permettent pas
de confirmer qu’elles sont les valeurs actives. Pour le profil pilote attendu,
configurer exactement :

```text
PUBLIC_AUDIT_TEST_MODE=false
PUBLIC_AUDIT_DAILY_LIMIT=10
PUBLIC_AUDIT_NETWORK_DAILY_LIMIT=5
PUBLIC_AUDIT_MAX_CONCURRENT=2
```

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
[Render — règles IP entrantes](https://render.com/docs/inbound-ip-rules) et
[Cloudflare — en-têtes HTTP](https://developers.cloudflare.com/fundamentals/reference/http-headers/).
Render précise que les règles IP entrantes ne filtrent que le trafic public,
pas les connexions inter-services privées. Le réseau privé n’est donc pas une
preuve d’identité individuelle d’un service.

En conséquence, le résolveur est vérifié pour le trafic public, mais le
contrôle « impossible à falsifier depuis le réseau privé » n’est pas certifié.
La migration reste **NO-GO** tant que les appels privés au service ne sont pas
exclus ou traités comme un domaine de confiance explicite, ou qu’un proxy
d’entrée authentifié ne signe l’identité client. Aucune option sûre de ce type
n’est actuellement démontrée dans la configuration Render disponible.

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
- Avant fusion autorisée : résoudre la limite de confiance du réseau privé,
  régler les quatre variables ci-dessus, puis attendre les validations et
  approbations exigées par la branche cible.
- Avant déploiement manuel autorisé : vérifier le SHA approuvé et `/healthz`
  sur le service Render existant.
- Avant bascule autorisée : vérifier SSR, routes SEO, noindex et absence de
  tracking sur staging; confirmer domaines/TLS, retour arrière et disponibilité
  de Replit. Aucun audit POST réel n’est lancé par ces contrôles.

`flowpoint.pro` reste servi par Replit. Aucun DNS, service public, base de
production, branche `Flowpoint` ou `Test-Replit` n’a été modifié. Aucune
infrastructure payante n’a été créée.
