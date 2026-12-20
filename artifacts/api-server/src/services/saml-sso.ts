/**
 * SAML 2.0 Service Provider (add-on ssoEnterprise).
 *
 * Perimetre : connexion initiee par FlowPoint (SP-initiated, binding Redirect -> POST),
 * un fournisseur SAML par organisation, provisioning optionnel des nouveaux membres.
 * La verification XML/signature est deleguee a @node-saml/node-saml (maintenue) ; ce module
 * ne fait jamais confiance a un en-tete ou a un champ non signe.
 *
 * Regles de securite appliquees :
 *  - l'assertion doit etre signee par le certificat IdP configure (wantAssertionsSigned) ;
 *  - InResponseTo obligatoire et consomme une seule fois (cache en base) -> pas de rejeu, pas d'IdP-initiated ;
 *  - rejeu d'assertion rejete (rejectReplayedAssertions) ;
 *  - l'e-mail doit appartenir au domaine de l'organisation, prouve par un enregistrement DNS TXT ;
 *  - jamais de rattachement d'un compte existant a une autre organisation ;
 *  - un nouveau compte n'est cree que si auto_provision est actif, avec un role limite (member/viewer),
 *    dans la limite des sieges.
 */
import { X509Certificate, randomBytes, randomUUID } from "node:crypto";
import { promises as dns } from "node:dns";
import { domainToASCII } from "node:url";
import { SAML, ValidateInResponseTo, type CacheProvider, type CacheItem } from "@node-saml/node-saml";
import { pool } from "@workspace/db";
import { logger } from "../lib/logger.js";

export class SamlError extends Error {
  constructor(message: string, readonly code: string, readonly statusCode: number) {
    super(message);
    this.name = "SamlError";
  }
}

export const SAML_PROVIDER_ROLES = ["member", "viewer"] as const;
export const SAML_REQUEST_TTL_MS = 10 * 60 * 1000;
export const SAML_ASSERTION_TTL_MS = 8 * 60 * 60 * 1000;
const DOMAIN_TXT_PREFIX = "_flowpoint-sso.";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;

export interface SamlProviderRow {
  id: string;
  org_id: string;
  type: string;
  name: string | null;
  enabled: boolean;
  default_role: string;
  idp_entity_id: string | null;
  idp_sso_url: string | null;
  idp_cert: string | null;
  email_domain: string | null;
  domain_token: string | null;
  domain_verified_at: Date | string | null;
  auto_provision: boolean;
  created_at: Date | string;
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

// ── Validation ───────────────────────────────────────────────────────────────

export function normalizeEmailDomain(value: unknown): string {
  if (typeof value !== "string") throw new SamlError("Domaine e-mail requis", "INVALID_DOMAIN", 400);
  const raw = value.trim().toLowerCase().replace(/^@/, "");
  if (/[\s/@?#:*\\]/.test(raw) || raw.includes("://")) {
    throw new SamlError("Indiquez uniquement un nom de domaine (ex. exemple.com)", "INVALID_DOMAIN", 400);
  }
  const ascii = domainToASCII(raw);
  const labels = ascii.split(".");
  if (!ascii || ascii.length > 253 || labels.length < 2 ||
      labels.some((l) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) {
    throw new SamlError("Nom de domaine invalide", "INVALID_DOMAIN", 400);
  }
  return ascii;
}

export function normalizeIdpCertificate(value: unknown): string {
  if (typeof value !== "string" || value.length > 20_000) {
    throw new SamlError("Certificat IdP requis (PEM)", "INVALID_CERT", 400);
  }
  const body = value.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/=]+$/.test(body) || body.length < 100) {
    throw new SamlError("Certificat IdP invalide (PEM attendu)", "INVALID_CERT", 400);
  }
  const pem = `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----`;
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch {
    throw new SamlError("Certificat IdP illisible", "INVALID_CERT", 400);
  }
  if (Date.parse(cert.validTo) < Date.now()) {
    throw new SamlError("Le certificat IdP est expire", "EXPIRED_CERT", 400);
  }
  return pem;
}

function normalizeHttpsUrl(value: unknown, label: string): string {
  if (typeof value !== "string") throw new SamlError(`${label} requis`, "INVALID_URL", 400);
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new SamlError(`${label} invalide`, "INVALID_URL", 400); }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new SamlError(`${label} doit etre une URL https`, "INVALID_URL", 400);
  }
  return url.toString();
}

