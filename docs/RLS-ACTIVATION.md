# Activation progressive de la RLS PostgreSQL — procédure, validation, retour arrière

État au 25/12/2026. **Rien de ce document n'a été exécuté en production.** Le privilège PostgreSQL n'est pas modifié ; aucun déploiement sans autorisation explicite du propriétaire.

## 1. Ce que « activer » veut dire
Aujourd'hui l'application se connecte avec `postgres` (BYPASSRLS). `withOrgDb` / `req.orgDb` posent le contexte d'organisation (`SET LOCAL app.current_org_id`) mais ne peuvent pas passer au rôle `app_user` : `postgres` est membre de `app_user` sans droit `SET`. Les politiques `tenant_*` existent mais ne sont pas évaluées (mode « GUC seul »).

Activer = autoriser `postgres` à faire `SET ROLE app_user` :
```sql
GRANT app_user TO postgres WITH SET TRUE;   -- retour arrière : REVOKE SET OPTION FOR app_user FROM postgres;
```
`app_user` n'a ni superuser ni BYPASSRLS. Après redémarrage, `probeAppUserRole()` constate que le rôle est utilisable et toute requête passant par `withOrgDb` / `req.orgDb` est exécutée sous `app_user`, donc filtrée par les politiques. Les `pool.query` bruts (démarrage, cron, webhooks Stripe, administration) restent privilégiés **par construction** : voir `docs/RLS-CHEMINS-PRIVILEGIES.md`.

## 2. Pilotage sans toucher aux privilèges (ajouté par cette branche)
Variables lues à chaque appel (changement + redémarrage du service, aucune opération SQL) :

| Variable | Effet |
|---|---|
| `RLS_ROLE_SWITCH=off` | interrupteur d'urgence : jamais de `SET LOCAL ROLE` (retour immédiat au comportement actuel) |
| `RLS_ENFORCE_ORGS=<id1,id2>` | canari : seules ces organisations passent sous `app_user` ; `*` ou absente = toutes |

Le journal de démarrage affiche l'état (`getRlsMode()` : rôle utilisable, interrupteur, nombre d'organisations du canari, jamais les identifiants).

## 3. Procédure (chaque étape attend la validation de la précédente)
**Étape 0 — code, sans effet.** Fusionner la branche, déployer `flowpoint-main-fra`. Au démarrage, la politique `tenant_select_own_org` est créée sur `organizations` (idempotent, non fatal). Aucun changement de comportement : le rôle n'est toujours pas utilisable.

**Étape 1 — TEST.** Sur Supabase TEST, `app_user` est déjà utilisable. Déployer le même commit sur `flowpoint-test-fra` (changement de branche temporaire), rejouer les parcours essentiels et les tests d'isolement. Critère : aucune erreur `42501` / `permission denied` / `row-level security` dans les journaux ; parcours verts.

**Étape 2 — préparation production.**
1. Sauvegarde logique chiffrée fraîche (le plan Supabase gratuit n'a pas de sauvegarde gérée) — même méthode que celle du 19/12.
2. Poser sur Render : `RLS_ENFORCE_ORGS=<identifiant de l'organisation QA>` (canari). Redéployer.
3. Fenêtre calme ; prévenir qu'un retour arrière est prêt.

**Étape 3 — activation sur le canari uniquement.**
1. Exécuter `GRANT app_user TO postgres WITH SET TRUE;` (autorisation explicite du propriétaire requise).
2. Redémarrer `flowpoint-main-fra`. Le journal doit afficher « app_user role present and usable — full RLS enforcement active ».
3. Seule l'organisation du canari passe sous `app_user`. Se connecter à cette organisation et parcourir : tableau de bord, monitors, audits, mots-clés, facturation, add-ons, CRM, notifications.
4. Surveiller 24 h les journaux : `42501`, `permission denied`, `row-level security`, erreurs 5xx, latence.

**Étape 4 — généralisation.** Remplacer `RLS_ENFORCE_ORGS` par `*` (ou la supprimer), redéployer. Surveiller 24 h, puis 7 jours.

## 4. Retour arrière (du plus rapide au plus profond)
| Niveau | Action | Effet | Durée |
|---|---|---|---|
| 1 | `RLS_ROLE_SWITCH=off` + redémarrage | plus aucun `SET ROLE` : comportement d'avant activation | ≈ 2 min |
| 2 | `REVOKE SET OPTION FOR app_user FROM postgres;` + redémarrage | le rôle redevient inutilisable ; l'application retombe seule en mode GUC (le test de sonde échoue proprement) | ≈ 3 min |
| 3 | restauration de la sauvegarde logique | non attendue : la RLS ne modifie aucune donnée | — |

Le niveau 1 suffit dans tous les cas observables ; le niveau 2 retire le privilège lui-même.

## 5. Critères de réussite
- 0 erreur `42501` / `permission denied` sur 24 h au canari, puis en général ;
- parcours essentiels verts (voir étape 3) ;
- latence p95 du tableau de bord dans la marge mesurée dans `docs/RLS-PERFORMANCE.md` ;
- tests d'isolement (`rls-isolation-generic-db`, `organizations-rls-policy-db`, `rls-mode`) verts en CI.

## 6. Limites assumées
- Seules les requêtes via `withOrgDb` / `req.orgDb` sont soumises à la RLS. Les chemins privilégiés restent protégés par le contrôle applicatif ; leur liste priorisée est dans `docs/RLS-CHEMINS-PRIVILEGIES.md`. Les migrer est un chantier ultérieur, non nécessaire à l'activation.
- Les mesures de performance sont locales ; la première semaine de production au canari en donne la valeur réelle.
