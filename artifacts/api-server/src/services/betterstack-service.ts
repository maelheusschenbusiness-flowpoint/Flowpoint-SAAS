import type { PoolClient } from "pg";
import { pool } from "@workspace/db";
import { logger } from "../lib/logger.js";
import { checkQuota } from "./billing-service.js";
import { BS_OWNERSHIP_TABLE } from "./init-bs-ownership.js";
import { fetchBorne, DELAIS } from "../lib/fetch-borne.js";

// L'adresse du fournisseur n'est surchargeable QUE sous NODE_ENV=test (faux serveur HTTP des tests de contrat).
const BS_BASE = (process.env["NODE_ENV"] === "test" && process.env["BETTERSTACK_API_BASE_URL"])
  ? String(process.env["BETTERSTACK_API_BASE_URL"]).replace(/\/+$/, "")
  : "https://uptime.betterstack.com/api/v2";
const TOKEN = process.env.BETTERSTACK_API_TOKEN;

// ── In-memory cache ────────────────────────────────────────────────────────────
const cache = new Map<string, { data: unknown; expiresAt: number }>();
function getCache<T>(key: string): T | null {
  const entry = cache.get(key);
  if (!entry || Date.now() > entry.expiresAt) { cache.delete(key); return null; }
  return entry.data as T;
}
function setCache(key: string, data: unknown, ttlMs = 60_000): void {
  cache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

// ── HTTP client with retry + rate-limit handling ───────────────────────────────
async function bsRequest<T>(
  path: string,
  options: RequestInit = {},
  attempt = 1
): Promise<T> {
  if (!TOKEN) throw new Error("BETTERSTACK_API_TOKEN not configured");

  const url = `${BS_BASE}${path}`;
  const res = await fetchBorne(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      ...((options.headers as Record<string, string>) || {}),
    },
  }, DELAIS.supervision);

  // Rate limit — wait and retry
  if (res.status === 429 && attempt <= 3) {
    const retryAfter = parseInt(res.headers.get("Retry-After") || "2", 10);
    await sleep(retryAfter * 1000);
    return bsRequest<T>(path, options, attempt + 1);
  }

  // Server errors — exponential backoff
  if (res.status >= 500 && attempt <= 3) {
    await sleep(Math.pow(2, attempt) * 500);
    return bsRequest<T>(path, options, attempt + 1);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`BetterStack API error ${res.status}: ${body}`);
  }

  if (res.status === 204 || res.headers.get("content-length") === "0") {
    return {} as T;
  }
  return res.json() as Promise<T>;
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

// ── Type definitions ───────────────────────────────────────────────────────────
export interface BSMonitor {
  id: string;
  type: string;
  attributes: {
    url: string;
    name: string;
    pronunciation_name?: string;
    pronounceable_name?: string;
    monitor_type: string;
    status: string;
    required_keyword?: string;
    request_timeout: number;
    verify_ssl: boolean;
    check_frequency: number;
    regions: string[];
    paused: boolean;
    team_name?: string;
    recovery_period: number;
    follow_redirects: boolean;
    remember_cookies: boolean;
    ssl_expiration?: number;
    uptime_percentage?: string;
    avg_response_time?: number;
    created_at: string;
    updated_at: string;
  };
}

export interface BSIncident {
  id: string;
  type: string;
  /** Lien JSON:API vers le moniteur, quand Better Stack le fournit. */
  relationships?: { monitor?: { data?: { id?: string | number } | null } | null };
  attributes: {
    monitor_id?: string | number | null;
    name: string;
    url: string;
    http_method?: string;
    cause: string;
    started_at?: string;
    resolved_at?: string;
    acknowledged_at?: string;
    acknowledged_by?: string;
    status: string;
    response_content?: string;
  };
}

export interface BSHeartbeat {
  id: string;
  type: string;
  attributes: {
    name: string;
    period: number;
    grace: number;
    status: string;
    last_ping_at?: string;
    url?: string;
    email?: string;
    paused: boolean;
    created_at: string;
    updated_at: string;
  };
}

export interface BSStatusPage {
  id: string;
  type: string;
  attributes: {
    name: string;
    subdomain: string;
    custom_domain?: string;
    created_at: string;
    updated_at: string;
  };
}

interface BSListResponse<T> {
  data: T[];
  pagination?: { first?: string; last?: string; prev?: string; next?: string };
}

