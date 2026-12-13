# Références Render obsolètes après la migration Francfort (2026-12-13)

Services actuels : `flowpoint-main-fra` (`srv-dcfbi83l550s738jsh3g`) et `flowpoint-test-fra`
(`srv-dcc85k67bikc73ed2fd0`, https://flowpoint-test-fra.onrender.com). Les anciens services Oregon
(`Flowpoint-Main` `srv-d631rbonputs738jgjq0`, `flowpoint-test` `srv-danup5egekts73a8og7g`) sont suspendus
et conservés jusqu'à la fin de leur période de rétention. Détail : `docs/ARCHITECTURE-RENDER-FRANCFORT.md`.

## Mis à jour dans cette PR
- `e2e/socle/garde-cible.ts`, `scripts/certify-preflight.mjs` : la cible de recette `flowpoint-test-fra.onrender.com` est admise (l'ancienne reste admise).
- `render.yaml` : commentaires marqués obsolètes (fichier toujours non applicable comme Blueprint).

## Volontairement NON modifié
- Rapports `docs/CERTIFICATION-*` : historiques, ils décrivent l'état au moment du test.
- `src/services/custom-domain-service.ts` (+ tests) : la porte QA « custom domain » code en dur l'ancien service TEST
  (`srv-danup5egekts73a8og7g` / `flowpoint-test`). Elle est inopérante sur `flowpoint-test-fra` ; la production n'est pas
  concernée (pas de variables `CUSTOM_DOMAIN_RENDER_*` sur Main). À migrer lors du prochain test de domaines personnalisés.
- `integrations/hubspot/*/app-hsmeta.json` et `webhooks-hsmeta.json` : URL `flowpoint-test.onrender.com` ; à changer
  uniquement avec un `hs project upload` et la mise à jour de l'app HubSpot (action manuelle, hors PR).
