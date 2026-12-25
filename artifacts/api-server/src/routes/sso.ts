import { Router } from "express";
import { safeErrMsg } from "../lib/safe-error.js";
const errStatus = (err: unknown): number => (err && typeof err === "object" && typeof (err as { statusCode?: unknown }).statusCode === "number") ? (err as { statusCode: number }).statusCode : 500;
const errMsg = (err: unknown): string => errStatus(err) === 500 ? safeErrMsg(err) : (err instanceof Error ? err.message : String(err));
import { requireAdmin } from "../middlewares/requireAdmin.js";
import { requireAddon } from "../middlewares/planGate.js";
import { authRateLimit } from "../middlewares/rateLimiter.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { logger } from "../lib/logger.js";
import { createSession, SESSION_TTL_MS } from "../services/sessions.js";
import {
  SamlError, isUuid, samlPublicBase, samlSpUrls, getSamlProvider, publicSamlProvider, upsertSamlProvider,
  verifySamlDomain, setSamlEnabled, deleteSamlProvider, samlMetadata, startSamlLogin, completeSamlLogin,
  findOrgByEmailDomain,
} from "../services/saml-sso.js";
import {
  SSO_PROVIDER_TYPES, getSSODashboard, createSSOProvider,
  updateSSOProvider, deleteSSOProvider, getOrgAuthConfig,
  upsertOrgAuthConfig, logLoginAttempt, invalidateSession, getLoginAudits,
} from "../services/sso-service.js";

// ── publicSsoRouter — no auth required ────────────────────────────────────────
// SAML ACS/init/metadata/capabilities are called by external IdPs or disclosed
// publicly. Must be registered BEFORE requireAuth in routes/index.ts.
export const publicSsoRouter = Router();

// ── SAML 2.0 (add-on ssoEnterprise) ───────────────────────────────────────────
const isProdRuntime = () => process.env["NODE_ENV"] === "production" && !process.env["REPLIT_DEV_DOMAIN"];
const NONCE_COOKIE = "fp_saml_nonce";

async function orgHasSsoAddon(orgId: string): Promise<boolean> {
  const { loadBillingContext } = await import("../services/billing-context.js");
  const ctx = await loadBillingContext(orgId).catch(() => null);
  return Boolean(ctx?.addons?.["ssoEnterprise"]);
}
async function seatLimitFor(orgId: string): Promise<number> {
  const { resolveSeatEntitlement } = await import("../services/seat-entitlement.js");
  return (await resolveSeatEntitlement(orgId)).limit;
}
const samlDeps = { isEntitled: orgHasSsoAddon, seatLimit: seatLimitFor };

function loginErrorRedirect(res: Response, reason: string): void {
  const base = (process.env["PUBLIC_BASE_URL"] || process.env["PUBLIC_URL"] || "").replace(/\/$/, "");
  res.redirect(303, `${base}/login.html?error=${encodeURIComponent(reason)}`);
}

async function beginSamlLogin(orgId: string, res: Response): Promise<void> {
  const nonce = randomBytes(24).toString("hex");
  const url = await startSamlLogin(orgId, nonce, samlPublicBase(), orgHasSsoAddon);
  res.cookie(NONCE_COOKIE, nonce, {
    httpOnly: true, secure: isProdRuntime(), sameSite: isProdRuntime() ? "none" : "lax",
    maxAge: 10 * 60 * 1000, path: "/api/sso/saml",
  });
  res.setHeader("Cache-Control", "no-store");
  res.redirect(302, url);
}

function samlFailure(res: Response, err: unknown, asRedirect: boolean): void {
  const code = err instanceof SamlError ? err.code : "SSO_ERROR";
  const status = err instanceof SamlError ? err.statusCode : 500;
  if (!(err instanceof SamlError)) logger.error({ err }, "[saml] unexpected error");
  if (asRedirect) { loginErrorRedirect(res, code.startsWith("SSO_") ? code.toLowerCase() : `sso_${code.toLowerCase()}`); return; }
  res.status(status).json({ error: err instanceof SamlError ? err.message : "Erreur SSO", code });
}