export function normalizeProviderRole(value: unknown): (typeof SAML_PROVIDER_ROLES)[number] {
  const role = typeof value === "string" ? value.trim().toLowerCase() : "member";
  if (!(SAML_PROVIDER_ROLES as readonly string[]).includes(role)) {
    throw new SamlError("Role par defaut : member ou viewer uniquement", "INVALID_ROLE", 400);
  }
  return role as (typeof SAML_PROVIDER_ROLES)[number];
}

// ── Configuration SP ─────────────────────────────────────────────────────────

/** Base publique du service ; jamais derivee d'un en-tete de requete. */
export function samlPublicBase(env: NodeJS.ProcessEnv = process.env): string {
  const base = (env["PUBLIC_BASE_URL"] || env["PUBLIC_URL"] || "").trim().replace(/\/$/, "");
  if (!base) throw new SamlError("URL publique du service non configuree", "PUBLIC_URL_MISSING", 503);
  return base;
}

export function samlSpUrls(orgId: string, base: string) {
  return {
    entityId: `${base}/api/sso/saml/${orgId}`,
    acsUrl: `${base}/api/sso/saml/${orgId}/acs`,
    metadataUrl: `${base}/api/sso/saml/${orgId}/metadata`,
    initUrl: `${base}/api/sso/saml/${orgId}/init`,
  };
}

/** Cache anti-rejeu stocke en base (valable multi-instances). */
export class DbSamlCacheProvider implements CacheProvider {
  constructor(private readonly scope: string, private readonly ttlMs = SAML_REQUEST_TTL_MS) {}
  private k(key: string) { return `${this.scope}:${key}`; }

  async saveAsync(key: string, value: string): Promise<CacheItem | null> {
    const createdAt = Date.now();
    await pool.query(
      `INSERT INTO sso_saml_cache (key, value, expires_at) VALUES ($1,$2, now() + ($3 || ' milliseconds')::interval)
       ON CONFLICT (key) DO NOTHING`,
      [this.k(key), value, String(this.ttlMs)],
    );
    return { value, createdAt };
  }
  async getAsync(key: string): Promise<string | null> {
    const r = await pool.query(`SELECT value FROM sso_saml_cache WHERE key=$1 AND expires_at > now()`, [this.k(key)]);
    return (r.rows[0]?.value as string | undefined) ?? null;
  }
  async removeAsync(key: string | null): Promise<string | null> {
    if (!key) return null;
    return this.consumeAsync(key);
  }
  async consumeAsync(key: string): Promise<string | null> {
    const r = await pool.query(
      `DELETE FROM sso_saml_cache WHERE key=$1 RETURNING value, expires_at > now() AS live`, [this.k(key)],
    );
    const row = r.rows[0] as { value: string; live: boolean } | undefined;
    return row && row.live ? row.value : null;
  }
  async saveIfAbsentAsync(key: string, value: string, expiresAtMs: number): Promise<boolean> {
    const ttl = Math.max(60_000, expiresAtMs - Date.now());
    // Purge opportuniste des entrees expirees, puis insertion atomique.
    await pool.query(`DELETE FROM sso_saml_cache WHERE expires_at < now()`).catch(() => undefined);
    const r = await pool.query(
      `INSERT INTO sso_saml_cache (key, value, expires_at) VALUES ($1,$2, now() + ($3 || ' milliseconds')::interval)
       ON CONFLICT (key) DO NOTHING RETURNING key`,
      [this.k(`assertion:${key}`), value, String(ttl)],
    );
    return (r.rowCount ?? 0) > 0;
  }
}

