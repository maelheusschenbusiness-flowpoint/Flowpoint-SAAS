/**
 * google.ts — OAuth flow + GBP/GA4/GSC management routes
 *
 * Architecture:
 *  - Public router  : /google/callback, /google/oauth/callback (no auth — Google redirects here)
 *  - Protected router: all other /google/* endpoints (require valid JWT)
 *
 * Multi-tenancy:
 *  orgId is embedded in the server-side OAuth state when the user
 *  initiates the flow (authenticated endpoint).  The callback reads it
 *  back from the state map — it never trusts user-supplied input.
 */

import { Router, type Request, type Response } from "express";
import { pool } from "@workspace/db";
import crypto from "crypto";
import {
  isGoogleConfigured,
  generateAuthUrl,
  getTokensFromCode,
  saveTokens,
  getValidToken,
  getAccounts,
  getLocations,
  getLocationReviews,
  GoogleApiError,
  getGBPStatus,
  getPerformance,
  publishGBPPost,
  replyToReview,
  generateAIReply,
  encryptToken,
  syncAll,
} from "../services/google-service.js";
import { discoverAndStoreProperties } from "../services/ga4-service.js";
import { discoverAndStoreSites } from "../services/gsc-service.js";
import { store } from "../services/store.js";
import { logger } from "../lib/logger.js";
import { resolveOrgId } from "../lib/resolve-org-id.js";
import { orgScopedDb } from "../lib/org-scoped-queryable.js";

// ── OAuth state store (DB-backed — multi-instance safe) ──────────────────────
// States are persisted in `google_oauth_states` so any server instance can
// validate the callback even if a different instance handled /google/connect.
// Each state is single-use and expires after 10 minutes.

async function registerOAuthState(state: string, orgId: string): Promise<void> {
  // Ecriture propre a l'organisation authentifiee : sous RLS.
  await orgScopedDb(orgId).query(
    `INSERT INTO google_oauth_states (state, org_id, expires_at)
     VALUES ($1, $2, now() + interval '10 minutes')
     ON CONFLICT (state) DO NOTHING`,
    [state, orgId]
  );
  // Opportunistically prune expired states (best-effort).
  // PRIVILEGIE (legitime) : purge transverse de TOUTES les organisations (etats expires), sans
  // donnee tenant lue ni renvoyee ; sous `app_user` elle ne verrait que l'organisation courante.
  pool.query(`DELETE FROM google_oauth_states WHERE expires_at < now()`).catch(() => {});
}

// PRIVILEGIE (legitime) : le callback OAuth Google arrive SANS session ni contexte d'organisation ;
// l'`state` aleatoire a usage unique (DELETE ... RETURNING, expire en 10 min, enregistre par une
// requete authentifiee) est la seule preuve qui permet de RESOUDRE l'organisation. Cette resolution
// ne peut pas etre sous RLS (l'organisation n'est pas encore connue). Toute la suite (jetons,
// connecteurs, synchronisations) repasse sous `orgScopedDb(orgId)`.
async function consumeOAuthState(state: string): Promise<{ orgId: string } | null> {
  const r = await pool.query(
    `DELETE FROM google_oauth_states
     WHERE state = $1 AND expires_at > now()
     RETURNING org_id`,
    [state]
  );
  if (!r.rows.length) return null;
  return { orgId: r.rows[0].org_id as string };
}

// ── Shared callback handler ───────────────────────────────────────────────────