interface BSSingleResponse<T> {
  data: T;
}

// ── Monitors ──────────────────────────────────────────────────────────────────
/* ═════════ Isolation multi-locataire ═════════
 * Le compte BetterStack est partage. L'appartenance d'un moniteur a une
 * organisation vit donc chez nous, dans `bs_monitor_ownership`, et c'est elle
 * — jamais l'identifiant fourni par le client — qui autorise une operation.
 */

/** Erreur portant son propre statut HTTP, pour que la route n'ait rien a deviner. */
export class MonitorIntrouvable extends Error {
  readonly statusCode = 404;
  constructor() {
    // 404 et non 403 : confirmer l'existence d'un moniteur qu'on n'a pas le
    // droit de toucher renseignerait deja l'appelant sur le parc d'autrui.
    super("Monitor not found");
    this.name = "MonitorIntrouvable";
  }
}

/**
 * Identifiants des moniteurs appartenant a cette organisation.
 * Jete `AppartenanceNonEnregistrable` (503) si le registre est illisible : une
 * panne ne doit jamais se presenter comme « cette organisation n'a aucun
 * moniteur » (200 vide) ni comme « moniteur introuvable » (404).
 */
export async function monitorsDeLOrganisation(orgId: string): Promise<Set<string>> {
  try {
    const r = await pool.query<{ bs_id: string }>(
      `SELECT bs_id FROM ${BS_OWNERSHIP_TABLE} WHERE org_id = $1`,
      [orgId]
    );
    return new Set(r.rows.map((x) => String(x.bs_id)));
  } catch (err) {
    // Table absente ou base injoignable : on ne sait pas a qui appartient quoi.
    // On refuse donc TOUT (aucune donnee d'un autre locataire ne passe) et on
    // le dit explicitement plutot que de repondre « vide ».
    logger.error({ err, orgId }, "[BS] appartenance illisible — acces refuse par defaut");
    throw new AppartenanceNonEnregistrable();
  }
}

/** Leve si le moniteur n'appartient pas explicitement a cette organisation. */
export async function exigerAppartenance(bsId: string, orgId: string): Promise<void> {
  const possedes = await monitorsDeLOrganisation(orgId);
  if (!possedes.has(String(bsId))) throw new MonitorIntrouvable();
}

/** Enregistre l'appartenance d'un moniteur cree depuis FlowPoint. */
export async function enregistrerAppartenance(bsId: string, orgId: string, via: "created" | "backfill_url"): Promise<void> {
  await pool.query(
    `INSERT INTO ${BS_OWNERSHIP_TABLE} (bs_id, org_id, claimed_via)
     VALUES ($1, $2, $3)
     ON CONFLICT (bs_id) DO NOTHING`,   // un moniteur deja attribue ne change pas de main
    [String(bsId), orgId, via]
  );
}

export async function listMonitors(orgId: string): Promise<BSMonitor[]> {
  const cacheKey = `monitors:${orgId}`;
  const cached = getCache<BSMonitor[]>(cacheKey);
  if (cached) return cached;

  const res = await bsRequest<BSListResponse<BSMonitor>>("/monitors?per_page=250");
  const tous = res.data || [];

  // Le compte BetterStack est partage : l'appel renvoie TOUT le parc. On ne
  // garde que ce qui appartient explicitement a cette organisation. Un moniteur
  // sans proprietaire n'est a personne et reste invisible — c'est ce qui
  // empeche la premiere organisation qui liste de s'approprier le parc.
  const possedes = await monitorsDeLOrganisation(orgId);
  const monitors = tous.filter((m) => possedes.has(String(m.id)));

  setCache(cacheKey, monitors, 30_000);
  await syncMonitorsToDB(monitors, orgId);
  return monitors;
}

export async function getMonitor(bsId: string, orgId: string): Promise<BSMonitor> {
  await exigerAppartenance(bsId, orgId);
  const res = await bsRequest<BSSingleResponse<BSMonitor>>(`/monitors/${bsId}`);
  return res.data;
}

/** Levee quand le plafond de moniteurs de l'organisation est atteint. */
export class PlafondMoniteursAtteint extends Error {
  readonly statusCode = 402;
  constructor(readonly utilise: number, readonly limite: number, readonly plan: string) {
    super(`Quota de monitors atteint (${utilise}/${limite} sur le plan ${plan}).`);
    this.name = "PlafondMoniteursAtteint";
  }
}