function buildSaml(provider: SamlProviderRow, base: string): SAML {
  if (!provider.idp_sso_url || !provider.idp_cert) {
    throw new SamlError("Fournisseur SAML incomplet", "PROVIDER_INCOMPLETE", 409);
  }
  const sp = samlSpUrls(provider.org_id, base);
  return new SAML({
    entryPoint: provider.idp_sso_url,
    issuer: sp.entityId,
    audience: sp.entityId,
    callbackUrl: sp.acsUrl,
    idpCert: provider.idp_cert,
    idpIssuer: provider.idp_entity_id ?? undefined,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    signatureAlgorithm: "sha256",
    digestAlgorithm: "sha256",
    validateInResponseTo: ValidateInResponseTo.always,
    rejectReplayedAssertions: true,
    requestIdExpirationPeriodMs: SAML_REQUEST_TTL_MS,
    acceptedClockSkewMs: 120_000,
    maxAssertionAgeMs: 10 * 60 * 1000,
    identifierFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
    authnContext: [],
    cacheProvider: new DbSamlCacheProvider(provider.org_id),
    disableRequestedAuthnContext: true,
  });
}

// ── Administration ───────────────────────────────────────────────────────────

export async function getSamlProvider(orgId: string): Promise<SamlProviderRow | null> {
  const r = await pool.query<SamlProviderRow>(
    `SELECT * FROM sso_providers WHERE org_id=$1 AND type='saml' LIMIT 1`, [orgId],
  );
  return r.rows[0] ?? null;
}

export function publicSamlProvider(row: SamlProviderRow, base: string | null) {
  const sp = base ? samlSpUrls(row.org_id, base) : null;
  const domain = row.email_domain;
  return {
    id: row.id, type: "saml", name: row.name, enabled: row.enabled,
    idpEntityId: row.idp_entity_id, idpSsoUrl: row.idp_sso_url,
    domain, domainVerified: Boolean(row.domain_verified_at),
    domainVerification: domain && !row.domain_verified_at && row.domain_token
      ? { type: "TXT", host: `${DOMAIN_TXT_PREFIX}${domain}`, value: row.domain_token }
      : null,
    autoProvision: row.auto_provision, defaultRole: row.default_role,
    ready: Boolean(row.enabled && row.domain_verified_at && row.idp_sso_url && row.idp_cert),
    sp: sp ? { entityId: sp.entityId, acsUrl: sp.acsUrl, metadataUrl: sp.metadataUrl, loginUrl: sp.initUrl } : null,
  };
}

export interface SamlProviderInput {
  name?: unknown; idpEntityId?: unknown; ssoUrl?: unknown; idpCert?: unknown;
  domain?: unknown; autoProvision?: unknown; defaultRole?: unknown;
}

export async function upsertSamlProvider(orgId: string, input: SamlProviderInput): Promise<SamlProviderRow> {
  if (!isUuid(orgId)) throw new SamlError("Organisation invalide", "INVALID_ORG", 400);
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 120) : "SAML";
  const idpEntityId = typeof input.idpEntityId === "string" && input.idpEntityId.trim()
    ? input.idpEntityId.trim().slice(0, 500) : null;
  if (!idpEntityId) throw new SamlError("Identifiant (Entity ID) de l'IdP requis", "INVALID_IDP", 400);
  const ssoUrl = normalizeHttpsUrl(input.ssoUrl, "URL SSO de l'IdP");
  const cert = normalizeIdpCertificate(input.idpCert);
  const domain = normalizeEmailDomain(input.domain);
  const role = normalizeProviderRole(input.defaultRole);
  const autoProvision = input.autoProvision === true;

  const existing = await getSamlProvider(orgId);
  const domainChanged = !existing || existing.email_domain !== domain;
  const token = domainChanged ? `fpv_sso_${randomBytes(16).toString("hex")}` : existing!.domain_token;

  try {
    if (existing) {
      await pool.query(
        `UPDATE sso_providers SET name=$2, idp_entity_id=$3, idp_sso_url=$4, idp_cert=$5, email_domain=$6,
           domain_token=$7, domain_verified_at = CASE WHEN $8 THEN NULL ELSE domain_verified_at END,
           auto_provision=$9, default_role=$10, issuer=$3
         WHERE id=$1 AND org_id=$11`,
        [existing.id, name, idpEntityId, ssoUrl, cert, domain, token, domainChanged, autoProvision, role, orgId],
      );
    } else {
      await pool.query(
        `INSERT INTO sso_providers (id, org_id, type, provider_type, name, issuer, enabled, default_role,
           idp_entity_id, idp_sso_url, idp_cert, email_domain, domain_token, auto_provision, created_at)
         VALUES ($1,$2,'saml','saml',$3,$4,true,$5,$4,$6,$7,$8,$9,$10, now())`,
        [`sso_${randomUUID()}`, orgId, name, idpEntityId, role, ssoUrl, cert, domain, token, autoProvision],
      );
    }
  } catch (err) {
    if ((err as { code?: string }).code === "23505") {
      throw new SamlError("Ce domaine est deja verifie par une autre organisation", "DOMAIN_TAKEN", 409);
    }
    throw err;
  }
  return (await getSamlProvider(orgId))!;
}