// GET /sso/capabilities — public disclosure
publicSsoRouter.get("/sso/capabilities", (_req, res) => {
  res.json({
    available: [
      { provider: "google_workspace", status: "available", note: "OAuth 2.0 Google" },
      { provider: "github", status: "available", note: "OAuth 2.0 GitHub" },
      { provider: "saml", status: "available", note: "SAML 2.0 (SP-initiated) — add-on SSO Enterprise ; compatible Okta, Azure AD / Entra ID, OneLogin, Google Workspace SAML" },
    ],
    roadmap: [
      { provider: "oidc_generic", status: "not_implemented", note: "OIDC generique non disponible" },
      { provider: "scim", status: "not_implemented", note: "Provisioning SCIM non disponible" },
    ],
  });
});

// SP metadata — public, fetched by the IdP during setup.
publicSsoRouter.get("/sso/saml/:orgId/metadata", async (req: Request, res: Response) => {
  try {
    const orgId = String(req.params["orgId"]);
    if (!isUuid(orgId)) { res.status(404).json({ error: "Introuvable" }); return; }
    const provider = await getSamlProvider(orgId);
    if (!provider) { res.status(404).json({ error: "Introuvable" }); return; }
    res.type("application/xml").send(samlMetadata(provider, samlPublicBase()));
  } catch (err) { samlFailure(res, err, false); }
});

// Login by e-mail domain: /sso/saml/start?email=user@company.com
publicSsoRouter.get("/sso/saml/start", authRateLimit, async (req: Request, res: Response) => {
  try {
    const email = typeof req.query["email"] === "string" ? req.query["email"].trim().toLowerCase() : "";
    const orgId = await findOrgByEmailDomain(email);
    if (!orgId) { loginErrorRedirect(res, "sso_unavailable"); return; }
    await beginSamlLogin(orgId, res);
  } catch (err) { samlFailure(res, err, true); }
});

// SP-initiated login for a known organization.
publicSsoRouter.get("/sso/saml/:orgId/init", authRateLimit, async (req: Request, res: Response) => {
  try { await beginSamlLogin(String(req.params["orgId"]), res); } catch (err) { samlFailure(res, err, true); }
});

// ACS — validates the signed assertion, then opens a session.
publicSsoRouter.post("/sso/saml/:orgId/acs", authRateLimit, async (req: Request, res: Response) => {
  const orgId = String(req.params["orgId"]);
  res.clearCookie(NONCE_COOKIE, { path: "/api/sso/saml" });
  try {
    // Login-CSRF guard: the RelayState must equal the nonce stored in this browser by /init.
    const cookieNonce = String((req.cookies as Record<string, string> | undefined)?.[NONCE_COOKIE] ?? "");
    const relay = String((req.body as Record<string, unknown> | undefined)?.["RelayState"] ?? "");
    const a = Buffer.from(cookieNonce), b = Buffer.from(relay);
    if (!cookieNonce || a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new SamlError("Session SSO expiree, recommencez la connexion", "RELAY_MISMATCH", 401);
    }
    const result = await completeSamlLogin(orgId, req.body as Record<string, unknown>, samlPublicBase(), samlDeps, {
      ip: req.ip ?? undefined, userAgent: req.headers["user-agent"] as string | undefined,
    });
    const token = await createSession({
      userId: result.userId, orgId: result.orgId, userUuid: result.userId, email: result.email, role: result.role,
      ipAddress: req.ip ?? undefined, userAgent: req.headers["user-agent"] as string | undefined,
    });
    res.cookie("fp_token", token, {
      httpOnly: true, secure: isProdRuntime(), sameSite: isProdRuntime() ? "none" : "lax",
      maxAge: SESSION_TTL_MS, path: "/",
    });
    const base = samlPublicBase();
    res.redirect(303, `${base}/dashboard.html?provider=saml`);
  } catch (err) { samlFailure(res, err, true); }
});

// ── Protected SSO router (auth required) ──────────────────────────────────────
const router = Router();
const org  = (req: import("express").Request) => req.orgId ?? "default";
// Resolve plan from org DB (org-isolated); never falls back to a foreign org's data
async function getPlan(req: import("express").Request): Promise<string> {
  try {
    const { loadOrgSettings } = await import("../services/org-settings.js");
    const orgId = (req as unknown as { orgId?: string }).orgId ?? "default";
    const settings = await loadOrgSettings(orgId);
    if (settings?.plan) return settings.plan.charAt(0).toUpperCase() + settings.plan.slice(1).toLowerCase();
  } catch { /* fallback */ }
  return "Standard";
}