async function handleGoogleCallback(req: Request, res: Response): Promise<void> {
  const { code, state, error: oauthError } = req.query as {
    code?: string; state?: string; error?: string;
  };

  const frontendUrl = process.env["FRONTEND_URL"] ?? "https://app.flowpoint.pro";

  if (oauthError) {
    res.redirect(`${frontendUrl}/dashboard?google_error=${encodeURIComponent(oauthError)}`);
    return;
  }
  if (!code) {
    res.status(400).json({ ok: false, error: "Missing OAuth code" });
    return;
  }
  if (!state) {
    res.status(400).json({ ok: false, error: "Missing state parameter" });
    return;
  }

  const stateData = await consumeOAuthState(state);
  if (!stateData) {
    logger.warn("[google] OAuth callback rejected — invalid or expired state");
    res.status(400).json({ ok: false, error: "Invalid or expired OAuth state" });
    return;
  }

  const { orgId } = stateData;
  const db = orgScopedDb(orgId);

  try {
    // Exchange code for tokens — returns camelCase GoogleTokens
    const tokens = await getTokensFromCode(code);

    // Fetch Google user profile
    const userInfo = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${tokens.accessToken}` },
      signal: AbortSignal.timeout(8_000),
    }).then(r => r.json()) as { sub?: string; email?: string; name?: string };

    // Primary token storage (read by getValidToken)
    await saveTokens(orgId, { ...tokens, email: userInfo.email, name: userInfo.name }, db);

    // Also persist to google_accounts for profile/email display
    {
      await db.query(
        `INSERT INTO google_accounts (id, org_id, google_id, email, access_token, refresh_token, token_expiry, scopes, connected_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
         ON CONFLICT (org_id) DO UPDATE SET
           google_id=$3, email=$4, access_token=$5,
           refresh_token=COALESCE($6, google_accounts.refresh_token),
           token_expiry=$7, scopes=$8, updated_at=now()`,
        [
          `ga_${orgId}`, orgId,
          userInfo.sub ?? "",
          userInfo.email ?? "",
          encryptToken(tokens.accessToken),
          tokens.refreshToken ? encryptToken(tokens.refreshToken) : null,
          new Date(tokens.expiresAt).toISOString(),
          JSON.stringify(tokens.scope?.split(" ") ?? []),
        ]
      );
    }

    store.logActivity({
      type: "team",
      label: `Google connecté — ${userInfo.email ?? ""}`,
      targetType: "connector",
      orgId,
      actionKey: "activity.google.connected", actionParams: { email: userInfo.email ?? "" },
      userId: (req as any).orgContext?.userId || userInfo.email || null,
      userName: (req as any).orgContext?.name || userInfo.email || null,
    });

    // Reflect Google connection in the connectors table (used by the Connectors UI)
    db.query(
      `INSERT INTO connectors (id, org_id, provider, status, connected, last_sync, sync_status, created_at)
       VALUES ($1, $2, 'google', 'connected', true, NOW(), 'ok', NOW())
       ON CONFLICT (id) DO UPDATE
         SET status='connected', connected=true, last_sync=NOW(), sync_status='ok'`,
      [`conn-google-${orgId}`, orgId]
    ).catch(e => logger.warn({ e }, "[google] Failed to update connectors table"));

    // Clear any stale per-product disconnect flags so reconnecting Google
    // restores all product connections to connected=true.
    db.query(
      `INSERT INTO google_product_connections (org_id, product, connected, updated_at)
         VALUES ($1, 'gbp', true, NOW()), ($1, 'ga4', true, NOW()), ($1, 'gsc', true, NOW())
       ON CONFLICT (org_id, product) DO UPDATE SET connected = true, updated_at = NOW()`,
      [orgId]
    ).catch(e => logger.warn({ e }, "[google] Failed to clear stale product disconnect flags"));

    // Kick off background syncs (non-blocking)
    syncAll(orgId, db).catch(e => logger.warn({ e }, "[google] Background GBP sync failed"));
    discoverAndStoreProperties(orgId, db).catch(e => logger.warn({ e }, "[google] GA4 property discovery failed"));
    discoverAndStoreSites(orgId, db).catch(e => logger.warn({ e }, "[google] GSC site discovery failed"));

    res.redirect(`${frontendUrl}/dashboard?google_connected=1`);
  } catch (e) {
    logger.error({ e, orgId }, "[google] OAuth callback failed");
    res.redirect(`${frontendUrl}/dashboard?google_error=oauth_failed`);
  }
}

// ── Public router — unauthenticated callbacks ─────────────────────────────────

export const googlePublicRouter = Router();
googlePublicRouter.get("/google/callback",       handleGoogleCallback);
googlePublicRouter.get("/google/oauth/callback", handleGoogleCallback);

// ── Protected router ──────────────────────────────────────────────────────────

const router = Router();

// Helper to extract orgId from authenticated request — uses the shared resolver
// so all Google routes (GBP / GA4 / GSC) read from the same org bucket.
function getOrgId(req: Request): string {
  return resolveOrgId(req);
}

// ── Connect / status ──────────────────────────────────────────────────────────

router.get("/google/connect", async (req: Request, res: Response) => {
  if (!isGoogleConfigured()) {
    res.status(503).json({
      ok: false,
      error: "Google OAuth not configured — set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET",
    });
    return;
  }
  try {
    let orgId: string;
    try { orgId = getOrgId(req); } catch { res.status(401).json({ ok: false, error: "Unauthorized" }); return; }
    const state = crypto.randomBytes(16).toString("hex");
    await registerOAuthState(state, orgId);
    res.json({ ok: true, url: generateAuthUrl(state), state });
  } catch (err) {
    // BUGFIX: this call previously had no try/catch — a DB error (e.g. the
    // google_oauth_states table missing) crashed to an unhandled raw 500
    // with no message. Now logged with the exact SQL error and reported as
    // a 503 (temporarily unavailable due to backend issue), never a bare 500.
    logger.error({ err }, "[google] GET /connect failed — could not register OAuth state");
    res.status(503).json({ ok: false, error: "Google OAuth temporarily unavailable — please retry" });
  }
});

router.get("/google/oauth/start", async (req: Request, res: Response) => {
  if (!isGoogleConfigured()) {
    res.status(503).json({ ok: false, error: "Google OAuth not configured" });
    return;
  }
  try {
    let orgId: string;
    try { orgId = getOrgId(req); } catch { res.status(401).json({ ok: false, error: "Unauthorized" }); return; }
    const state = crypto.randomBytes(16).toString("hex");
    await registerOAuthState(state, orgId);
    res.json({ ok: true, url: generateAuthUrl(state), state });
  } catch (err) {
    logger.error({ err }, "[google] GET /oauth/start failed — could not register OAuth state");
    res.status(503).json({ ok: false, error: "Google OAuth temporarily unavailable — please retry" });
  }
});

router.get("/google/status", async (req: Request, res: Response) => {
  let orgId: string;
  try { orgId = getOrgId(req); } catch { res.status(401).json({ ok: false, error: "Unauthorized" }); return; }
  try {
    const db = orgScopedDb(orgId);
    const status = await getGBPStatus(orgId, db);
    // Respect per-product disconnect flag
    const productRow = await db.query(
      `SELECT connected FROM google_product_connections WHERE org_id=$1 AND product='gbp' LIMIT 1`,
      [orgId]
    ).catch(() => ({ rows: [] as Array<{ connected: boolean }> }));
    const productFlag = productRow.rows[0];
    // If product was explicitly disconnected (flag=false), override token-based status
    const connected = productFlag !== undefined && !productFlag.connected
      ? false
      : status.connected;
    res.json({ ...status, connected });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to get Google status" });
  }
});

router.post("/google/disconnect", async (req: Request, res: Response) => {
  let orgId: string;
  try { orgId = getOrgId(req); } catch { res.status(401).json({ ok: false, error: "Unauthorized" }); return; }

  const client = orgScopedDb(orgId);
  try {
    // Remove shared OAuth tokens → GBP, GA4, and GSC all lose their connection
    await client.query(`DELETE FROM google_accounts WHERE org_id=$1`, [orgId]);
    await client.query(`DELETE FROM google_tokens   WHERE org_id=$1`, [orgId]);

    // Deactivate product-level resources
    await client.query(`UPDATE ga4_properties SET is_active=false WHERE org_id=$1`, [orgId]);
    await client.query(`UPDATE gsc_sites SET is_active=false WHERE org_id=$1`, [orgId]);

    // Mark all Google product connections as disconnected
    await client.query(
      `INSERT INTO google_product_connections (org_id, product, connected, updated_at)
       VALUES ($1,'gbp',false,NOW()),($1,'ga4',false,NOW()),($1,'gsc',false,NOW())
       ON CONFLICT (org_id, product) DO UPDATE SET connected=false, updated_at=NOW()`,
      [orgId]
    ).catch(() => {}); // table created at boot; ignore if not yet created (first boot race)

    // Update connectors table
    await client.query(
      `UPDATE connectors SET status='disconnected', connected=false, sync_status='idle'
       WHERE org_id=$1 AND provider IN ('google','google-business-profile','gbp','google-analytics','ga4','google-search-console','gsc')`,
      [orgId]
    ).catch(() => {});

    store.logActivity({ type: "team", label: "Google déconnecté", targetType: "connector", orgId,
      actionKey: "activity.google.disconnected",
      userId: (req as any).orgContext?.userId || (req as any).orgContext?.email || null,
      userName: (req as any).orgContext?.name || (req as any).orgContext?.email || null });
    res.json({ ok: true });
  } catch (e) {
    logger.error({ e, orgId }, "[google] disconnect failed");
    res.status(500).json({ error: "Failed to disconnect" });
  }
});

// ── GBP — accounts / locations / reviews ─────────────────────────────────────

/** Surfaces a real Google reason (code/status/reason) instead of a generic 500. */
function sendGoogleError(res: Response, e: unknown, fallback: string): void {
  if (e instanceof GoogleApiError) {
    const http = e.code === "NOT_CONNECTED" || e.code === "UNAUTHORIZED" ? 401 : e.status === 400 ? 400 : 502;
    res.status(http).json({ ok: false, error: e.message, code: e.code, googleStatus: e.status, reason: e.reason, api: e.api });
    return;
  }
  res.status(500).json({ ok: false, error: (e as Error)?.message ?? fallback });
}

router.get("/google/accounts", async (req: Request, res: Response) => {
  try {
    const accounts = await getAccounts(getOrgId(req), orgScopedDb(getOrgId(req)));
    res.json({ ok: true, accounts });
  } catch (e: any) {
    sendGoogleError(res, e, "Failed to get accounts");
  }
});

router.get("/google/locations", async (req: Request, res: Response) => {
  try {
    const rows = await orgScopedDb(getOrgId(req)).query(
      `SELECT id, name, primary_category, rating, reviews_count, phone, website, lat, lng, last_sync_at
       FROM google_locations WHERE org_id=$1 ORDER BY name`,
      [getOrgId(req)]
    );
    res.json({ ok: true, locations: rows.rows });
  } catch {
    res.status(500).json({ error: "Failed to get locations" });
  }
});

async function ensureGoogleReviewColumns(): Promise<void> {
  await pool.query(`ALTER TABLE google_reviews ADD COLUMN IF NOT EXISTS sentiment TEXT`).catch(() => {});
  await pool.query(`ALTER TABLE google_reviews ADD COLUMN IF NOT EXISTS ai_reply TEXT`).catch(() => {});
  await pool.query(`ALTER TABLE google_reviews ADD COLUMN IF NOT EXISTS source TEXT`).catch(() => {});
}

router.get("/google/reviews/:locationId", async (req: Request, res: Response) => {
  try {
    const rows = await orgScopedDb(getOrgId(req)).query(
      `SELECT id, reviewer_name, reviewer_photo, rating, comment, create_time, update_time, reply_comment, reply_updated_at
       FROM google_reviews WHERE org_id=$1 AND location_id=$2 ORDER BY create_time DESC LIMIT 50`,
      [getOrgId(req), req.params["locationId"]]
    );
    res.json({ ok: true, reviews: rows.rows });
  } catch {
    res.status(500).json({ error: "Failed to get reviews" });
  }
});

router.get("/google/reviews", async (req: Request, res: Response) => {
  try {
    // Meme auto-reparation que POST /google/reviews : ces colonnes n'existent qu'apres une premiere analyse manuelle,
    // sans quoi le SELECT ci-dessous echouait (500) pour toute organisation non connectee a Google.
    // PRIVILEGIE (legitime) : DDL d'auto-reparation de schema (`app_user` n'est pas proprietaire de
    // la table : ALTER TABLE y est refuse). Aucune donnee tenant n'est lue ni ecrite par ces trois ordres.
    await ensureGoogleReviewColumns();
    const rows = await orgScopedDb(getOrgId(req)).query(
      `SELECT id, location_id, reviewer_name, reviewer_photo, rating, comment, create_time, update_time, reply_comment,
              COALESCE(sentiment,'') AS sentiment, COALESCE(ai_reply,'') AS ai_reply, COALESCE(source,'') AS source
       FROM google_reviews WHERE org_id=$1 ORDER BY create_time DESC LIMIT 50`,
      [getOrgId(req)]
    );
    res.json({ ok: true, reviews: rows.rows });
  } catch (e) {
    logger.error({ e }, "[GBP] GET /google/reviews failed");
    res.status(500).json({ error: "Failed to get reviews" });
  }
});

// ── GBP — diagnostics (read-only, Google certification) ─────────────────────
// Runs each Google call once and reports status per API, so the owner can see exactly which
// API is not enabled / has quota 0 / lacks scope. Never writes; never returns tokens.
router.get("/google/gbp/diagnostics", async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  const db = orgScopedDb(orgId);
  type Step = { ok: boolean; count?: number; error?: string; code?: string; googleStatus?: number; reason?: string };
  const run = async (fn: () => Promise<number>): Promise<Step> => {
    try { return { ok: true, count: await fn() }; }
    catch (e) {
      if (e instanceof GoogleApiError) return { ok: false, error: e.message, code: e.code, googleStatus: e.status, reason: e.reason };
      return { ok: false, error: (e as Error).message };
    }
  };
  const steps: Record<string, Step> = {};
  let accountName = "";
  let locationName = "";
  steps["accounts"] = await run(async () => {
    const accs = await getAccounts(orgId, db) as Array<{ name?: string }>;
    accountName = accs[0]?.name ?? "";
    return accs.length;
  });
  if (accountName) {
    steps["locations"] = await run(async () => {
      const locs = await getLocations(orgId, accountName, db) as Array<{ name?: string }>;
      locationName = locs[0]?.name ?? "";
      return locs.length;
    });
  }
  if (locationName) {
    steps["reviews"] = await run(async () => (await getLocationReviews(orgId, `${accountName}/${locationName}`, db)).reviews.length);
    const end = new Date(Date.now() - 3 * 86400_000);
    steps["performance"] = await run(async () =>
      (await getPerformance(orgId, locationName, { startTime: new Date(end.getTime() - 6 * 86400_000).toISOString(), endTime: end.toISOString() }, db)).length);
  }
  let counts = { locations: 0, reviews: 0 };
  try {
    const [l, r] = await Promise.all([
      db.query(`SELECT COUNT(*)::int AS c FROM google_locations WHERE org_id=$1`, [orgId]),
      db.query(`SELECT COUNT(*)::int AS c FROM google_reviews WHERE org_id=$1`, [orgId]),
    ]);
    counts = { locations: Number(l.rows[0]?.c ?? 0), reviews: Number(r.rows[0]?.c ?? 0) };
  } catch { /* tables optional in diagnostics */ }
  res.json({ ok: Object.values(steps).every(x => x.ok), steps, db: counts });
});

// ── GBP — sync ────────────────────────────────────────────────────────────────

router.post("/google/sync", async (req: Request, res: Response) => {
  try {
    const orgId = getOrgId(req);
    store.broadcast({ type: "gbp:sync_started" }, orgId);
    const result = await syncAll(orgId, orgScopedDb(orgId));
    store.broadcast({ type: "gbp:sync_complete", accounts: result.accounts, locations: result.locations, reviews: result.reviews, errors: result.errors.length }, orgId);
    // Nothing synced and Google refused: report the real reason (API not enabled, quota 0, ...).
    const blocking = result.locations === 0 ? result.errors[0] : undefined;
    if (blocking) {
      res.status(blocking.code === "NOT_CONNECTED" || blocking.code === "UNAUTHORIZED" ? 401 : 502)
        .json({ ok: false, error: blocking.message, code: blocking.code, googleStatus: blocking.status, reason: blocking.reason, ...result });
      return;
    }
    res.json({ ok: true, ...result });
  } catch (e) {
    logger.error({ e }, "[GBP] Manual sync failed");
    res.status(500).json({ ok: false, error: "Sync failed" });
  }
});

// ── GBP — performance ────────────────────────────────────────────────────────

router.get("/google/performance", async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  const { locationId } = req.query as { locationId?: string };

  const db = orgScopedDb(orgId);
  const token = await getValidToken(orgId, db).catch(() => null);
  if (!token) {
    res.status(401).json({ ok: false, error: "Google account not connected" });
    return;
  }

  try {
    let locationName = locationId ?? "";
    if (!locationName) {
      const locs = await db.query(
        `SELECT raw_data FROM google_locations WHERE org_id=$1 LIMIT 1`, [orgId]
      );
      locationName = (locs.rows[0]?.raw_data as { name?: string })?.name ?? "";
    }

    if (!locationName) {
      res.json({ ok: true, metrics: [], summary: {} });
      return;
    }

    const metrics = await getPerformance(orgId, locationName, {
      startTime: new Date(Date.now() - 30 * 86400 * 1000).toISOString(),
      endTime: new Date().toISOString(),
    }, db);

    const summary: Record<string, number> = {};
    for (const serie of metrics as Array<{
      dailyMetric?: string;
      timeSeries?: { datedValues?: Array<{ value?: number }> };
    }>) {
      const key = serie.dailyMetric ?? "UNKNOWN";
      summary[key] = (serie.timeSeries?.datedValues ?? []).reduce((s, v) => s + (v.value ?? 0), 0);
    }

    res.json({ ok: true, locationName, metrics, summary });
  } catch (e) {
    logger.error({ e }, "[GBP] performance route failed");
    sendGoogleError(res, e, "Failed to fetch performance data");
  }
});

// ── GBP — post ────────────────────────────────────────────────────────────────

router.post("/google/post", async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  const { locationId, text, callToActionType, callToActionUrl } = req.body as {
    locationId?: string; text?: string; callToActionType?: string; callToActionUrl?: string;
  };

  if (!text?.trim()) {
    res.status(400).json({ ok: false, error: "text is required" });
    return;
  }

  const db = orgScopedDb(orgId);
  let locationName = locationId ?? "";
  if (!locationName) {
    const locs = await db.query(
      `SELECT raw_data FROM google_locations WHERE org_id=$1 LIMIT 1`, [orgId]
    );
    locationName = (locs.rows[0]?.raw_data as { name?: string })?.name ?? "";
  }

  if (!locationName) {
    res.status(400).json({ ok: false, error: "No location found — sync GBP first." });
    return;
  }

  try {
    const result = await publishGBPPost(orgId, locationName, {
      summary: text,
      callToAction: callToActionType && callToActionUrl
        ? { actionType: callToActionType, url: callToActionUrl }
        : undefined,
    }, db);
    store.logActivity({ type: "ai", label: `Post GBP publié : "${text.slice(0, 60)}…"`, targetType: "google_business", orgId,
      userId: (req as any).orgContext?.userId || (req as any).orgContext?.email || null,
      userName: (req as any).orgContext?.name || (req as any).orgContext?.email || null });
    res.json(result);
  } catch (e: any) {
    logger.error({ e }, "[GBP] post failed");
    res.status(500).json({ ok: false, error: e.message ?? "Failed to publish post" });
  }
});

// ── GBP — reply to review ─────────────────────────────────────────────────────

// ── GBP — delete a manually-added review ──────────────────────────────────────
// POST /api/google/reviews — persist a manually analyzed review to DB
router.post("/google/reviews", async (req: Request, res: Response) => {
  const orgId = (req as any).orgId;
  if (!orgId || orgId === "default") { res.status(401).json({ ok: false }); return; }
  try {
    const { author_name, rating, text, sentiment, ai_reply, analyzed_at, source } = req.body || {};
    if (!author_name || rating == null) { res.status(400).json({ ok: false, error: "author_name and rating required" }); return; }
    const reviewId = `manual_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    // google_reviews real schema: reviewer_name, comment, owner_reply, reply_comment
    // We store sentiment + ai_reply in reply_comment (json) and source in reply_updated_at as marker
    // Self-heal: add columns if not exist
    await ensureGoogleReviewColumns();
    await orgScopedDb(orgId).query(`
      INSERT INTO google_reviews
        (id, org_id, review_id, location_id, reviewer_name, rating, comment, create_time, sentiment, ai_reply, source)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (review_id, org_id) DO UPDATE
        SET reviewer_name=EXCLUDED.reviewer_name, rating=EXCLUDED.rating, comment=EXCLUDED.comment,
            sentiment=EXCLUDED.sentiment, ai_reply=EXCLUDED.ai_reply
    `, [reviewId, orgId, reviewId, 'manual', String(author_name).slice(0,200), Number(rating),
        String(text||'').slice(0,5000), analyzed_at || new Date().toISOString(),
        String(sentiment||'').slice(0,50), String(ai_reply||'').slice(0,5000),
        String(source||'manual').slice(0,50)]);
    res.json({ ok: true, reviewId });
  } catch (err: unknown) {
    logger.error({ err }, "[google/reviews POST] failed");
    res.status(500).json({ ok: false });
  }
});