export type TxtResolver = (host: string) => Promise<string[][]>;

export async function verifySamlDomain(
  orgId: string, resolver: TxtResolver = (h) => dns.resolveTxt(h),
): Promise<{ verified: boolean; dnsCode: string | null; provider: SamlProviderRow }> {
  const provider = await getSamlProvider(orgId);
  if (!provider || !provider.email_domain || !provider.domain_token) {
    throw new SamlError("Aucun fournisseur SAML configure", "NO_PROVIDER", 404);
  }
  let verified = false;
  let dnsCode: string | null = null;
  try {
    const records = await resolver(`${DOMAIN_TXT_PREFIX}${provider.email_domain}`);
    verified = records.some((chunks) => chunks.join("") === provider.domain_token);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    dnsCode = typeof code === "string" ? code : "DNS_LOOKUP_FAILED";
  }
  if (verified) {
    try {
      await pool.query(
        `UPDATE sso_providers SET domain_verified_at = COALESCE(domain_verified_at, now()) WHERE id=$1 AND org_id=$2`,
        [provider.id, orgId],
      );
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        throw new SamlError("Ce domaine est deja verifie par une autre organisation", "DOMAIN_TAKEN", 409);
      }
      throw err;
    }
  }
  return { verified, dnsCode, provider: (await getSamlProvider(orgId))! };
}

export async function setSamlEnabled(orgId: string, enabled: boolean): Promise<void> {
  await pool.query(`UPDATE sso_providers SET enabled=$2 WHERE org_id=$1 AND type='saml'`, [orgId, enabled]);
}

export async function deleteSamlProvider(orgId: string): Promise<boolean> {
  const r = await pool.query(`DELETE FROM sso_providers WHERE org_id=$1 AND type='saml'`, [orgId]);
  return (r.rowCount ?? 0) > 0;
}

// ── Flux de connexion ────────────────────────────────────────────────────────

async function loadUsableProvider(orgId: string): Promise<SamlProviderRow> {
  if (!isUuid(orgId)) throw new SamlError("SSO indisponible", "SSO_UNAVAILABLE", 404);
  const provider = await getSamlProvider(orgId);
  if (!provider || !provider.enabled || !provider.domain_verified_at || !provider.email_domain) {
    throw new SamlError("SSO indisponible", "SSO_UNAVAILABLE", 404);
  }
  // Le droit d'usage suit l'add-on : une organisation sans add-on ne peut plus se connecter par SSO.
  return provider;
}

export function samlMetadata(provider: SamlProviderRow, base: string): string {
  const saml = new SAML({
    callbackUrl: samlSpUrls(provider.org_id, base).acsUrl,
    issuer: samlSpUrls(provider.org_id, base).entityId,
    idpCert: provider.idp_cert ?? "unused",
    wantAssertionsSigned: true,
    identifierFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
  });
  return saml.generateServiceProviderMetadata(null, null);
}