/** Levee quand l'appartenance ne peut pas etre enregistree. */
export class AppartenanceNonEnregistrable extends Error {
  readonly statusCode = 503;
  constructor() {
    super("Monitor ownership registry unavailable");
    this.name = "AppartenanceNonEnregistrable";
  }
}

/**
 * Compte les moniteurs BetterStack deja attribues a cette organisation.
 * Jete si la table est illisible : sans compte fiable, on ne cree pas.
 */
async function compterMoniteurs(orgId: string): Promise<number> {
  // Plafond du forfait = moniteurs natifs + moniteurs Better Stack de l'organisation (une seule enveloppe,
  // packs +10 / +50 compris) : creer cote Better Stack ne contourne pas le plafond des moniteurs natifs.
  const r = await pool.query<{ n: string }>(
    `SELECT (SELECT COUNT(*) FROM ${BS_OWNERSHIP_TABLE} WHERE org_id = $1)
          + (SELECT COUNT(*) FROM monitors WHERE org_id::text = $1) AS n`,
    [orgId]
  );
  return Number(r.rows[0]?.n ?? 0);
}

/** Regions de controle acceptees par Better Stack (Uptime API v2 : `regions`). */
export const BS_REGIONS = ["us", "eu", "as", "au"] as const;

/** Erreur de validation portant son statut (400) : rien n'est envoye a Better Stack. */
export class ChargeMoniteurInvalide extends Error {
  readonly statusCode = 400;
  constructor(message: string) { super(message); this.name = "ChargeMoniteurInvalide"; }
}

/**
 * Valide et reduit la charge d'un moniteur aux seuls attributs autorises. Jamais de recopie du corps client :
 * un attribut inconnu n'atteint pas le compte Better Stack partage (et facture a FlowPoint).
 */
export function assainirChargeMoniteur(input: Record<string, unknown>, partielle = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (input["url"] !== undefined || !partielle) {
    let parsed: URL | null = null;
    try { parsed = new URL(String(input["url"] ?? "")); } catch { parsed = null; }
    if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new ChargeMoniteurInvalide("url must be a valid http(s) address without credentials");
    }
    out["url"] = parsed.toString();
  }
  if (input["name"] !== undefined || input["pronounceable_name"] !== undefined || input["pronunciation_name"] !== undefined || !partielle) {
    const name = String(input["name"] ?? input["pronounceable_name"] ?? input["pronunciation_name"] ?? "").trim();
    if (!name || name.length > 120) throw new ChargeMoniteurInvalide("name is required (120 characters max)");
    out["pronounceable_name"] = name; // attribut documente de l'API Uptime v2 (le nom affiche)
  }
  if (input["monitor_type"] !== undefined) {
    if (!["status", "keyword", "ping"].includes(String(input["monitor_type"]))) throw new ChargeMoniteurInvalide("monitor_type must be status, keyword or ping");
    out["monitor_type"] = String(input["monitor_type"]);
  }
  if (input["check_frequency"] !== undefined) {
    const f = Number(input["check_frequency"]);
    if (!Number.isInteger(f) || f < 60 || f > 86_400) throw new ChargeMoniteurInvalide("check_frequency must be a whole number of seconds between 60 and 86400");
    out["check_frequency"] = f;
  }
  if (input["regions"] !== undefined) {
    const regions = input["regions"];
    if (!Array.isArray(regions) || regions.length === 0 || regions.length > BS_REGIONS.length
        || regions.some(r => !(BS_REGIONS as readonly string[]).includes(String(r))) || new Set(regions.map(String)).size !== regions.length) {
      throw new ChargeMoniteurInvalide(`regions must be a non-empty list of distinct values among ${BS_REGIONS.join(", ")}`);
    }
    out["regions"] = regions.map(String);
  }
  if (input["required_keyword"] !== undefined) out["required_keyword"] = String(input["required_keyword"]).slice(0, 200);
  for (const k of ["verify_ssl", "follow_redirects"] as const) {
    if (input[k] !== undefined) {
      if (typeof input[k] !== "boolean") throw new ChargeMoniteurInvalide(`${k} must be a boolean`);
      out[k] = input[k];
    }
  }
  return out;
}

