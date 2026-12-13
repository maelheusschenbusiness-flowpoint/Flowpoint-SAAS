# Architecture de production — Render Francfort (depuis 2026-12-13)

## Services Render (workspace Flowpoint)
| Rôle | Service | Région | Forfait | Branche | État |
|---|---|---|---|---|---|
| **Production** | `flowpoint-main-fra` (`srv-dcfbi83l550s738jsh3g`) | Francfort | Starter | `Flowpoint` | actif, auto-déploiement **désactivé** |
| Ancienne production (retour arrière) | `Flowpoint-Main` (`srv-d631rbonputs738jgjq0`, `flowpoint-saas-1`) | Oregon | Starter | `Flowpoint` | **suspendu** — à conserver ≥ 7 jours (jusqu'au 2026-12-20 au plus tôt) |
| Test | `flowpoint-test-fra` (`srv-dcc85k67bikc73ed2fd0`) | Francfort | Starter | `Test-Replit` | actif, auto-déploiement désactivé |
| Ancien test | `flowpoint-test` (`srv-danup5egekts73a8og7g`) | Oregon | Starter | `Test-Replit` | suspendu (retour arrière jusqu'au ~17/12) |
| Acquisition / AI Lab | `flowpoint-acquisition-*`, `flowpoint-ailab-test-*` | Francfort | — | `main` (autre dépôt) | inchangé |

Base de données : Supabase, projet de production, `eu-central-1` (Francfort). Latence applicatif → base : ≈3 ms par requête mesurée (Francfort) contre ≈147 ms (Oregon).

## Domaines
`app.flowpoint.pro` et `api.flowpoint.pro` : CNAME (DNS seul, zone Cloudflare `flowpoint.pro`) vers `flowpoint-main-fra.onrender.com`, certificats gérés par Render, HSTS actif (`includeSubDomains`). `flowpoint.pro` / `www` : site marketing séparé, non concerné.
Stripe LIVE : endpoint « Render Url Webhook » = `https://app.flowpoint.pro/api/billing/webhook` (12 événements) ; l'endpoint Make est indépendant et inchangé.

## Variables d'environnement
Identiques à l'ancien Main, plus `CRM_OAUTH_REDIRECT_BASE=https://app.flowpoint.pro`. `DISABLE_BACKGROUND_JOBS` est **absente** en production normale ; la poser à `1` démarre une instance sans les 10 tâches de fond (voir `artifacts/api-server/src/lib/background-jobs.ts`). Ce n'est pas une isolation totale (voir le runbook).

## Déploiement
- Build : `cd artifacts/api-server && npx --yes pnpm@10 install --no-frozen-lockfile --config.catalogs=false && npx --yes pnpm@10 run build` ; start : `cd artifacts/api-server && pnpm run start` ; health check `/api/healthz`.
- Pas de commande `migrate.mjs` ni d'étape Pre-Deploy ; **des écritures de schéma idempotentes (création/ajout de colonnes, réparation RLS, quelques dédoublonnages) s'exécutent toujours à chaque démarrage** de l'API, y compris sur la base de production. Détail et gardes vérifiées : runbook §5bis.
- Déploiement manuel (Render « Manual Deploy » ou API) : ne jamais démarrer deux instances avec tâches de fond actives en même temps.
- Reprendre un service suspendu **reconstruit** le dernier commit de la branche (≈5 min).

## Retour arrière
Voir runbook §5. En bref : suspendre `flowpoint-main-fra`, reprendre `Flowpoint-Main`, rattacher les deux domaines et remettre les CNAME vers `flowpoint-saas-1.onrender.com`. Jamais deux services avec tâches actives.
