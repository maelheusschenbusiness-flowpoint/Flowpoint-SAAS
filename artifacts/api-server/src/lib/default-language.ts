/**
 * Résolution de la langue d'un compte.
 *
 * Règle (décision produit) : le choix explicite l'emporte ; sinon la langue stockée de l'organisation ;
 * sinon le comportement HISTORIQUE (français) — un compte existant sans langue stockée ne bascule jamais
 * sur l'anglais. L'anglais par défaut ne concerne que les NOUVEAUX comptes : leur langue (choisie dans
 * le formulaire, « en » par défaut) est stockée à l'activation (services/signup-language.ts), de sorte
 * que ce repli ne les touche jamais.
 */
export const HISTORICAL_DEFAULT_LANGUAGE = "fr";

export function resolveDashboardLanguage(
  settingsLanguage: unknown,
  legacyLanguage: unknown,
): string {
  const explicit = typeof settingsLanguage === "string" ? settingsLanguage.trim() : "";
  if (explicit) return explicit;
  const stored = typeof legacyLanguage === "string" ? legacyLanguage.trim() : "";
  return stored || HISTORICAL_DEFAULT_LANGUAGE;
}
