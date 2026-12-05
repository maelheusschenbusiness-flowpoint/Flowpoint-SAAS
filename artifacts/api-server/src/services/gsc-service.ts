/**
 * gsc-service.ts — Google Search Console (Search Analytics API)
 *
 * syncGSCData pulls the last 28 days of search analytics and stores them
 * in gsc_keyword_data.  All read functions query that table — never fake data.
 */

import { pool } from "@workspace/db";
import { getValidToken } from "./google-service.js";
import { logger } from "../lib/logger.js";

const GSC_BASE = "https://searchconsole.googleapis.com/webmasters/v3/sites";

// ── Status & site management ──────────────────────────────────────────────────

export async function getGSCStatus(
  orgId: string
): Promise<{ connected: boolean; activeSite: string | null; sitesCount: number }> {
  const client = await pool.connect();
  try {
    const [site, count] = await Promise.all([
      client.query(`SELECT site_url FROM gsc_sites WHERE org_id=$1 AND is_active=true LIMIT 1`, [orgId]),
      client.query(`SELECT COUNT(*)::int AS c FROM gsc_sites WHERE org_id=$1`, [orgId]),
    ]);
    return {
      connected:   site.rows.length > 0,
      activeSite:  (site.rows[0] as Record<string, string> | undefined)?.["site_url"] ?? null,
      sitesCount:  Number((count.rows[0] as Record<string, number>)?.["c"] ?? 0),
    };
  } catch {
    return { connected: false, activeSite: null, sitesCount: 0 };
  } finally {
    client.release();
  }
}

export async function listGSCSites(orgId: string): Promise<unknown[]> {
  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT * FROM gsc_sites WHERE org_id=$1 ORDER BY created_at DESC`, [orgId]
    );
    return res.rows;
  } catch { return []; } finally { client.release(); }
}

export async function getActiveSite(orgId: string): Promise<string | null> {
  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT site_url FROM gsc_sites WHERE org_id=$1 AND is_active=true LIMIT 1`, [orgId]
    );
    return (res.rows[0] as Record<string, string> | undefined)?.["site_url"] ?? null;
  } catch { return null; } finally { client.release(); }
}

/**
 * Verifies that the org's Google token actually has access to `siteUrl`
 * in Search Console. Checks previously token-discovered rows first
 * (permission_level is only ever written from Google's own site list),
 * then falls back to a live Google sites/list call.
 * Never trusts caller input alone.
 */