router.delete("/google/reviews/:id", async (req: Request, res: Response) => {
  const { id } = req.params;
  const orgId = (req as Request & { orgId?: string }).orgId;
  if (!id) { res.status(400).json({ ok: false, error: "id required" }); return; }
  try {
    const r = await orgScopedDb(orgId ?? "").query(
      `DELETE FROM google_reviews WHERE org_id=$1 AND (id::text=$2 OR review_id=$2)`,
      [orgId, id]
    );
    if ((r.rowCount ?? 0) === 0) {
      res.status(404).json({ ok: false, error: "Review not found" });
    } else {
      res.json({ ok: true, deleted: id });
    }
  } catch {
    res.status(500).json({ ok: false, error: "Failed to delete review" });
  }
});

router.post("/google/reply", async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  const { reviewId, locationId, comment, useAI } = req.body as {
    reviewId?: string; locationId?: string; comment?: string; useAI?: boolean;
  };

  if (!reviewId) {
    res.status(400).json({ ok: false, error: "reviewId is required" });
    return;
  }

  const client = orgScopedDb(orgId);
  try {
    let finalComment = comment ?? "";

    if (useAI || !finalComment) {
      const rev = await client.query(
        `SELECT reviewer_name, rating, comment FROM google_reviews
         WHERE review_id=$1 AND org_id=$2 LIMIT 1`,
        [reviewId, orgId]
      );
      if (rev.rows.length > 0) {
        const row = rev.rows[0] as { reviewer_name: string; rating: number; comment: string };
        finalComment = await generateAIReply(row.reviewer_name, row.rating, row.comment);
      }
    }

    if (!finalComment) {
      res.status(400).json({ ok: false, error: "comment is required" });
      return;
    }

    let locationName = locationId ?? "";
    if (!locationName) {
      const locs = await client.query(
        `SELECT raw_data FROM google_locations WHERE org_id=$1 LIMIT 1`, [orgId]
      );
      locationName = (locs.rows[0]?.raw_data as { name?: string })?.name ?? "";
    }

    if (!locationName) {
      res.status(400).json({ ok: false, error: "No location found" });
      return;
    }

    await replyToReview(orgId, locationName, reviewId, finalComment, client);

    await client.query(
      `UPDATE google_reviews SET reply_comment=$1, reply_updated_at=now()
       WHERE review_id=$2 AND org_id=$3`,
      [finalComment, reviewId, orgId]
    );
    store.logActivity({ type: "team", label: `Réponse GBP publiée — avis ${reviewId}`, targetType: "google_business", orgId,
      userId: (req as any).orgContext?.userId || (req as any).orgContext?.email || null,
      userName: (req as any).orgContext?.name || (req as any).orgContext?.email || null });
    res.json({ ok: true, reply: finalComment });
  } catch (e: any) {
    logger.error({ e }, "[GBP] reply failed");
    res.status(500).json({ ok: false, error: e.message ?? "Failed to reply" });
  }
});

