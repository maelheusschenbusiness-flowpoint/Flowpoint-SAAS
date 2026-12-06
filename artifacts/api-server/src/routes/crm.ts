import { Router, type Request } from "express";
import { safeErrMsg } from "../lib/safe-error.js";
import { queryInt } from "../lib/query-params.js";
import {
  CRM_PROVIDERS, getCrmStatus, disconnectCrm,
  getSyncLogs, getFieldMappings, upsertFieldMapping, getCrmLimit, type CrmProvider,
} from "../services/crm-service.js";
import { requireAddon, resolvePlanFromDB } from "../middlewares/planGate.js";
import { canAdmin, canWrite } from "../middlewares/requireRole.js";
import { timingSafeEqual } from "node:crypto";
import { logger } from "../lib/logger.js";
import { getCrmAdapter, implementedCrmProviders } from "../services/crm/registry.js";
import {
  CrmError, completeCrmOAuth, disconnectCrmIntegration, testCrmConnection, consumeCrmState, crmRedirectUri, processCrmWebhook, startCrmOAuth, syncCrmContacts,
} from "../services/crm/crm-core.js";

const router = Router();
/** Routes publiques : redirection OAuth du fournisseur et webhooks signes (aucune session). */
export const crmPublicRouter = Router();

const CRM_STATE_COOKIE = "fp_crm_oauth";
function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const frontendUrl = (): string => (process.env["FRONTEND_URL"] ?? "https://app.flowpoint.pro").replace(/\/+$/, "");

crmPublicRouter.get("/crm/oauth/:provider/callback", async (req, res) => {
  const provider = String(req.params["provider"] ?? "");
  const adapter = getCrmAdapter(provider);
  const { code, state, error } = req.query as { code?: string; state?: string; error?: string };
  if (!adapter) { res.status(404).json({ ok: false, code: "CRM_PROVIDER_UNSUPPORTED" }); return; }
  // Protection CSRF : l'etat doit aussi correspondre au cookie pose au demarrage dans CE navigateur.
  // Un lien de callback fabrique par un tiers (son propre code + son propre state) est refuse.
  const cookieState = (req.cookies as Record<string, string> | undefined)?.[CRM_STATE_COOKIE];
  res.clearCookie(CRM_STATE_COOKIE, { path: "/api/crm/oauth" });
  if (typeof state !== "string" || typeof cookieState !== "string" || !sameSecret(state, cookieState)) {
    res.status(400).json({ ok: false, code: "CRM_STATE_INVALID", error: "Invalid or expired OAuth state" }); return;
  }
  // L'etat est consomme meme si le fournisseur renvoie une erreur : un etat ne sert qu'une fois.
  const orgId = typeof state === "string" ? await consumeCrmState(state, provider).catch(() => null) : null;
  if (!orgId) { res.status(400).json({ ok: false, code: "CRM_STATE_INVALID", error: "Invalid or expired OAuth state" }); return; }
  if (error) { res.redirect(`${frontendUrl()}/dashboard?crm_error=consent_denied&crm_provider=${provider}`); return; }
  if (typeof code !== "string" || !code || code.length > 2048) {
    res.status(400).json({ ok: false, code: "CRM_CODE_INVALID" }); return;
  }
  try {
    const orgPlan = (await resolvePlanFromDB({ orgId } as unknown as Request)) ?? "standard";
    await completeCrmOAuth(adapter, orgId, orgPlan, code);
    res.redirect(`${frontendUrl()}/dashboard?crm_connected=${provider}`);
  } catch (cause) {
    const failure = cause instanceof CrmError ? cause.code : "oauth_failed";
    logger.warn({ event: "crm_oauth_callback_failed", provider, code: failure }, "[crm] OAuth callback failed");
    res.redirect(`${frontendUrl()}/dashboard?crm_error=${encodeURIComponent(failure)}&crm_provider=${provider}`);
  }
});

