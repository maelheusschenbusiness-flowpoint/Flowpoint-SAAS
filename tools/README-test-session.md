# Outils `record-*.mjs` / `rec-*.mjs` : usage reserve aux environnements isoles

Ces scripts (enregistrement de parcours, captures) obtiennent leur session avec `POST /api/admin/test-session`.

Depuis la decision du proprietaire, cette route est **desactivee definitivement en production** :

| Contexte | Resultat |
|---|---|
| `NODE_ENV=production` | 404 inconditionnel (aucune variable ne la reactive) |
| Render ou autre hebergement (`RENDER`, `RENDER_SERVICE_NAME`, `RENDER_EXTERNAL_URL`, `FLY_APP_NAME`, `VERCEL`, `K_SERVICE`, `DYNO`, `REPLIT_DEPLOYMENT`) | 404 inconditionnel — y compris le service **flowpoint-test-fra** |
| Stripe en mode LIVE (cle `sk_/rk_/pk_live_`, ou mode TEST non declare avec une cle de production) | 404 inconditionnel |
| Environnement isole (CI, machine locale, base jetable) | ouverte **uniquement** avec `ADMIN_TEST_SESSION_ENABLED=true` **et** `ADMIN_KEY` valide |

Usage local : demarrer l'API avec `NODE_ENV=development`, `STRIPE_TEST_MODE=true`, `ADMIN_TEST_SESSION_ENABLED=true`,
`ADMIN_KEY=<cle jetable>` et une base jetable ; pointer l'outil vers `http://localhost:<port>`. Sur un service heberge
(Render TEST compris), utiliser le parcours reel d'inscription (voir `docs/candidate/PROTOCOLE-CERTIFICATION-TEST.md`).