export async function verifySiteOwnership(orgId: string, siteUrl: string): Promise<boolean> {
  // 1. Token-discovered row (permission_level set by discoverAndStoreSites from Google's list)
  const discovered = await pool.query(
    `SELECT 1 FROM gsc_sites
     WHERE org_id=$1 AND site_url=$2
       AND permission_level IS NOT NULL
       AND permission_level <> 'siteUnverifiedUser'
     LIMIT 1`,
    [orgId, siteUrl]
  ).catch(() => ({ rows: [] as unknown[] }));
  if (discovered.rows.length > 0) return true;

  // 2. Live check against Google's own site list for this org's token
  const token = await getValidToken(orgId).catch(() => null);
  if (!token) return false;
  try {
    const res = await fetch(`${GSC_BASE}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return false;
    const data = await res.json() as { siteEntry?: Array<{ siteUrl: string; permissionLevel: string }> };
    const entry = (data.siteEntry ?? []).find(
      s => s.siteUrl === siteUrl && s.permissionLevel !== "siteUnverifiedUser"
    );
    if (!entry) return false;
    // Backfill verified provenance so future checks don't need a live call.
    await pool.query(
      `UPDATE gsc_sites SET permission_level=$3 WHERE org_id=$1 AND site_url=$2`,
      [orgId, siteUrl, entry.permissionLevel]
    ).catch(() => {});
    return true;
  } catch { return false; }
}

/**
 * Fail-closed variant of getActiveSite: returns the active site ONLY if its
 * provenance is verified (permission_level written from Google's sites/list,
 * excluding 'siteUnverifiedUser') or a live token check confirms access.
 * Unverifiable rows are quarantined (is_active=false) and null is returned,
 * so no Google data request is ever issued for a poisoned legacy row.
 */
export async function getVerifiedActiveSite(orgId: string): Promise<string | null> {
  const r = await pool.query(
    `SELECT site_url, permission_level FROM gsc_sites WHERE org_id=$1 AND is_active=true LIMIT 1`,
    [orgId]
  ).catch(() => ({ rows: [] as Array<{ site_url: string; permission_level: string | null }> }));
  const row = r.rows[0] as { site_url: string; permission_level: string | null } | undefined;
  if (!row) return null;
  if (row.permission_level != null && row.permission_level !== "siteUnverifiedUser") {
    return row.site_url;
  }
  const owned = await verifySiteOwnership(orgId, row.site_url);
  if (owned) return row.site_url;
  await pool.query(
    `UPDATE gsc_sites SET is_active=false WHERE org_id=$1 AND site_url=$2`,
    [orgId, row.site_url]
  ).catch(() => {});
  logger.warn({ orgId, siteUrl: row.site_url }, "[gsc] quarantined unverifiable active site");
  return null;
}

export async function setActiveSite(orgId: string, siteUrl: string, displayName?: string): Promise<void> {
  const client = await pool.connect();
  const id = `gsc_${orgId}_${Buffer.from(siteUrl).toString("base64url").slice(0, 40)}`;
  try {
    await client.query(`UPDATE gsc_sites SET is_active=false WHERE org_id=$1`, [orgId]);
    await client.query(
      `INSERT INTO gsc_sites (id, org_id, site_url, display_name, is_active, created_at)
       VALUES ($1, $2, $3, $4, true, NOW())
       ON CONFLICT (org_id, site_url) DO UPDATE
         SET is_active=true, display_name=COALESCE($4, gsc_sites.display_name), updated_at=NOW()`,
      [id, orgId, siteUrl, displayName ?? null]
    );
  } finally { client.release(); }
}

// ── Discover sites from Google (called after OAuth) ───────────────────────────

export async function discoverAndStoreSites(orgId: string): Promise<number> {
  const token = await getValidToken(orgId).catch(() => null);
  if (!token) return 0;
  try {
    const res = await fetch(`${GSC_BASE}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return 0;
    const data = await res.json() as { siteEntry?: Array<{ siteUrl: string; permissionLevel: string }> };
    const sites = data.siteEntry ?? [];
    const client = await pool.connect();
    try {
      for (const site of sites) {
        const siteId = `gsc_${orgId}_${Buffer.from(site.siteUrl).toString("base64url").slice(0, 40)}`;
        await client.query(
          `INSERT INTO gsc_sites (id, org_id, site_url, permission_level, is_active, created_at)
           VALUES ($1, $2, $3, $4, false, NOW())
           ON CONFLICT (org_id, site_url) DO UPDATE SET permission_level=$4`,
          [siteId, orgId, site.siteUrl, site.permissionLevel]
        ).catch(() => {});
      }
      // Auto-activate the first verified site
      const firstVerified = sites.find(s => s.permissionLevel !== "siteUnverifiedUser");
      if (firstVerified) {
        await setActiveSite(orgId, firstVerified.siteUrl);
      }
    } finally { client.release(); }
    return sites.length;
  } catch (e) {
    logger.warn({ e, orgId }, "[gsc] discoverAndStoreSites failed");
    return 0;
  }
}

type GscRow = { keys: [string, string]; clicks: number; impressions: number; ctr: number; position: number };

// Search Analytics returns rows ordered by clicks and capped by rowLimit. A single request of
// 1000 rows silently dropped every zero-click / low-click row of a real property (exactly the
// "impressions but few clicks" queries the Local Landing add-on looks for) and truncated the
// per-page clicks used by Agency Portfolio. Page through the result, bounded for safety.
const GSC_PAGE_SIZE = 5000;
const GSC_MAX_ROWS = 15000;

export async function fetchSearchAnalyticsRows(
  token: string,
  siteUrl: string,
  startDate: string,
  endDate: string,
  dimension: "query" | "page",
): Promise<{ ok: true; rows: GscRow[] } | { ok: false; status: number }> {
  const all: GscRow[] = [];
  for (let startRow = 0; startRow < GSC_MAX_ROWS; startRow += GSC_PAGE_SIZE) {
    const res = await fetch(
      `${GSC_BASE}/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
      {
        method:  "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          startDate, endDate,
          dimensions: [dimension, "date"],
          rowLimit:   GSC_PAGE_SIZE,
          startRow,
        }),
        signal: AbortSignal.timeout(25_000),
      },
    );
    if (!res.ok) return startRow === 0 ? { ok: false, status: res.status } : { ok: true, rows: all };
    const data = await res.json() as { rows?: GscRow[] };
    const batch = data.rows ?? [];
    all.push(...batch);
    if (batch.length < GSC_PAGE_SIZE) break;
  }
  return { ok: true, rows: all };
}

// ── Sync (write to gsc_keyword_data) ─────────────────────────────────────────

export async function syncGSCData(orgId: string): Promise<number> {
  // Fail-closed: only a provenance-verified active site may be synced.
  const siteUrl = await getVerifiedActiveSite(orgId);
  if (!siteUrl) return 0;

  const token = await getValidToken(orgId).catch(() => null);
  if (!token) return 0;

  const endDate   = new Date().toISOString().slice(0, 10);
  const startDate = new Date(Date.now() - 28 * 86400 * 1000).toISOString().slice(0, 10);
  // Les pages sont synchronisees sur 56 jours : SEO Content Decay Radar compare deux fenetres de 28 jours.
  const pageStartDate = new Date(Date.now() - 56 * 86400 * 1000).toISOString().slice(0, 10);

  try {
    const query = await fetchSearchAnalyticsRows(token, siteUrl, startDate, endDate, "query");
    if (!query.ok) {
      logger.warn({ status: query.status, orgId, siteUrl }, "[gsc] searchAnalytics query failed");
      return 0;
    }
    const rows = query.rows;
    if (rows.length === 0) return 0;

    // Page-level data in the same sync (best effort: a failure leaves gsc_page_data untouched)
    const pageResult = await fetchSearchAnalyticsRows(token, siteUrl, pageStartDate, endDate, "page");
    const pageRows = pageResult.ok ? pageResult.rows : [];

    const client = await pool.connect();
    try {
      let inserted = 0;
      for (const row of rows) {
        const [keyword, date] = row.keys;
        await client.query(
          `INSERT INTO gsc_keyword_data
             (org_id, keyword, date, impressions, clicks, ctr, position, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
           ON CONFLICT (org_id, keyword, date) DO UPDATE SET
             impressions=$4, clicks=$5, ctr=$6, position=$7, updated_at=NOW()`,
          [orgId, keyword, date, row.impressions, row.clicks, row.ctr, row.position]
        );
        inserted++;
      }
      for (const row of pageRows) {
        const [page, date] = row.keys;
        await client.query(
          `INSERT INTO gsc_page_data
             (org_id, page, date, impressions, clicks, ctr, position, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
           ON CONFLICT (org_id, page, date) DO UPDATE SET
             impressions=$4, clicks=$5, ctr=$6, position=$7, updated_at=NOW()`,
          [orgId, page, date, row.impressions, row.clicks, row.ctr, row.position]
        );
      }

      await client.query(
        `INSERT INTO gsc_sync_logs (org_id, site_url, rows_synced, synced_at)
         VALUES ($1,$2,$3,NOW())`,
        [orgId, siteUrl, inserted]
      ).catch(() => {});

      logger.info({ orgId, inserted }, "[gsc] syncGSCData complete");
      return inserted;
    } finally {
      client.release();
    }
  } catch (e) {
    logger.warn({ e, orgId }, "[gsc] syncGSCData failed");
    return 0;
  }
}

// ── Read functions (from gsc_keyword_data) ────────────────────────────────────

export async function getTopKeywords(orgId: string, siteUrlOrLimit?: string | number, daysOrLimit?: number, limitArg?: number): Promise<unknown[]> {
  // Supports two signatures:
  //   getTopKeywords(orgId, limit?, days?)           — legacy
  //   getTopKeywords(orgId, siteUrl, days, limit)    — new (siteUrl ignored for DB queries)
  let days: number;
  let limit: number;
  if (typeof siteUrlOrLimit === "string") {
    // new signature: (orgId, siteUrl, days, limit)
    days  = daysOrLimit ?? 28;
    limit = limitArg ?? 20;
  } else {
    // legacy: (orgId, limit?, days?)
    limit = siteUrlOrLimit ?? 20;
    days  = daysOrLimit ?? 28;
  }
  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT keyword,
              SUM(impressions)::int  AS impressions,
              SUM(clicks)::int       AS clicks,
              AVG(position)::numeric AS avg_position,
              AVG(ctr)::numeric      AS avg_ctr
       FROM gsc_keyword_data
       WHERE org_id=$1 AND date > NOW() - INTERVAL '${Math.min(days, 90)} days'
       GROUP BY keyword
       ORDER BY impressions DESC
       LIMIT $2`,
      [orgId, limit]
    );
    return res.rows;
  } catch { return []; } finally { client.release(); }
}

export async function getTopPages(orgId: string, siteUrlOrLimit?: string | number, daysOrLimit?: number, limitArg?: number): Promise<unknown[]> {
  // Supports two signatures:
  //   getTopPages(orgId, limit?, days?)           — legacy
  //   getTopPages(orgId, siteUrl, days, limit)    — new (siteUrl ignored for DB queries)
  let days: number;
  let limit: number;
  if (typeof siteUrlOrLimit === "string") {
    // new signature: (orgId, siteUrl, days, limit)
    days  = daysOrLimit ?? 28;
    limit = limitArg ?? 20;
  } else {
    // legacy: (orgId, limit?, days?)
    limit = siteUrlOrLimit ?? 20;
    days  = daysOrLimit ?? 28;
  }
  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT page,
              SUM(impressions)::int  AS impressions,
              SUM(clicks)::int       AS clicks,
              AVG(position)::numeric AS avg_position,
              AVG(ctr)::numeric      AS avg_ctr
       FROM gsc_page_data
       WHERE org_id=$1 AND date > NOW() - INTERVAL '${Math.min(days, 90)} days'
       GROUP BY page
       ORDER BY impressions DESC
       LIMIT $2`,
      [orgId, limit]
    );
    return res.rows;
  } catch { return []; } finally { client.release(); }
}

export async function getImpressionsOverTime(
  orgId: string, siteUrlOrDays?: string | number, daysArg?: number
): Promise<Array<{ date: string; impressions: number; clicks: number; position: number; ctr: number }>> {
  // Supports two signatures:
  //   getImpressionsOverTime(orgId, days?)          — legacy
  //   getImpressionsOverTime(orgId, siteUrl, days)  — new (siteUrl ignored for DB queries)
  const days = typeof siteUrlOrDays === "string" ? (daysArg ?? 28) : (siteUrlOrDays ?? 28);
  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT date::text,
              SUM(impressions)::int   AS impressions,
              SUM(clicks)::int        AS clicks,
              AVG(position)::numeric  AS position,
              AVG(ctr)::numeric       AS ctr
       FROM gsc_keyword_data
       WHERE org_id=$1 AND date > NOW() - INTERVAL '${Math.min(days, 90)} days'
       GROUP BY date
       ORDER BY date ASC`,
      [orgId]
    );
    return res.rows as Array<{ date: string; impressions: number; clicks: number; position: number; ctr: number }>;
  } catch { return []; } finally { client.release(); }
}

export async function querySearchAnalytics(
  orgId: string,
  siteUrlOrQuery: string | { dimensions: string[]; startDate: string; endDate: string; rowLimit?: number },
  queryArg?: { dimensions: string[]; startDate: string; endDate: string; rowLimit?: number }
): Promise<unknown[]> {
  // Supports two signatures:
  //   querySearchAnalytics(orgId, query)              — legacy
  //   querySearchAnalytics(orgId, siteUrl, query)     — new
  let siteUrlOverride: string | null = null;
  let query: { dimensions: string[]; startDate: string; endDate: string; rowLimit?: number };
  if (typeof siteUrlOrQuery === "string") {
    siteUrlOverride = siteUrlOrQuery;
    query = queryArg!;
  } else {
    query = siteUrlOrQuery;
  }
  const siteUrl = siteUrlOverride ?? (await getActiveSite(orgId));
  if (!siteUrl) return [];

  const token = await getValidToken(orgId).catch(() => null);
  if (!token) return [];

  try {
    const res = await fetch(
      `${GSC_BASE}/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
      {
        method:  "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          startDate:  query.startDate,
          endDate:    query.endDate,
          dimensions: query.dimensions,
          rowLimit:   query.rowLimit ?? 100,
        }),
        signal: AbortSignal.timeout(20_000),
      }
    );
    if (!res.ok) return [];
    const data = await res.json() as { rows?: unknown[] };
    return data.rows ?? [];
  } catch { return []; }
}

/**
 * Real URL Inspection via Google Search Console URL Inspection API.
 * Returns the live inspection result — never fabricated counts.
 * When no inspectionUrl is given, returns notImplemented (bulk Index
 * Coverage is a separate API we do not call — no fake zeros).
 */
export async function getIndexingStatus(orgId: string, siteUrl?: string, inspectionUrl?: string): Promise<
  | { inspected: true; verdict: string; coverageState: string; lastCrawlTime: string | null; robotsTxtState: string | null; indexingState: string | null; googleCanonical: string | null }
  | { inspected: false; reason: string }
> {
  const resolvedSiteUrl = siteUrl ?? (await getActiveSite(orgId));
  if (!resolvedSiteUrl) return { inspected: false, reason: "no_site_selected" };
  if (!inspectionUrl?.trim()) return { inspected: false, reason: "bulk_index_coverage_not_supported" };

  const token = await getValidToken(orgId).catch(() => null);
  if (!token) return { inspected: false, reason: "not_connected" };

  const res = await fetch("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ inspectionUrl: inspectionUrl.trim(), siteUrl: resolvedSiteUrl }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    logger.warn({ status: res.status, errBody: errBody.slice(0, 300) }, "[GSC] urlInspection failed");
    return { inspected: false, reason: `google_api_error_${res.status}` };
  }
  const data = await res.json() as {
    inspectionResult?: {
      indexStatusResult?: {
        verdict?: string; coverageState?: string; lastCrawlTime?: string;
        robotsTxtState?: string; indexingState?: string; googleCanonical?: string;
      };
    };
  };
  const idx = data.inspectionResult?.indexStatusResult;
  return {
    inspected: true,
    verdict:        idx?.verdict        ?? "VERDICT_UNSPECIFIED",
    coverageState:  idx?.coverageState  ?? "",
    lastCrawlTime:  idx?.lastCrawlTime  ?? null,
    robotsTxtState: idx?.robotsTxtState ?? null,
    indexingState:  idx?.indexingState  ?? null,
    googleCanonical: idx?.googleCanonical ?? null,
  };
}

export async function getSitemaps(orgId: string, siteUrlOverride?: string): Promise<unknown[]> {
  const siteUrl = siteUrlOverride ?? (await getActiveSite(orgId));
  if (!siteUrl) return [];

  const token = await getValidToken(orgId).catch(() => null);
  if (!token) return [];

  try {
    const res = await fetch(
      `${GSC_BASE}/${encodeURIComponent(siteUrl)}/sitemaps`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }
    );
    if (!res.ok) return [];
    const data = await res.json() as { sitemap?: unknown[] };
    return data.sitemap ?? [];
  } catch { return []; }
}

export async function getSyncLogs(orgId: string, limit = 20): Promise<unknown[]> {
  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT * FROM gsc_sync_logs WHERE org_id=$1 ORDER BY created_at DESC LIMIT $2`,
      [orgId, limit]
    );
    return res.rows;
  } catch { return []; } finally { client.release(); }
}