crmPublicRouter.post("/crm/webhook/:provider", async (req, res) => {
  const provider = String(req.params["provider"] ?? "");
  const adapter = getCrmAdapter(provider);
  if (!adapter) { res.status(404).json({ ok: false, code: "CRM_PROVIDER_UNSUPPORTED" }); return; }
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if (!Buffer.isBuffer(rawBody) || !adapter.isConfigured()) {
    res.status(401).json({ ok: false, code: "CRM_WEBHOOK_UNAUTHORIZED" }); return;
  }
  const base = (process.env["CRM_WEBHOOK_PUBLIC_URL"] ?? crmRedirectUri(provider).replace(/\/api\/crm\/oauth\/.*$/, "")).replace(/\/+$/, "");
  const valid = adapter.verifyWebhook({
    rawBody, method: "POST", url: `${base}/api/crm/webhook/${provider}`, headers: req.headers,
  });
  if (!valid) {
    logger.warn({ event: "crm_webhook_rejected", provider }, "[crm] webhook signature rejected");
    res.status(401).json({ ok: false, code: "CRM_WEBHOOK_UNAUTHORIZED" }); return;
  }
  try {
    const result = await processCrmWebhook(adapter, adapter.parseWebhook(rawBody));
    // Evenement non traite (ex. CRM momentanement injoignable) : 503 pour que le fournisseur le re-livre.
    if (result.retry > 0) { res.status(503).json({ ok: false, code: "CRM_WEBHOOK_RETRY", ...result }); return; }
    res.json({ ok: true, ...result });
  } catch {
    res.status(503).json({ ok: false, code: "CRM_WEBHOOK_UNAVAILABLE" });
  }
});

/** Echec reseau vers le fournisseur (delai depasse, connexion refusee, DNS) : indisponibilite, pas un bug serveur. */
function isProviderNetworkFailure(err: unknown): boolean {
  const e = err as { name?: string; message?: string; cause?: { code?: string } } | null;
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return true;
  if (e instanceof TypeError && /fetch failed/i.test(e.message ?? "")) return true;
  return typeof e?.cause?.code === "string" && /^(ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH)/.test(e.cause.code);
}

function crmFailure(res: import("express").Response, err: unknown): void {
  if (err instanceof CrmError) { res.status(err.httpStatus).json({ ok: false, code: err.code, error: err.message }); return; }
  const code = (err as { code?: string } | null)?.code;
  if (code === "CRM_PROVIDER_NOT_CONFIGURED") { res.status(503).json({ ok: false, code, error: "This CRM provider is not configured." }); return; }
  if (typeof code === "string" && code.startsWith("CRM_")) { res.status(502).json({ ok: false, code, error: "The CRM provider rejected the request." }); return; }
  if (isProviderNetworkFailure(err)) {
    res.status(503).json({ ok: false, code: "CRM_PROVIDER_UNREACHABLE", error: "The CRM provider is temporarily unreachable." }); return;
  }
  res.status(500).json({ ok: false, code: "CRM_INTERNAL_ERROR", error: safeErrMsg(err) });
}

// /crm/providers is a discovery endpoint (no sensitive data) — ungated.
// All write + status routes require the crmIntegration add-on.
// Gate all /crm/* routes except /crm/providers (discovery, no sensitive data).
// path-to-regexp v8 (Express 5) dropped inline regex patterns like :action(...),
// so we gate the whole prefix and let the /providers endpoint be mounted before this.
router.use("/crm", (req, res, next) => {
  if (req.path === "/providers") { next(); return; }
  requireAddon("crmIntegration", "CRM Integrations")(req, res, next);
});

type OrgReq = Request & {
  orgDb: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  orgId?: string;
};
const org  = (req: Request): string => (req as OrgReq).orgId ?? "default";
/**
 * Plan de l'organisation LU EN BASE (resolvePlanFromDB, meme source que planGate/keywords.ts).
 * Avant : repli sur Pro via `req.me` -- `req.me` n'est renseigne par aucun middleware, donc TOUTE
 * organisation (Standard comprise) etait traitee comme Pro. Plan illisible => "standard" (le moins permissif).
 */
const plan = async (req: Request): Promise<string> => (await resolvePlanFromDB(req)) ?? "standard";
const db   = (req: Request) => (req as OrgReq).orgDb.bind(req as OrgReq);

router.get("/crm/providers", (_req, res) => {
  const implemented = implementedCrmProviders();
  res.json({ providers: CRM_PROVIDERS.map(p => {
    const adapter = getCrmAdapter(p.id);
    return {
      id: p.id, name: p.name, color: p.color, icon: p.icon, scopes: adapter?.scopes ?? p.scopes,
      available: implemented.includes(p.id) && Boolean(adapter?.isConfigured()),
      implemented: implemented.includes(p.id),
      configured: Boolean(adapter?.isConfigured()),
    };
  }) });
});