router.post("/google/ai-reply-preview", async (req: Request, res: Response) => {
  const { reviewId } = req.body as { reviewId?: string };
  if (!reviewId) {
    res.status(400).json({ ok: false, error: "reviewId required" });
    return;
  }
  const rev = await orgScopedDb(getOrgId(req)).query(
    `SELECT reviewer_name, rating, comment FROM google_reviews
     WHERE review_id=$1 AND org_id=$2 LIMIT 1`,
    [reviewId, getOrgId(req)]
  );
  if (rev.rows.length === 0) {
    res.status(404).json({ ok: false, error: "Review not found" });
    return;
  }
  const row = rev.rows[0] as { reviewer_name: string; rating: number; comment: string };
  const reply = await generateAIReply(row.reviewer_name, row.rating, row.comment);
  res.json({ ok: true, reply });
});

// Alias: POST /google/posts (plural) — same handler as /google/post
router.post("/google/posts", async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  const { locationId, text, callToActionType, callToActionUrl, content, summary } = req.body as {
    locationId?: string; text?: string; content?: string; summary?: string;
    callToActionType?: string; callToActionUrl?: string;
  };
  const postText = text || content || summary || "";
  if (!postText.trim()) {
    res.status(400).json({ ok: false, error: "text is required" });
    return;
  }
  const db = orgScopedDb(orgId);
  let locationName = locationId ?? "";
  if (!locationName) {
    const locs = await db.query(
      `SELECT raw_data FROM google_locations WHERE org_id=$1 LIMIT 1`, [orgId]
    );
    locationName = (locs.rows[0]?.raw_data as { name?: string })?.name ?? "";
  }
  if (!locationName) {
    res.status(400).json({ ok: false, error: "No GBP location found — sync GBP first." });
    return;
  }
  try {
    const result = await publishGBPPost(orgId, locationName, {
      summary: postText,
      callToAction: callToActionType && callToActionUrl
        ? { actionType: callToActionType, url: callToActionUrl }
        : undefined,
    }, db);
    store.logActivity({ type: "ai", label: `Post GBP : "${postText.slice(0, 60)}"`, targetType: "google_business", orgId,
      userId: (req as any).orgContext?.userId || (req as any).orgContext?.email || null,
      userName: (req as any).orgContext?.name || (req as any).orgContext?.email || null });
    res.json(result);
  } catch (e: any) {
    logger.error({ e }, "[GBP] posts alias failed");
    res.status(500).json({ ok: false, error: e.message ?? "Failed to publish post" });
  }
});

export default router;