export async function findOrgByEmailDomain(email: string): Promise<string | null> {
  if (!EMAIL_RE.test(email)) return null;
  const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
  const r = await pool.query(
    `SELECT org_id FROM sso_providers
      WHERE type='saml' AND enabled AND domain_verified_at IS NOT NULL AND lower(email_domain)=$1 LIMIT 1`,
    [domain],
  );
  return (r.rows[0]?.org_id as string | undefined) ?? null;
}

/** Retourne l'URL de redirection vers l'IdP ; `nonce` doit etre lie au navigateur (cookie). */
export async function startSamlLogin(
  orgId: string, nonce: string, base: string, isEntitled: (orgId: string) => Promise<boolean>,
): Promise<string> {
  const provider = await loadUsableProvider(orgId);
  if (!(await isEntitled(orgId))) throw new SamlError("SSO indisponible", "SSO_UNAVAILABLE", 404);
  const saml = buildSaml(provider, base);
  return saml.getAuthorizeUrlAsync(nonce, undefined, {});
}

export interface SamlLoginResult {
  userId: string; orgId: string; email: string; role: string; created: boolean;
}

export interface SamlLoginDeps {
  isEntitled: (orgId: string) => Promise<boolean>;
  seatLimit: (orgId: string) => Promise<number>;
}

function extractEmail(profile: Record<string, unknown>): string | null {
  const candidates: unknown[] = [];
  const fmt = String(profile["nameIDFormat"] ?? "");
  if (fmt.endsWith("emailAddress")) candidates.push(profile["nameID"]);
  for (const k of ["email", "mail", "emailAddress",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
    "urn:oid:0.9.2342.19200300.100.1.3"]) candidates.push(profile[k]);
  candidates.push(profile["nameID"]);
  for (const c of candidates) {
    const v = Array.isArray(c) ? c[0] : c;
    if (typeof v === "string" && EMAIL_RE.test(v.trim()) && v.trim().length <= 254) return v.trim().toLowerCase();
  }
  return null;
}

async function audit(orgId: string, email: string, success: boolean, reason: string | null, ip?: string, ua?: string) {
  try {
    await pool.query(
      `INSERT INTO login_audits (id, org_id, email, method, success, ip, user_agent, failure_reason, created_at)
       VALUES ($1,$2,$3,'saml',$4,$5,$6,$7,NOW())`,
      [`audit_${randomUUID()}`, orgId, email, success, ip ?? null, ua ?? null, reason],
    );
  } catch (err) { logger.debug({ err }, "[saml] audit failed"); }
}

export async function completeSamlLogin(
  orgId: string, body: Record<string, unknown>, base: string, deps: SamlLoginDeps,
  ctx: { ip?: string; userAgent?: string } = {},
): Promise<SamlLoginResult> {
  const provider = await loadUsableProvider(orgId);
  if (!(await deps.isEntitled(orgId))) throw new SamlError("SSO indisponible", "SSO_UNAVAILABLE", 404);
  const saml = buildSaml(provider, base);

  let profile: Record<string, unknown> | null;
  try {
    const out = await saml.validatePostResponseAsync(body as Record<string, string>);
    profile = (out.profile as unknown as Record<string, unknown> | null) ?? null;
  } catch (err) {
    logger.warn({ orgId, reason: err instanceof Error ? err.message.slice(0, 160) : "error" }, "[saml] response rejected");
    await audit(orgId, "unknown", false, "invalid_response", ctx.ip, ctx.userAgent);
    throw new SamlError("Reponse SAML invalide", "INVALID_RESPONSE", 401);
  }
  if (!profile) throw new SamlError("Reponse SAML invalide", "INVALID_RESPONSE", 401);

  if (provider.idp_entity_id && profile["issuer"] && String(profile["issuer"]) !== provider.idp_entity_id) {
    await audit(orgId, "unknown", false, "issuer_mismatch", ctx.ip, ctx.userAgent);
    throw new SamlError("Reponse SAML invalide", "INVALID_RESPONSE", 401);
  }
  const email = extractEmail(profile);
  if (!email) {
    await audit(orgId, "unknown", false, "no_email", ctx.ip, ctx.userAgent);
    throw new SamlError("Adresse e-mail absente de l'assertion", "NO_EMAIL", 401);
  }
  if (email.slice(email.lastIndexOf("@") + 1) !== provider.email_domain!.toLowerCase()) {
    await audit(orgId, email, false, "domain_mismatch", ctx.ip, ctx.userAgent);
    throw new SamlError("Adresse e-mail hors du domaine de l'organisation", "DOMAIN_MISMATCH", 403);
  }

  const org = await pool.query(`SELECT status FROM organizations WHERE id::text=$1 LIMIT 1`, [orgId]);
  if (!org.rows[0] || org.rows[0].status === "deleted") {
    throw new SamlError("SSO indisponible", "SSO_UNAVAILABLE", 404);
  }

  const result = await resolveMember(provider, email, deps);
  await pool.query(`UPDATE users SET last_login_at = NOW() WHERE id=$1::uuid`, [result.userId]).catch(() => undefined);
  await audit(orgId, email, true, null, ctx.ip, ctx.userAgent);
  return result;
}