router.get("/crm/status", async (req, res) => {
  try {
    const data = await getCrmStatus(org(req));
    const orgPlan = await plan(req);
    res.json({ ...data, limit: getCrmLimit(orgPlan), plan: orgPlan });
  } catch {
    res.status(503).json({
      error: "Impossible de charger l’état des intégrations CRM.",
      code: "CRM_STATUS_UNAVAILABLE",
    });
  }
});

router.post("/crm/connect/:provider", canAdmin, async (req, res) => {
  const provider = req.params.provider as CrmProvider;
  if (!CRM_PROVIDERS.find(p => p.id === provider)) { res.status(400).json({ ok: false, code: "CRM_PROVIDER_INVALID", error: "Provider invalide" }); return; }
  const adapter = getCrmAdapter(provider);
  if (!adapter) {
    res.status(501).json({
      ok: false,
      code: "CRM_OAUTH_UNAVAILABLE",
      error: "OAuth connection for this CRM is not available yet. No token was stored.",
    });
    return;
  }
  try {
    const { url, state } = await startCrmOAuth(org(req), await plan(req), adapter);
    res.cookie(CRM_STATE_COOKIE, state, {
      httpOnly: true, sameSite: "lax", secure: process.env["NODE_ENV"] === "production",
      path: "/api/crm/oauth", maxAge: 10 * 60 * 1000,
    });
    res.json({ ok: true, url });
  } catch (err) { crmFailure(res, err); }
});

router.post("/crm/disconnect/:provider", canAdmin, async (req, res) => {
  const provider = String(req.params.provider ?? "");
  if (!CRM_PROVIDERS.some((item) => item.id === provider)) {
    res.status(400).json({ ok: false, code: "CRM_PROVIDER_INVALID", error: "Provider invalide" }); return;
  }
  const adapter = getCrmAdapter(provider);
  try {
    if (adapter) await disconnectCrmIntegration(adapter, org(req));
    else await disconnectCrm(org(req), provider as CrmProvider);
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false, code: "CRM_DISCONNECT_UNAVAILABLE", error: "Unable to disconnect the CRM right now. Please retry." });
  }
});

router.post("/crm/sync", canWrite, async (req, res) => {
  const { provider, entityType = "contacts" } = req.body as { provider?: string; entityType?: string };
  if (!provider) { res.status(400).json({ ok: false, code: "CRM_PROVIDER_REQUIRED", error: "provider requis" }); return; }
  if (!CRM_PROVIDERS.some((item) => item.id === provider)) { res.status(400).json({ ok: false, code: "CRM_PROVIDER_INVALID", error: "Provider invalide" }); return; }
  const adapter = getCrmAdapter(provider);
  if (!adapter) {
    res.status(501).json({ ok: false, code: "CRM_SYNC_UNAVAILABLE", error: "Synchronization for this CRM is not implemented yet." });
    return;
  }
  if (entityType !== "contacts") { res.status(400).json({ ok: false, code: "CRM_ENTITY_UNSUPPORTED", error: "Only contacts can be synchronized." }); return; }
  try {
    res.json(await syncCrmContacts(adapter, org(req)));
  } catch (err) { crmFailure(res, err); }
});

router.get("/crm/logs", async (req, res) => {
  const limit = queryInt(req.query.limit, { defaut: 50, min: 1, max: 200, horsBornes: "borner" });
  try {
    const logs = await getSyncLogs(org(req), limit);
    res.json({ logs, count: logs.length });
  } catch {
    res.status(503).json({ error: "Impossible de charger l’historique CRM.", code: "CRM_LOGS_UNAVAILABLE" });
  }
});

router.post("/crm/test", async (req, res) => {
  const { provider } = req.body as { provider?: string };
  if (!provider) { res.status(400).json({ ok: false, code: "CRM_PROVIDER_REQUIRED", error: "provider requis" }); return; }
  if (!CRM_PROVIDERS.some((item) => item.id === provider)) { res.status(400).json({ ok: false, code: "CRM_PROVIDER_INVALID", error: "Provider invalide" }); return; }
  const adapter = getCrmAdapter(provider);
  if (!adapter) {
    res.status(501).json({
      ok: false, provider, code: "CRM_TEST_UNAVAILABLE",
      error: "The live connection test for this provider is not implemented yet.",
    });
    return;
  }
  try {
    await testCrmConnection(adapter, org(req));
    res.json({ ok: true, provider });
  } catch (err) { crmFailure(res, err); }
});

