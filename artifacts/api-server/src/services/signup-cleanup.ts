/**
 * Purge des inscriptions abandonnées.
 *
 * Depuis la pré-inscription « ligne pending uniquement » (lot 4b), un abandon de panier
 * ne laisse que :
 *   - une ligne `pending_signups` (supprimée ici une heure après son expiration, délai de grâce
 *     laissé à un webhook de paiement tardif) ;
 *   - un éventuel Customer Stripe ancré sur cette ligne (jamais supprimé automatiquement : un
 *     paiement peut encore être en vol, et le Customer ne contient aucune donnée applicative).
 *
 * Les lignes HISTORIQUES d'avant ce lot (utilisateur `pending` créé à la pré-inscription, coquille
 * `org_settings` en `pending_billing` créée par la connexion Google) sont aussi purgées, mais
 * seulement quand elles sont anciennes ET sans aucune inscription active ni rattachement :
 * un compte actif, un propriétaire d'organisation ou un membre n'est jamais touché.
 *
 * PRIVILEGIE VOLONTAIRE (classe B) : tâche de fond globale, sans contexte d'organisation.
 */
import type { Pool, PoolClient } from "pg";
import { logger } from "../lib/logger.js";

type Db = Pick<Pool | PoolClient, "query">;

export interface SignupPurgeResult {
  pendingSignups: number;
  checkoutPostTokens: number;
  legacyPendingUsers: number;
  legacyOrgSettingsShells: number;
}

/** Âge minimal d'un reliquat historique avant purge. */
const LEGACY_GRACE = "7 days";

export async function purgeAbandonedSignups(db: Db): Promise<SignupPurgeResult> {
  const ps = await db.query(
    `DELETE FROM pending_signups WHERE expires_at < NOW() - INTERVAL '1 hour' RETURNING token`,
  );
  const ct = await db.query(
    `DELETE FROM checkout_post_tokens WHERE expires_at < NOW() - INTERVAL '1 hour' RETURNING stripe_session_id`,
  ).catch(() => ({ rowCount: 0 }));

  // Reliquats historiques : jamais bloquants (une FK inattendue = on laisse la ligne).
  let legacyUsers = 0;
  let legacyShells = 0;
  try {
    const u = await db.query(
      `DELETE FROM users u
        WHERE u.status = 'pending'
          AND u.created_at < NOW() - INTERVAL '${LEGACY_GRACE}'
          AND NOT EXISTS (SELECT 1 FROM pending_signups p
                           WHERE lower(p.email) = lower(u.email) AND p.consumed_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM organizations o
                           WHERE o.owner_user_id::text = u.id::text OR lower(o.owner_email) = lower(u.email))
          AND NOT EXISTS (SELECT 1 FROM organization_members om WHERE om.user_id::text = u.id::text)
        RETURNING u.id`,
    );
    legacyUsers = u.rowCount ?? 0;
  } catch (err) { logger.warn({ err }, "[signup-cleanup] purge des utilisateurs pending historiques ignorée"); }
  try {
    const s = await db.query(
      `DELETE FROM org_settings s
        WHERE s.subscription_status = 'pending_billing'
          AND s.stripe_customer_id IS NULL
          AND s.created_at < NOW() - INTERVAL '${LEGACY_GRACE}'
          AND NOT EXISTS (SELECT 1 FROM pending_signups p
                           WHERE lower(p.email) = lower(s.org_id) AND p.consumed_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE lower(o.owner_email) = lower(s.org_id))
          AND NOT EXISTS (SELECT 1 FROM users u WHERE lower(u.email) = lower(s.org_id) AND u.status <> 'pending')
        RETURNING s.org_id`,
    );
    legacyShells = s.rowCount ?? 0;
  } catch (err) { logger.warn({ err }, "[signup-cleanup] purge des coquilles org_settings historiques ignorée"); }

  return {
    pendingSignups: ps.rowCount ?? 0,
    checkoutPostTokens: ct.rowCount ?? 0,
    legacyPendingUsers: legacyUsers,
    legacyOrgSettingsShells: legacyShells,
  };
}