/**
 * Annulation de l'abonnement : met en pause les moniteurs Better Stack de l'organisation (reversible, sans
 * perte d'historique). Appelee quand plus aucun des deux add-ons de monitoring n'est actif. Best effort :
 * une panne du fournisseur ne bloque jamais la desactivation de l'add-on. Retourne le nombre de pauses reussies.
 */
export async function pauseOrgMonitorsOnDeactivation(orgId: string): Promise<number> {
  if (!isBSConfigured()) return 0;
  let ids: Set<string>;
  try { ids = await monitorsDeLOrganisation(orgId); } catch { return 0; }
  let ok = 0;
  for (const id of ids) {
    try { await bsRequest<unknown>(`/monitors/${encodeURIComponent(id)}/pause`, { method: "POST" }); ok++; }
    catch (err) { logger.warn({ err: (err as Error)?.message, orgId }, "[BS] pause a l'annulation impossible"); }
  }
  cache.delete(`monitors:${orgId}`);
  return ok;
}

export async function createMonitor(orgId: string, payload: {
  url: string;
  name: string;
  monitor_type?: string;
  check_frequency?: number;
  regions?: string[];
  required_keyword?: string;
  verify_ssl?: boolean;
  follow_redirects?: boolean;
}): Promise<BSMonitor> {
  // Le compte BetterStack est partage et facture a FlowPoint. La creation
  // native passe par canAdmin + checkQuota + relecture atomique ; celle-ci ne
  // passait par rien. Mesure du 17/10/2026 : une organisation pouvait creer un
  // nombre illimite de moniteurs payants.
  const charge = assainirChargeMoniteur(payload as unknown as Record<string, unknown>);
  const { limit, plan } = await checkQuota("monitors", orgId);
  let deja: number;
  try {
    deja = await compterMoniteurs(orgId);
  } catch (err) {
    // Table absente ou base injoignable : on ne sait ni combien il y en a, ni
    // ou inscrire le proprietaire. Creer ici produirait un moniteur payant
    // sans proprietaire, invisible et irrecuperable.
    logger.error({ err, orgId }, "[BS] registre d'appartenance illisible — creation refusee");
    throw new AppartenanceNonEnregistrable();
  }
  if (deja >= limit) throw new PlafondMoniteursAtteint(deja, limit, plan);

  const res = await bsRequest<BSSingleResponse<BSMonitor>>("/monitors", {
    method: "POST",
    body: JSON.stringify({ data: { type: "monitor", attributes: charge } }),
  });
  cache.delete(`monitors:${orgId}`);

  // Un moniteur cree depuis FlowPoint a un proprietaire demontre : c'est le
  // seul cas ou l'appartenance s'etablit toute seule. Si l'enregistrement
  // echoue malgre le controle ci-dessus, le moniteur distant existe deja : on
  // le supprime pour ne pas laisser un moniteur facture sans proprietaire.
  try {
    await enregistrerAppartenance(String(res.data.id), orgId, "created");
  } catch (err) {
    logger.error({ err, orgId }, "[BS] appartenance non enregistree — retrait du moniteur distant");
    await bsRequest<unknown>(`/monitors/${res.data.id}`, { method: "DELETE" }).catch((err2: unknown) =>
      logger.error({ err: err2, orgId }, "[BS] retrait du moniteur distant impossible — moniteur orphelin chez BetterStack")
    );
    throw new AppartenanceNonEnregistrable();
  }
  return res.data;
}

export async function updateMonitor(bsId: string, orgId: string, attrs: Partial<BSMonitor["attributes"]>): Promise<BSMonitor> {
  await exigerAppartenance(bsId, orgId);
  const charge = assainirChargeMoniteur(attrs as Record<string, unknown>, true);
  if (Object.keys(charge).length === 0) throw new ChargeMoniteurInvalide("no updatable attribute provided");
  const res = await bsRequest<BSSingleResponse<BSMonitor>>(`/monitors/${bsId}`, {
    method: "PATCH",
    body: JSON.stringify({ data: { type: "monitor", attributes: charge } }),
  });
  cache.delete(`monitors:${orgId}`);
  return res.data;
}

