/**
 * `state` OAuth de l'intégration GitHub (connexion d'un dépôt à une organisation).
 *
 * - 32 octets aléatoires (CSPRNG), base64url ;
 * - stocké en base sous forme de HASH SHA-256 (une fuite de la table ne donne pas de state valide) ;
 * - expire après 10 minutes ;
 * - usage unique : `DELETE … RETURNING` atomique, valable multi-instances ;
 * - lié à l'organisation ET à l'utilisateur de la session qui a lancé le flux ;
 * - RLS : toutes les requêtes passent par `withOrgDb` (GUC app.current_org_id, rôle app_user
 *   quand disponible). Une org ne voit donc jamais — et ne peut ni consommer ni brûler —
 *   les states d'une autre org. Un state d'un autre utilisateur de la MÊME org est refusé et brûlé.
 */
import { createHash, randomBytes } from "node:crypto";
import { withOrgDb } from "@workspace/db";

export const GITHUB_STATE_TTL_MINUTES = 10;

/** Exécuteur de requête scopé à une organisation (injectable pour les tests). */
export type StateDb = (orgId: string, sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

const defaultDb: StateDb = (orgId, sql, params) =>
  withOrgDb(orgId, (client) => client.query(sql, params)) as Promise<{ rows: Array<Record<string, unknown>> }>;

export type ConsumeResult =
  | { ok: true }
  | { ok: false; reason: "missing_state" | "unknown_or_expired" | "org_mismatch" | "user_mismatch" };

export function hashState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

export async function createGithubOAuthState(
  orgId: string,
  userId: string | null,
  db: StateDb = defaultDb,
): Promise<string> {
  const state = randomBytes(32).toString("base64url");
  await db(
    orgId,
    `INSERT INTO github_oauth_states (state_hash, org_id, user_id, expires_at)
     VALUES ($1, $2, $3, now() + interval '${GITHUB_STATE_TTL_MINUTES} minutes')`,
    [hashState(state), orgId, userId],
  );
  // Nettoyage opportuniste des états expirés.
  db(orgId, `DELETE FROM github_oauth_states WHERE expires_at < now()`).catch(() => undefined);
  return state;
}

export async function consumeGithubOAuthState(
  state: unknown,
  orgId: string,
  userId: string | null,
  db: StateDb = defaultDb,
): Promise<ConsumeResult> {
  if (typeof state !== "string" || state.length < 20 || state.length > 200) return { ok: false, reason: "missing_state" };
  // Suppression AVANT toute comparaison : un state ne sert jamais deux fois, même en cas d'échec.
  const r = await db(
    orgId,
    `DELETE FROM github_oauth_states WHERE state_hash = $1 AND expires_at > now() RETURNING org_id, user_id`,
    [hashState(state)],
  );
  const row = r.rows[0];
  if (!row) return { ok: false, reason: "unknown_or_expired" };
  if (String(row["org_id"]) !== orgId) return { ok: false, reason: "org_mismatch" };
  if (row["user_id"] != null && String(row["user_id"]) !== (userId ?? "")) return { ok: false, reason: "user_mismatch" };
  return { ok: true };
}
