/**
 * paid-access-cache.ts — cache court (par instance) du verdict de facturation par organisation.
 *
 * Le middleware d'acces payant s'execute sur CHAQUE requete /api authentifiee : sans cache, chaque requete
 * ajouterait deux lectures PostgreSQL (organizations + org_addons). Ce cache borne ce cout (une lecture par
 * organisation et par TTL, 5 s par defaut) sans jamais retarder durablement une decision : toute ecriture d'etat
 * d'abonnement (persistOrgData : webhook Stripe, reactivation, activation d'inscription) invalide l'entree.
 *
 * Module VOLONTAIREMENT sans import de billing-context / org-data (evite un cycle : org-data appelle
 * invalidatePaidAccessCache). Il ne stocke que ce qu'on lui donne.
 */
import { getPaidAccessCacheTtlMs } from "./access-config.js";

interface Entry<T> { value: T; exp: number }
const MAX_ENTRIES = 5000;
const store = new Map<string, Entry<unknown>>();

export function getPaidAccessCached<T>(orgId: string, now = Date.now()): T | undefined {
  if (getPaidAccessCacheTtlMs() === 0) return undefined;
  const e = store.get(orgId);
  if (!e) return undefined;
  if (e.exp <= now) { store.delete(orgId); return undefined; }
  return e.value as T;
}

export function setPaidAccessCached<T>(orgId: string, value: T, now = Date.now()): void {
  const ttl = getPaidAccessCacheTtlMs();
  if (ttl === 0) return;
  if (store.size >= MAX_ENTRIES) {
    // eviction simple : on vide les entrees expirees, puis la plus ancienne si besoin
    for (const [k, v] of store) if (v.exp <= now) store.delete(k);
    if (store.size >= MAX_ENTRIES) { const first = store.keys().next().value; if (first !== undefined) store.delete(first); }
  }
  store.set(orgId, { value, exp: now + ttl });
}

/** A appeler apres toute ecriture de l'etat d'abonnement d'une organisation. */
export function invalidatePaidAccessCache(orgId?: string): void {
  if (orgId === undefined) store.clear(); else store.delete(orgId);
}