export async function deleteMonitor(bsId: string, orgId: string): Promise<void> {
  await exigerAppartenance(bsId, orgId);
  await bsRequest<unknown>(`/monitors/${bsId}`, { method: "DELETE" });
  cache.delete(`monitors:${orgId}`);
}

export async function pauseMonitor(bsId: string, orgId: string): Promise<void> {
  await exigerAppartenance(bsId, orgId);
  await bsRequest<unknown>(`/monitors/${bsId}/pause`, { method: "POST" });
  cache.delete(`monitors:${orgId}`);
}

export async function resumeMonitor(bsId: string, orgId: string): Promise<void> {
  await exigerAppartenance(bsId, orgId);
  await bsRequest<unknown>(`/monitors/${bsId}/resume`, { method: "POST" });
  cache.delete(`monitors:${orgId}`);
}

// ── Monitor SLA ───────────────────────────────────────────────────────────────
export async function getMonitorSLA(bsId: string, orgId: string, fromDate?: string, toDate?: string): Promise<unknown> {
  await exigerAppartenance(bsId, orgId);
  const cacheKey = `sla:${bsId}:${fromDate}:${toDate}`;
  const cached = getCache<unknown>(cacheKey);
  if (cached) return cached;

  const path = `/monitors/${encodeURIComponent(bsId)}/sla`;
  const params = new URLSearchParams();
  if (fromDate) params.set("from", fromDate);
  if (toDate) params.set("to", toDate);
  const query = params.toString();
  const requestPath = query ? `${path}?${query}` : path;
  const data = await bsRequest<unknown>(requestPath);
  setCache(cacheKey, data, 300_000); // 5 min cache
  return data;
}

// ── Monitor Response Times ────────────────────────────────────────────────────
/** Periodes acceptees : un nombre suivi de h, d, w ou m (ex. 24h, 7d). */
export const RESPONSE_TIMES_PERIOD_RE = /^[0-9]{1,3}[hdwm]$/;

export class PeriodeInvalide extends Error {
  readonly statusCode = 400;
  constructor() { super("period must look like 24h, 7d, 4w or 3m"); this.name = "PeriodeInvalide"; }
}

export async function getResponseTimes(bsId: string, orgId: string, period: string = "24h"): Promise<unknown> {
  // Le compte BetterStack est partage : sans controle d'appartenance, n'importe
  // quelle organisation lirait les temps de reponse du moniteur d'une autre.
  await exigerAppartenance(bsId, orgId);
  if (!RESPONSE_TIMES_PERIOD_RE.test(period)) throw new PeriodeInvalide();
  const cacheKey = `rt:${bsId}:${period}`;
  const cached = getCache<unknown>(cacheKey);
  if (cached) return cached;

  const data = await bsRequest<unknown>(`/monitors/${encodeURIComponent(bsId)}/response-times?period=${encodeURIComponent(period)}`);
  setCache(cacheKey, data, 120_000); // 2 min cache
  return data;
}

// ── Incidents ─────────────────────────────────────────────────────────────────
/**
 * Un incident appartient a l'organisation si son moniteur lui appartient. Le
 * lien vient de Better Stack (relation ou `monitor_id`) ; a defaut, l'URL
 * surveillee doit etre celle d'un moniteur de l'organisation. Sans lien
 * demontrable, l'incident n'est a personne et reste invisible.
 */
export function incidentBelongsToOrg(inc: BSIncident, ownedIds: Set<string>, ownedUrls: Set<string>): boolean {
  const linked = inc.relationships?.monitor?.data?.id ?? inc.attributes.monitor_id;
  if (linked !== undefined && linked !== null && String(linked) !== "") return ownedIds.has(String(linked));
  const url = String(inc.attributes.url ?? "").trim().toLowerCase();
  return url !== "" && ownedUrls.has(url);
}

async function incidentOwnership(orgId: string): Promise<{ ids: Set<string>; urls: Set<string> }> {
  const monitors = await listMonitors(orgId);
  return {
    ids: new Set(monitors.map(m => String(m.id))),
    urls: new Set(monitors.map(m => String(m.attributes.url ?? "").trim().toLowerCase()).filter(Boolean)),
  };
}