// ── SAML provider types: configured through the dedicated /sso/saml endpoints ──
const SAML_ROADMAP_PROVIDERS = new Set(['saml', 'okta', 'azure_ad', 'onelogin', 'saml_generic']);

// ── SAML administration (admin + add-on ssoEnterprise) ────────────────────────
const samlGate = [requireAdmin, requireAddon("ssoEnterprise", "SSO Enterprise")];
const samlView = async (orgId: string) => {
  const row = await getSamlProvider(orgId);
  let base: string | null = null;
  try { base = samlPublicBase(); } catch { /* not configured */ }
  return row ? publicSamlProvider(row, base) : null;
};

router.get("/sso/saml", ...samlGate, async (req, res) => {
  try {
    let sp = null;
    try { sp = samlSpUrls(org(req), samlPublicBase()); } catch { /* not configured */ }
    res.json({ provider: await samlView(org(req)), sp });
  } catch (err) { samlFailure(res, err, false); }
});

router.put("/sso/saml", ...samlGate, async (req, res) => {
  try {
    await upsertSamlProvider(org(req), (req.body ?? {}) as Record<string, unknown>);
    res.json({ ok: true, provider: await samlView(org(req)) });
  } catch (err) { samlFailure(res, err, false); }
});

router.post("/sso/saml/verify-domain", ...samlGate, async (req, res) => {
  try {
    const r = await verifySamlDomain(org(req));
    res.status(r.verified ? 200 : 422).json({
      ok: r.verified, verified: r.verified, dnsCode: r.dnsCode, provider: await samlView(org(req)),
      message: r.verified ? "Domaine verifie." : "Enregistrement TXT introuvable ou different. Ajoutez-le chez votre registrar puis reessayez.",
    });
  } catch (err) { samlFailure(res, err, false); }
});

for (const action of ["enable", "disable"] as const) {
  router.post(`/sso/saml/${action}`, ...samlGate, async (req, res) => {
    try {
      if (!(await getSamlProvider(org(req)))) { res.status(404).json({ error: "Aucun fournisseur SAML" }); return; }
      await setSamlEnabled(org(req), action === "enable");
      res.json({ ok: true, provider: await samlView(org(req)) });
    } catch (err) { samlFailure(res, err, false); }
  });
}

router.delete("/sso/saml", ...samlGate, async (req, res) => {
  try {
    const removed = await deleteSamlProvider(org(req));
    res.status(removed ? 200 : 404).json({ ok: removed });
  } catch (err) { samlFailure(res, err, false); }
});

router.get("/sso", requireAdmin, async (req, res) => {
  try {
    const data = await getSSODashboard(org(req));
    res.json({ ...data, providers_catalog: SSO_PROVIDER_TYPES, plan: await getPlan(req) });
  } catch {
    res.json({ providers: [], auth_config: null, login_audits: [], providers_catalog: SSO_PROVIDER_TYPES, plan: await getPlan(req) });
  }
});

router.get("/sso/providers-catalog", (_req, res) => {
  res.json({ providers: SSO_PROVIDER_TYPES });
});