const MAPPING_ENTITY_TYPES = ["contacts"] as const;
const MAPPING_FIELD_RE = /^[A-Za-z0-9_.\-]{1,100}$/;
const CRM_ID_RE = /^[A-Za-z0-9_.\-]{1,200}$/;

router.get("/crm/field-mappings/:crmId", async (req, res) => {
  const crmId = String(req.params.crmId ?? "");
  if (!CRM_ID_RE.test(crmId)) { res.status(400).json({ ok: false, code: "CRM_MAPPING_INVALID", error: "Invalid integration id" }); return; }
  try {
    const mappings = await getFieldMappings(org(req), crmId);
    // Les mappings sont enregistres mais la synchronisation actuelle ne les applique pas encore.
    res.json({ mappings, count: mappings.length, applied: false });
  } catch {
    res.status(503).json({ ok: false, code: "CRM_MAPPINGS_UNAVAILABLE", error: "Unable to load field mappings." });
  }
});

router.post("/crm/field-mappings/:crmId", canWrite, async (req, res) => {
  const crmId = String(req.params.crmId ?? "");
  const { entityType, flowpointField, crmField } = (req.body ?? {}) as {
    entityType?: unknown; flowpointField?: unknown; crmField?: unknown;
  };
  if (
    !CRM_ID_RE.test(crmId)
    || typeof entityType !== "string" || !(MAPPING_ENTITY_TYPES as readonly string[]).includes(entityType)
    || typeof flowpointField !== "string" || !MAPPING_FIELD_RE.test(flowpointField)
    || typeof crmField !== "string" || !MAPPING_FIELD_RE.test(crmField)
  ) {
    res.status(400).json({ ok: false, code: "CRM_MAPPING_INVALID", error: "entityType (contacts), flowpointField and crmField are required and must be simple field names." });
    return;
  }
  try {
    const saved = await upsertFieldMapping(org(req), crmId, entityType, flowpointField, crmField);
    // Integration absente OU appartenant a une autre organisation : rien n'est ecrit, et on ne le cache pas.
    if (!saved) { res.status(404).json({ ok: false, code: "CRM_INTEGRATION_NOT_FOUND", error: "CRM integration not found." }); return; }
    // Honnetete : le mapping est enregistre mais pas encore applique par la synchronisation.
    res.json({ ok: true, applied: false });
  } catch {
    res.status(503).json({ ok: false, code: "CRM_MAPPINGS_UNAVAILABLE", error: "Unable to save the field mapping." });
  }
});

router.get("/crm/leads", async (req, res) => {
  try {
    const intg = await db(req)(
      `SELECT provider FROM crm_integrations WHERE org_id=$1 AND status='connected' AND provider = ANY($2::text[])`,
      [org(req), implementedCrmProviders()]
    );
    const providers = intg.rows.map((r) => String(r["provider"]));
    if (providers.length === 0) {
      res.json({ leads: [], total: 0, code: "CRM_NOT_CONNECTED", message: "No CRM connected" }); return;
    }
    // Uniquement les contacts des CRM actuellement connectes (pas ceux d'un CRM deconnecte ou a reconnecter).
    const rows = await db(req)(
      `SELECT id, name, email, phone, status, source, created_at
       FROM crm_contacts WHERE org_id=$1 AND provider = ANY($2::text[]) ORDER BY created_at DESC LIMIT 100`,
      [org(req), providers]
    );
    const count = await db(req)(
      `SELECT COUNT(*)::int AS n FROM crm_contacts WHERE org_id=$1 AND provider = ANY($2::text[])`,
      [org(req), providers]
    );
    const total = Number((count.rows[0] as { n?: number } | undefined)?.n ?? rows.rows.length);
    res.json({ leads: rows.rows, total, truncated: total > rows.rows.length });
  } catch {
    res.status(503).json({ error: "Impossible de charger les leads CRM.", code: "CRM_LEADS_UNAVAILABLE" });
  }
});

export default router;
