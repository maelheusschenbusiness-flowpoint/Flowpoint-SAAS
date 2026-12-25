# Lot 3b — reste de la sécurité validée (portage sélectif Test-Replit)

Dépend de : #639 (lot 3, base de cette branche) et #640 (lot 2, fusionné dans la branche : `init-checkout-post-tokens.ts` n'y existait pas, il est donc porté ici).
Coordination : RLS #636 (aucune route n'anticipe `req.orgDb` ; les accès privilégiés nouveaux sont marqués `PRIVILEGIE VOLONTAIRE`, classe B).

## Contenu

| # | Sujet | Source | État |
|---|-------|--------|------|
| a | `checkout_post_tokens` : schéma + 4 policies `tenant_*` posés ensemble (migrate et démarrage), reclassement RLS (n'est plus « backend-only ») | Test-Replit #602 (`21a523d1`, `f54d3f60`) | porté, tests `checkout-post-tokens-rls-db`, `rls-backend-only-classification` |
| b | Webhooks entrants Slack et GitHub : HMAC (`v0` Slack + horodatage 5 min, `X-Hub-Signature-256` GitHub), anti-rejeu PostgreSQL, secrets par variable, modes `report`/`enforce`/`off`, échec fermé | anomalie A2 (nouveau) | porté, `inbound-webhook-signature.test.ts` |
| c | #311 isolation TEST/LIVE : les prix par mode existaient déjà sur Flowpoint (`stripe-test-live-separation`) ; porté le manquant : webhook Stripe lié au mode de la clé (secret du seul mode, `livemode` obligatoire, plus aucun traitement non signé), `startTrial`/`validateCoupon` fermés en mode TEST, `createStripeClient` | Test-Replit `cd747571` / PR #311 | porté |
| d | `behavioral-session-auth.ts` : plus de secret de repli en dur ; échec fermé hors `NODE_ENV=test` | nouveau | porté |
| e | `POST /api/admin/test-session` : conservé (décision propriétaire en attente) mais 404 en production/Render sans `ADMIN_TEST_SESSION_ENABLED=true`, `ADMIN_KEY` toujours exigée, TTL borné 1–60, jeton `randomBytes`, journal d'émission sans jeton | nouveau | porté |

## Variables d'environnement

| Variable | Effet | Défaut |
|---|---|---|
| `SLACK_SIGNING_SECRET` | secret de signature Slack (Signing Secret de l'app) | absent |
| `GITHUB_WEBHOOK_SECRET` | secret du webhook GitHub | absent |
| `WEBHOOK_SIGNATURE_MODE` / `SLACK_WEBHOOK_SIGNATURE_MODE` / `GITHUB_WEBHOOK_SIGNATURE_MODE` | `report` (journalise, laisse passer), `enforce` (401/503), `off` | `report` |
| `ADMIN_TEST_SESSION_ENABLED` | `true` pour rouvrir `/admin/test-session` en production | absent (route fermée) |

Procédure de déploiement des webhooks signés : poser les secrets, déployer en `report`, lire les journaux `[webhook-signature]` 24 à 48 h, puis `WEBHOOK_SIGNATURE_MODE=enforce`. Retour arrière immédiat : `off` (ou retirer `enforce`).

Webhook Stripe (c) : en production, `STRIPE_WEBHOOK_SECRET` (ou `_RENDER`) doit être posé ; en environnement TEST, `STRIPE_TEST_WEBHOOK_SECRET` (le secret LIVE n'est plus essayé en TEST et inversement). Un secret manquant répond 503 sans écriture. Vérifier AVANT déploiement que `STRIPE_WEBHOOK_SECRET` est bien présent côté Render production (lecture seule).

## Tableau des requêtes SQL ajoutées / modifiées

| Fichier | Requête | Table | Nature | Contexte | Marqueur |
|---|---|---|---|---|---|
| `services/init-checkout-post-tokens.ts` | `DO $$ … DROP TABLE checkout_post_tokens` (uniquement si l'ancien schéma sans `token_hash` existe) | checkout_post_tokens | DDL, comportement déjà présent dans `index.ts` | démarrage / migrate | DDL |
| idem | `CREATE TABLE/INDEX IF NOT EXISTS`, `ENABLE`+`FORCE RLS`, `DROP POLICY IF EXISTS`+`CREATE POLICY tenant_select/insert/update/delete` | checkout_post_tokens | DDL idempotent | démarrage / migrate | DDL |
| `services/init-data-tables.ts` | `CREATE TABLE/INDEX IF NOT EXISTS`, `ENABLE RLS`, policy `app_user` | inbound_webhook_deliveries | DDL idempotent | migrate | DDL |
| `services/inbound-webhook-signature.ts` | `INSERT … ON CONFLICT DO NOTHING` (consommation d'une livraison) | inbound_webhook_deliveries | écriture | webhook signé, sans organisation | `PRIVILEGIE VOLONTAIRE` (B) |
| idem | `DELETE … WHERE expires_at < NOW()` (purge, ≤ 1/min) | inbound_webhook_deliveries | purge | infrastructure | `PRIVILEGIE VOLONTAIRE` (B) |
| idem | `CREATE TABLE/INDEX IF NOT EXISTS` (repli paresseux si le DDL de migrate n'a pas tourné) | inbound_webhook_deliveries | DDL | infrastructure | `PRIVILEGIE VOLONTAIRE` (B) |
| `routes/admin.ts` (test-session) | requêtes inchangées (`INSERT user_sessions`) ; aucune nouvelle | user_sessions | — | ADMIN_KEY | existant |

Aucun nouvel appel `pool.query` dans `routes/` ou `middlewares/` : `src/tests/pool-access-guard.test.ts` passe sans régénération de la baseline.

## Migrations / rollback

Aucune migration `.sql` numérotée (évite tout conflit avec `claude/mig-reconcile` 029-035). DDL additif et idempotent, exécuté par `init-data-tables` (donc `pnpm run migrate`) et au démarrage.

- `inbound_webhook_deliveries` : nouvelle table, sans donnée métier. Retour arrière : `DROP TABLE IF EXISTS inbound_webhook_deliveries;` (le code retombe sur la création paresseuse ; mettre `WEBHOOK_SIGNATURE_MODE=off` pour ne plus l'utiliser).
- `checkout_post_tokens` : table existante en production (RLS forcée, 0 policy). Seules 4 policies `tenant_*` sont ajoutées (un rôle sans `app.current_org_id` ne voit toujours aucune ligne ; le pool superuser les contourne). Retour arrière : `DROP POLICY IF EXISTS "tenant_select" ON checkout_post_tokens;` (idem insert, update, delete). Aucune ligne n'est lue ni modifiée ; le seul `DROP TABLE` est l'ancien garde déjà présent (table sans `token_hash`), inactif sur la base actuelle.
- Données personnelles : `inbound_webhook_deliveries` ne stocke que `slack:<signature>` ou `github:<X-GitHub-Delivery>` (TTL 24 h).

## Écarts non portés (revue de `origin/Flowpoint..origin/Test-Replit`)

- SSRF des webhooks sortants (`954855ad`, `0c89f7a1`, `07d42845`, fichier `webhook-url-safety.ts`) : Flowpoint a déjà sa propre implémentation plus récente (`lib/safe-outbound-fetch.ts`, DNS épinglé, redirections refusées) ; porter l'ancienne dupliquerait un second garde.
- `/admin/test-session` durci Test-Replit (`b1f79347`, `482ca726`, `qa-test-session.ts`, clé `QA_TEST_SESSION_KEY`, `NODE_ENV=test` seul) : suppose la suppression/refonte de la route, décision propriétaire en attente ; remplacé par la fermeture en production ci-dessus.
- `getRlsEnforcementStatus` / C-08 (`d1760461`), ordre RLS au démarrage (#170/#171), `a85297ef` (GSC RLS) : chantier RLS #636.
- Intégration GitHub sécurisée (#611) et HubSpot (`66b4d72c`, `8b66dca1`) : fonctionnalités, hors lot sécurité (chantier CRM).
- `e45fea67` (réponses de connexion QA privées) : déjà couvert par le portage `login-request` de #639 ; seul un écart `TEST_MAIL_DIR`/`SMTP_SEND_FAILED` (transport de test) subsiste, relève du lot 4 (e-mails).
- Dépendances (`85f12bc5` : nodemailer 10, compression, jsdom, vitest) : touche `pnpm-lock.yaml` ; à traiter par un lot dépendances dédié (risque de lockfile), signalé au propriétaire.
- `NODE_ENV=test` traité comme mode Stripe TEST (`isStripeTestMode`) : contredit le test existant Flowpoint `stripe-factory-securite` ; non porté.