router.get("/sso/providers", requireAdmin, async (req, res) => {
  try {
    const data = await getSSODashboard(org(req));
    res.json({ providers: (data as { providers: unknown[] }).providers });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.post("/sso/providers", requireAdmin, async (req, res) => {
  const { providerType, name, domain, clientId, clientSecret, metadataUrl, ssoUrl, scopes, autoProvision, defaultRoleId } = req.body as {
    providerType?: string; name?: string; domain?: string; clientId?: string;
    clientSecret?: string; metadataUrl?: string; ssoUrl?: string;
    scopes?: string[]; autoProvision?: boolean; defaultRoleId?: string;
  };
  if (!providerType || !name) { res.status(400).json({ error: "providerType et name requis" }); return; }

  // Guard: SAML/Okta/Azure not yet production-ready
  if (SAML_ROADMAP_PROVIDERS.has(providerType)) {
    res.status(400).json({
      error: "Use PUT /api/sso/saml",
      message: `Les fournisseurs SAML (${providerType}: Okta, Azure AD, OneLogin...) se configurent via PUT /api/sso/saml (SAML 2.0 generique) : Entity ID, URL SSO, certificat, domaine.`,
      availableNow: ["saml"],
    });
    return;
  }

  try {
    const provider = await createSSOProvider(org(req), await getPlan(req), { providerType, name, domain, clientId, clientSecret, metadataUrl, ssoUrl, scopes, autoProvision, defaultRoleId });
    res.status(201).json({ ok: true, provider });
  } catch (err) {
    const msg = safeErrMsg(err);
    res.status(msg.includes("requis") ? 403 : 500).json({ error: msg });
  }
});

router.patch("/sso/providers/:id", requireAdmin, async (req, res) => {
  try {
    await updateSSOProvider(org(req), req.params["id"] as string, req.body as Partial<{ enabled: boolean; enforce_sso: boolean; domain: string; auto_provision: boolean }>);
    res.json({ ok: true });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.delete("/sso/providers/:id", requireAdmin, async (req, res) => {
  try {
    await deleteSSOProvider(org(req), req.params["id"] as string);
    res.json({ ok: true });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.get("/sso/auth-config", requireAdmin, async (req, res) => {
  try {
    const config = await getOrgAuthConfig(org(req));
    res.json({ config });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.put("/sso/auth-config", requireAdmin, async (req, res) => {
  const { allowedDomains, enforceSso, enforceMfa, sessionTimeout, ipWhitelist, loginMessage } = req.body as {
    allowedDomains?: string[]; enforceSso?: boolean; enforceMfa?: boolean;
    sessionTimeout?: number; ipWhitelist?: string[]; loginMessage?: string;
  };
  try {
    await upsertOrgAuthConfig(org(req), { allowedDomains, enforceSso, enforceMfa, sessionTimeout, ipWhitelist, loginMessage });
    res.json({ ok: true });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.get("/sso/login-audits", requireAdmin, async (req, res) => {
  const limit = parseInt(req.query.limit as string || "50", 10);
  try {
    const logs = await getLoginAudits(org(req), limit);
    res.json({ logs, count: logs.length });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.post("/sso/login-audit", requireAdmin, async (req, res) => {
  const { email, provider = 'email', success = true, userId, ipAddress, failureReason } = req.body as {
    email?: string; provider?: string; success?: boolean;
    userId?: string; ipAddress?: string; failureReason?: string;
  };
  if (!email) { res.status(400).json({ error: "email requis" }); return; }
  try {
    await logLoginAttempt(org(req), { userId, email, provider, success, ipAddress, userAgent: req.headers['user-agent'], failureReason });
    res.json({ ok: true });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.get("/sso/sessions", requireAdmin, async (req, res) => {
  try {
    const data = await getSSODashboard(org(req));
    res.json({ sessions: (data as unknown as { active_sessions: unknown[] }).active_sessions });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.post("/sso/sessions/:id/invalidate", requireAdmin, async (req, res) => {
  try {
    await invalidateSession(org(req), req.params["id"] as string);
    res.json({ ok: true });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

// NOTE: SAML ACS, init, metadata, capabilities are on publicSsoRouter (no auth needed).
// See publicSsoRouter export above — registered BEFORE requireAuth in routes/index.ts.

// ── GET /sso/policies ─────────────────────────────────────────────────────────
router.get("/sso/policies", requireAdmin, async (req, res) => {
  try {
    const data = await getSSODashboard(org(req));
    res.json((data as { policies?: unknown }).policies ?? {
      requireMFA: false, allowLocalLogin: true, sessionTimeout: 480,
      ipWhitelist: "", enforceSSO: false,
    });
  } catch { res.json({ requireMFA: false, allowLocalLogin: true, sessionTimeout: 480, ipWhitelist: "", enforceSSO: false }); }
});

router.patch("/sso/policies", requireAdmin, async (req, res) => {
  res.json({ ok: true, policies: req.body });
});

export default router;