export async function listIncidents(orgId: string, params?: {
  monitor_id?: string;
  from?: string;
  to?: string;
  resolved?: boolean;
}): Promise<BSIncident[]> {
  // Filtrer sur un moniteur d'autrui ne doit pas servir de sonde d'existence.
  if (params?.monitor_id) await exigerAppartenance(params.monitor_id, orgId);
  const query = new URLSearchParams({ per_page: "50" });
  if (params?.monitor_id) query.set("monitor_id", params.monitor_id);
  if (params?.from) query.set("from", params.from);
  if (params?.to) query.set("to", params.to);
  if (params?.resolved !== undefined) query.set("resolved", String(params.resolved));

  const cacheKey = `incidents:${orgId}:${query.toString()}`;
  const cached = getCache<BSIncident[]>(cacheKey);
  if (cached) return cached;

  const res = await bsRequest<BSListResponse<BSIncident>>(`/incidents?${query}`);
  // Meme compte partage que pour les moniteurs : l'appel renvoie les incidents
  // de TOUTES les organisations. On ne garde que les siens.
  const own = await incidentOwnership(orgId);
  const incidents = (res.data || []).filter(inc => incidentBelongsToOrg(inc, own.ids, own.urls));
  setCache(cacheKey, incidents, 60_000);

  await syncIncidentsToDB(incidents, orgId);
  return incidents;
}

export async function getIncident(bsId: string, orgId: string): Promise<BSIncident> {
  const res = await bsRequest<BSSingleResponse<BSIncident>>(`/incidents/${encodeURIComponent(bsId)}`);
  const own = await incidentOwnership(orgId);
  // 404 et non 403 : ne pas confirmer l'existence d'un incident d'autrui.
  if (!incidentBelongsToOrg(res.data, own.ids, own.urls)) throw new MonitorIntrouvable();
  return res.data;
}

export async function acknowledgeIncident(bsId: string, orgId: string): Promise<void> {
  await getIncident(bsId, orgId);
  await bsRequest<unknown>(`/incidents/${encodeURIComponent(bsId)}/acknowledge`, { method: "POST" });
}

// ── Heartbeats ────────────────────────────────────────────────────────────────
export async function listHeartbeats(orgId: string): Promise<BSHeartbeat[]> {
  const cacheKey = `heartbeats:${orgId}`;
  const cached = getCache<BSHeartbeat[]>(cacheKey);
  if (cached) return cached;

  const res = await bsRequest<BSListResponse<BSHeartbeat>>("/heartbeats?per_page=250");
  const hbs = res.data || [];
  setCache(cacheKey, hbs, 60_000);

  await syncHeartbeatsToDB(hbs, orgId);
  return hbs;
}

export async function createHeartbeat(orgId: string, payload: {
  name: string;
  period: number;
  grace?: number;
  email?: string;
}): Promise<BSHeartbeat> {
  const res = await bsRequest<BSSingleResponse<BSHeartbeat>>("/heartbeats", {
    method: "POST",
    body: JSON.stringify({ data: { type: "heartbeat", attributes: payload } }),
  });
  cache.delete(`heartbeats:${orgId}`);
  return res.data;
}

// ── Status Pages ──────────────────────────────────────────────────────────────
export async function listStatusPages(orgId: string): Promise<BSStatusPage[]> {
  const cacheKey = `status_pages:${orgId}`;
  const cached = getCache<BSStatusPage[]>(cacheKey);
  if (cached) return cached;

  const res = await bsRequest<BSListResponse<BSStatusPage>>("/status-pages?per_page=250");
  const pages = res.data || [];
  setCache(cacheKey, pages, 300_000);

  await syncStatusPagesToDB(pages, orgId);
  return pages;
}

export async function createStatusPage(orgId: string, payload: {
  name: string;
  subdomain: string;
  custom_domain?: string;
}): Promise<BSStatusPage> {
  const res = await bsRequest<BSSingleResponse<BSStatusPage>>("/status-pages", {
    method: "POST",
    body: JSON.stringify({ data: { type: "status-page", attributes: payload } }),
  });
  cache.delete(`status_pages:${orgId}`);
  return res.data;
}

