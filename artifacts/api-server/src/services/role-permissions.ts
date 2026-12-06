/**
 * Vocabulaire et validation des permissions de roles (ressources x actions).
 * Meme vocabulaire que les roles systeme (permissions-service.ts) : une seule source de verite.
 */
export const ALL_RESOURCES = [
  "audits", "monitors", "reports", "keywords", "competitors",
  "missions", "automation", "team", "billing", "integrations",
  "settings", "ai", "exports", "api_keys",
] as const;

export const ALL_ACTIONS = ["view", "create", "update", "delete", "export", "admin"] as const;

export type Resource = typeof ALL_RESOURCES[number];
export type Action = typeof ALL_ACTIONS[number];
export type PermissionMap = Partial<Record<Resource, Action[]>>;

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
export const DEFAULT_ROLE_COLOR = "#6b7280";

function bad(msg: string): Error {
  return Object.assign(new Error(msg), { statusCode: 400 });
}

/** Couleur #RRGGBB (normalisee en minuscules). undefined/null/"" -> undefined ; invalide -> 400. */
export function validateRoleColor(color: unknown): string | undefined {
  if (color === undefined || color === null || color === "") return undefined;
  if (typeof color !== "string" || !HEX_COLOR.test(color)) throw bad("color invalide (format #RRGGBB attendu)");
  return color.toLowerCase();
}

/**
 * Valide et normalise des permissions : { ressource: [actions] } (ou forme legacy ["ressource:action"]).
 * Ressource/action inconnue -> 400. Doublons retires, ressources vides omises.
 */
export function validateRolePermissions(input: unknown): PermissionMap {
  if (input === undefined || input === null) return {};
  const out = new Map<Resource, Set<Action>>();
  const add = (res: unknown, act: unknown) => {
    if (typeof res !== "string" || !(ALL_RESOURCES as readonly string[]).includes(res)) throw bad(`ressource inconnue : ${String(res).slice(0, 40)}`);
    if (typeof act !== "string" || !(ALL_ACTIONS as readonly string[]).includes(act)) throw bad(`action inconnue : ${String(act).slice(0, 40)}`);
    if (!out.has(res as Resource)) out.set(res as Resource, new Set());
    out.get(res as Resource)!.add(act as Action);
  };
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item !== "string" || !item.includes(":")) throw bad("permissions invalides (format ressource:action attendu)");
      const [res, act, ...rest] = item.split(":");
      if (rest.length) throw bad("permissions invalides (format ressource:action attendu)");
      add(res, act);
    }
  } else if (typeof input === "object") {
    for (const [res, acts] of Object.entries(input as Record<string, unknown>)) {
      if (!(ALL_RESOURCES as readonly string[]).includes(res)) throw bad(`ressource inconnue : ${res.slice(0, 40)}`);
      if (!Array.isArray(acts)) throw bad(`actions invalides pour ${res} (tableau attendu)`);
      for (const a of acts) add(res, a);
    }
  } else throw bad("permissions invalides");
  const result: PermissionMap = {};
  for (const res of ALL_RESOURCES) {
    const s = out.get(res);
    if (s && s.size) result[res] = ALL_ACTIONS.filter(a => s.has(a));
  }
  return result;
}

/** Lecture tolerante d'une valeur stockee (objet, ancien tableau '[]' ou ["res:act"]) ; jamais d'exception. */
export function readStoredPermissions(raw: unknown): PermissionMap {
  try { return validateRolePermissions(raw); } catch { return {}; }
}