async function resolveMember(provider: SamlProviderRow, email: string, deps: SamlLoginDeps): Promise<SamlLoginResult> {
  const orgId = provider.org_id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`saml:${orgId}`]);

    const u = await client.query<{ id: string; status: string }>(
      `SELECT id::text AS id, status FROM users WHERE lower(email)=lower($1) LIMIT 1`, [email],
    );
    const user = u.rows[0];
    if (user) {
      if (user.status !== "active") {
        await client.query("ROLLBACK");
        throw new SamlError("Compte inactif ou suspendu", "ACCOUNT_INACTIVE", 403);
      }
      const m = await client.query<{ role: string }>(
        `SELECT role FROM organization_members WHERE organization_id=$1 AND user_id=$2::uuid AND status='active' LIMIT 1`,
        [orgId, user.id],
      );
      if (!m.rows[0]) {
        await client.query("ROLLBACK");
        throw new SamlError("Ce compte n'est pas membre de cette organisation. Demandez une invitation a un administrateur.", "NOT_A_MEMBER", 403);
      }
      await client.query("COMMIT");
      return { userId: user.id, orgId, email, role: m.rows[0].role, created: false };
    }

    if (!provider.auto_provision) {
      await client.query("ROLLBACK");
      throw new SamlError("Compte inconnu : demandez une invitation a un administrateur.", "NOT_PROVISIONED", 403);
    }

    const limit = await deps.seatLimit(orgId);
    const used = await client.query<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM organization_members WHERE organization_id=$1 AND status='active')
            + (SELECT COUNT(*) FROM team_invitations WHERE org_id=$1 AND status='pending' AND expires_at > NOW()) AS n`,
      [orgId],
    );
    if (Number(used.rows[0]?.n ?? 0) >= limit) {
      await client.query("ROLLBACK");
      throw new SamlError("Nombre de sieges atteint pour cette organisation.", "SEATS_FULL", 403);
    }

    const role = normalizeProviderRole(provider.default_role);
    const userId = randomUUID();
    await client.query(
      `INSERT INTO users (id, email, auth_provider, email_verified, status) VALUES ($1::uuid,$2,'saml',true,'active')`,
      [userId, email],
    );
    await client.query(
      `INSERT INTO organization_members (organization_id, user_id, role, status) VALUES ($1,$2::uuid,$3,'active')`,
      [orgId, userId, role],
    );
    await client.query(
      `INSERT INTO team_members (id, org_id, name, email, role, joined, status, user_id, accepted_at, email_status)
       VALUES ($1,$2,$3,$4,$5,$6,'active',$7,NOW(),'sent')`,
      [randomUUID(), orgId, email.split("@")[0] ?? "", email, role, new Date().toISOString().slice(0, 10), userId],
    );
    await client.query("COMMIT");
    return { userId, orgId, email, role, created: true };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