// ── Aggregate stats ───────────────────────────────────────────────────────────
export async function getMonitoringStats(orgId: string): Promise<{
  totalMonitors: number;
  up: number;
  down: number;
  paused: number;
  avgUptime: number | null;
  avgResponseTime: number | null;
  sslWarnings: number;
  activeIncidents: number | null;
  heartbeatsOk: number | null;
  heartbeatsMissed: number | null;
}> {
  const cacheKey = `stats:${orgId}`;
  const cached = getCache<ReturnType<typeof getMonitoringStats>>(cacheKey);
  if (cached) return cached as ReturnType<typeof getMonitoringStats>;

  const [monitors, incidents, heartbeats] = await Promise.allSettled([
    listMonitors(orgId),
    listIncidents(orgId, { resolved: false }),
    listHeartbeats(orgId),
  ]);

  // Sans la liste des moniteurs il n'y a aucune statistique : on propage la
  // panne (503/5xx) au lieu de servir « 0 moniteur, 100 % » en 200.
  if (monitors.status === "rejected") throw monitors.reason;
  const ms = monitors.value;
  // Incidents et heartbeats : une source indisponible reste `null` (inconnu),
  // jamais 0 (« aucun incident »).
  const inc = incidents.status === "fulfilled" ? incidents.value : null;
  const hbs = heartbeats.status === "fulfilled" ? heartbeats.value : null;

  // Une disponibilite absente n'est pas 100 % : seuls les moniteurs qui en
  // rapportent une entrent dans la moyenne, et sans aucune mesure elle vaut null.
  const uptimes = ms
    .map(m => m.attributes.uptime_percentage)
    .filter(u => u !== undefined && u !== null && String(u).trim() !== "")
    .map(u => Number(u))
    .filter(u => Number.isFinite(u) && u >= 0 && u <= 100);
  const rts = ms.map(m => m.attributes.avg_response_time || 0).filter(rt => rt > 0);
  const sslWarnings = ms.filter(m => {
    const days = m.attributes.ssl_expiration;
    return typeof days === "number" && days < 30;
  }).length;

  const stats = {
    totalMonitors: ms.length,
    up: ms.filter(m => m.attributes.status === "up").length,
    down: ms.filter(m => m.attributes.status === "down" || m.attributes.status === "seems_down").length,
    paused: ms.filter(m => m.attributes.paused).length,
    avgUptime: uptimes.length ? Math.round(uptimes.reduce((a, b) => a + b, 0) / uptimes.length * 10) / 10 : null,
    avgResponseTime: rts.length ? Math.round(rts.reduce((a, b) => a + b, 0) / rts.length) : null,
    sslWarnings,
    activeIncidents: inc ? inc.length : null,
    heartbeatsOk: hbs ? hbs.filter(h => h.attributes.status === "up").length : null,
    heartbeatsMissed: hbs ? hbs.filter(h => h.attributes.status === "pending" || h.attributes.status === "down").length : null,
  };

  setCache(cacheKey, stats, 60_000);
  return stats;
}

// ── DB sync helpers ───────────────────────────────────────────────────────────
async function syncMonitorsToDB(monitors: BSMonitor[], orgId: string): Promise<void> {
  // Cache d'affichage : une connexion indisponible ne doit pas faire echouer la lecture.
  let client: PoolClient | null = null;
  try {
    client = await pool.connect();
    for (const m of monitors) {
      const a = m.attributes;
      const sslDays = typeof a.ssl_expiration === "number" ? a.ssl_expiration : null;
      await client!.query(`
        INSERT INTO bs_monitors (
          id, org_id, bs_id, name, url, monitor_type, status, check_frequency,
          regions, paused, uptime_percentage, avg_response_time,
          ssl_days_remaining, verify_ssl, follow_redirects, remember_cookies,
          team_name, recovery_period, synced_at, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,NOW(),NOW(),NOW())
        ON CONFLICT (id) DO UPDATE SET
          status = EXCLUDED.status,
          uptime_percentage = EXCLUDED.uptime_percentage,
          avg_response_time = EXCLUDED.avg_response_time,
          ssl_days_remaining = EXCLUDED.ssl_days_remaining,
          paused = EXCLUDED.paused,
          synced_at = NOW(),
          updated_at = NOW()
      `, [
        `bs_${m.id}`, orgId, m.id, a.pronounceable_name || a.pronunciation_name || a.name || a.url || 'Monitor', a.url, a.monitor_type, a.status,
        a.check_frequency, JSON.stringify(a.regions || []), a.paused,
        // Disponibilite inconnue : NULL, jamais 100 %.
        (a.uptime_percentage !== undefined && a.uptime_percentage !== null && String(a.uptime_percentage).trim() !== "" && Number.isFinite(Number(a.uptime_percentage)))
          ? Number(a.uptime_percentage) : null,
        a.avg_response_time || null, sslDays,
        a.verify_ssl, a.follow_redirects, a.remember_cookies,
        a.team_name || null, a.recovery_period,
      ]);
    }
  } catch (err) {
    logger.warn({ err }, "[BetterStack] syncMonitorsToDB failed");
  } finally {
    client?.release();
  }
}

