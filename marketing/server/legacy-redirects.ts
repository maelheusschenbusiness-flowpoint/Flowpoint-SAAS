import type { NextFunction, Request, Response } from "express";
import { FLOWPOINT_PRODUCTION_HOST, normalizeHostname } from "../shared/marketing-host";

/**
 * Permanent (301) redirects for legacy Replit-era URLs and URL variants.
 * Policy: apex host https://flowpoint.pro, no trailing slash (except "/").
 * Query strings are preserved.
 */
export const LEGACY_REDIRECTS: Readonly<Record<string, string>> = {
  // Straight to the canonical URL (no /tarifs hop): /tarifs is served with a
  // canonical to /pricing. French stays available through ?lang=fr or the
  // language cookie, and the query string is preserved by the redirect.
  "/pricing.html": "/pricing",
  "/tarifs.html": "/pricing",
  "/index.html": "/",
  "/home": "/",
  "/features.html": "/features",
  "/about.html": "/about",
  "/contact.html": "/contact",
  "/resources.html": "/resources",
  "/benefits.html": "/benefits",
  "/careers.html": "/careers",
  "/updates.html": "/updates",
  "/legal-notice.html": "/legal-notice",
  "/legal-information.html": "/legal-information",
  "/seo-audit.html": "/seo-audit",
  "/free-seo-audit.html": "/free-seo-audit",
  "/signin.html": "https://app.flowpoint.pro/signin.html",
};

const WWW_PRODUCTION_HOST = `www.${FLOWPOINT_PRODUCTION_HOST}`;

export function resolveLegacyRedirect(
  hostname: string,
  pathname: string,
  search = "",
): string | null {
  const host = normalizeHostname(hostname);
  const lower = pathname.toLowerCase();
  let target: string | null = null;

  if (LEGACY_REDIRECTS[lower]) {
    target = LEGACY_REDIRECTS[lower];
  } else if (pathname.length > 1 && pathname.endsWith("/") && !pathname.startsWith("/api")) {
    const stripped = pathname.replace(/\/+$/, "") || "/";
    target = LEGACY_REDIRECTS[stripped.toLowerCase()] ?? stripped;
  }

  if (host === WWW_PRODUCTION_HOST) {
    const path = target && !/^https?:/.test(target) ? target : target ?? pathname;
    if (/^https?:/.test(path)) return `${path}${search}`;
    return `https://${FLOWPOINT_PRODUCTION_HOST}${path}${search}`;
  }
  return target ? `${target}${search}` : null;
}

export function legacyRedirects(req: Request, res: Response, next: NextFunction) {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const queryIndex = req.originalUrl.indexOf("?");
  const search = queryIndex === -1 ? "" : req.originalUrl.slice(queryIndex);
  const target = resolveLegacyRedirect(req.hostname, req.path, search);
  if (!target) return next();
  res.setHeader("Cache-Control", "public, max-age=3600");
  return res.redirect(301, target);
}