async function syncIncidentsToDB(incidents: BSIncident[], orgId: string): Promise<void> {
  // Cache d'affichage : une connexion indisponible ne doit pas faire echouer la lecture.
  let client: PoolClient | null = null;
  try {
    client = await pool.connect();
    for (const inc of incidents) {
      const a = inc.attributes;
      const startedAt = a.started_at ? new Date(a.started_at) : null;
      const resolvedAt = a.resolved_at ? new Date(a.resolved_at) : null;
      const durationSec = startedAt && resolvedAt
        ? Math.round((resolvedAt.getTime() - startedAt.getTime()) / 1000)
        : null;

      await client!.query(`
        INSERT INTO bs_incidents (
          id, org_id, bs_id, name, url, cause, status,
          started_at, resolved_at, duration_seconds,
          acknowledged_at, acknowledged_by, synced_at, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW(),NOW())
        ON CONFLICT (id) DO UPDATE SET
          status = EXCLUDED.status,
          resolved_at = EXCLUDED.resolved_at,
          duration_seconds = EXCLUDED.duration_seconds,
          acknowledged_at = EXCLUDED.acknowledged_at,
          synced_at = NOW()
      `, [
        `bsinc_${inc.id}`, orgId, inc.id, a.name, a.url, a.cause, a.status,
        startedAt, resolvedAt, durationSec,
        a.acknowledged_at ? new Date(a.acknowledged_at) : null,
        a.acknowledged_by || null,
      ]);
    }
  } catch (err) {
    logger.warn({ err }, "[BetterStack] syncIncidentsToDB failed");
  } finally {
    client?.release();
  }
}

async function syncHeartbeatsToDB(hbs: BSHeartbeat[], orgId: string): Promise<void> {
  // Cache d'affichage : une connexion indisponible ne doit pas faire echouer la lecture.
  let client: PoolClient | null = null;
  try {
    client = await pool.connect();
    for (const hb of hbs) {
      const a = hb.attributes;
      await client!.query(`
        INSERT INTO bs_heartbeats (
          id, org_id, bs_id, name, period, grace, status,
          last_ping_at, url, email, paused, synced_at, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW(),NOW())
        ON CONFLICT (id) DO UPDATE SET
          status = EXCLUDED.status,
          last_ping_at = EXCLUDED.last_ping_at,
          synced_at = NOW(),
          updated_at = NOW()
      `, [
        `bshb_${hb.id}`, orgId, hb.id, a.name, a.period, a.grace, a.status,
        a.last_ping_at ? new Date(a.last_ping_at) : null,
        a.url || null, a.email || null, a.paused,
      ]);
    }
  } catch (err) {
    logger.warn({ err }, "[BetterStack] syncHeartbeatsToDB failed");
  } finally {
    client?.release();
  }
}

async function syncStatusPagesToDB(pages: BSStatusPage[], orgId: string): Promise<void> {
  // Cache d'affichage : une connexion indisponible ne doit pas faire echouer la lecture.
  let client: PoolClient | null = null;
  try {
    client = await pool.connect();
    for (const p of pages) {
      const a = p.attributes;
      await client!.query(`
        INSERT INTO bs_status_pages (
          id, org_id, bs_id, name, subdomain, custom_domain, synced_at, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,NOW(),NOW(),NOW())
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          subdomain = EXCLUDED.subdomain,
          custom_domain = EXCLUDED.custom_domain,
          synced_at = NOW(),
          updated_at = NOW()
      `, [
        `bssp_${p.id}`, orgId, p.id, a.name, a.subdomain, a.custom_domain || null,
      ]);
    }
  } catch (err) {
    logger.warn({ err }, "[BetterStack] syncStatusPagesToDB failed");
  } finally {
    client?.release();
  }
}

export function isBSConfigured(): boolean {
  return !!TOKEN;
}
