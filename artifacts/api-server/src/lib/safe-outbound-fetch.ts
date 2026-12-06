/**
 * Client HTTP sortant securise pour les webhooks (SSRF / DNS rebinding / redirections).
 *
 * - Resolution DNS explicite (all:true) ; refus si UNE seule adresse n'est pas publique.
 * - Connexion a l'adresse DEJA validee (lookup epingle) : aucune seconde resolution, donc pas de
 *   TOCTOU. Host et SNI restent ceux de l'URL d'origine (le TLS valide le vrai nom).
 * - Redirections suivies a la main (max 3, https seulement), chaque saut est revalide en entier.
 * - Ports limites, delai global, plafond de taille de reponse, aucun cookie ni identifiant.
 * - En-tetes sensibles retires lors d'une redirection cross-origin.
 * - Les messages d'erreur (`message`) sont generiques ; le detail interne est dans `detail` (logs).
 */
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { LookupFunction } from "node:net";
import { isPublicIp } from "./public-ip.js";
import { webhookUrlError } from "./webhook-url.js";

export type SafeFetchErrorCode =
  | "blocked" | "dns" | "redirect" | "timeout" | "too_large" | "network" | "invalid";

const PUBLIC_MESSAGES: Record<SafeFetchErrorCode, string> = {
  blocked: "Adresse de destination non autorisée",
  invalid: "URL de destination invalide",
  dns: "Destination introuvable",
  redirect: "Redirection non autorisée",
  timeout: "Délai d'attente dépassé",
  too_large: "Réponse trop volumineuse",
  network: "Destination injoignable",
};

export class SafeFetchError extends Error {
  readonly code: SafeFetchErrorCode;
  /** Detail interne (ne jamais renvoyer au client). */
  readonly detail: string;
  constructor(code: SafeFetchErrorCode, detail = "") {
    super(PUBLIC_MESSAGES[code]);
    this.name = "SafeFetchError";
    this.code = code;
    this.detail = detail;
  }
}

export interface ResolvedAddress { address: string; family: number }
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface SafeFetchDeps {
  /** Resolveur DNS (tests : mock). Defaut dns.lookup all:true. */
  resolve?: Resolver;
  /** Tests uniquement : adresse reellement contactee a la place de l'IP validee. */
  connectTo?: (validated: ResolvedAddress, url: URL) => ResolvedAddress & { port?: number };
  /** Tests uniquement : options TLS supplementaires (ca). */
  tls?: { ca?: string | Buffer };
}

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;          // delai global (defaut 10 s)
  maxResponseBytes?: number;   // defaut 1 MiB
  maxRedirects?: number;       // defaut 3 (plafonne a 3)
  /** Autorise http:// pour la requete initiale (jamais pour une redirection). */
  allowHttp?: boolean;
  signal?: AbortSignal;
}

export interface SafeFetchResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  /** URL finale apres redirections. */
  url: string;
  redirects: number;
}

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_BYTES = 1024 * 1024;
export const MAX_REDIRECTS = 3;
const ALLOWED_PORTS_HTTPS = new Set([443, 8443]);
const ALLOWED_PORTS_HTTP = new Set([80, 8080]);

export function isAllowedPort(protocol: string, port: string): boolean {
  if (protocol === "https:") return port === "" || ALLOWED_PORTS_HTTPS.has(Number(port));
  if (protocol === "http:") return port === "" || ALLOWED_PORTS_HTTP.has(Number(port));
  return false;
}

const defaultResolve: Resolver = async (hostname) => {
  const r = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return r.map((a) => ({ address: a.address, family: a.family }));
};

function bareHost(u: URL): string {
  return u.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
}

/** Valide l'URL (schema, port, forme) puis resout et valide TOUTES les adresses. */
async function resolveAndValidate(u: URL, httpsOnly: boolean, resolve: Resolver): Promise<ResolvedAddress[]> {
  const urlErr = webhookUrlError(u.toString(), { httpsOnly });
  if (urlErr) throw new SafeFetchError("blocked", `url: ${urlErr}`);
  if (!isAllowedPort(u.protocol, u.port)) throw new SafeFetchError("blocked", `port ${u.port}`);
  const host = bareHost(u);
  if (net.isIP(host)) {
    if (!isPublicIp(host)) throw new SafeFetchError("blocked", `ip litterale ${host}`);
    return [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
  }
  let addrs: ResolvedAddress[];
  try { addrs = await resolve(host); }
  catch (e) { throw new SafeFetchError("dns", `${host}: ${(e as Error).message}`); }
  if (!addrs || addrs.length === 0) throw new SafeFetchError("dns", `${host}: aucune adresse`);
  for (const a of addrs) {
    if (!isPublicIp(a.address)) throw new SafeFetchError("blocked", `${host} -> ${a.address}`);
  }
  return addrs;
}

const SENSITIVE_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie)$|auth|token|secret|key|signature|password|credential/i;

function stripForRedirect(h: Record<string, string>, crossOrigin: boolean, dropBody: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    const lk = k.toLowerCase();
    if (lk === "host" || lk === "cookie" || lk === "content-length") continue;
    if (dropBody && (lk === "content-type" || lk === "content-encoding")) continue;
    if (crossOrigin && SENSITIVE_HEADER_RE.test(lk)) continue;
    out[k] = v;
  }
  return out;
}

function singleRequest(
  u: URL, addrs: ResolvedAddress[], method: string, headers: Record<string, string>,
  body: string | Buffer | undefined, maxBytes: number, deadline: number, signal: AbortSignal | undefined,
  deps: SafeFetchDeps,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const isHttps = u.protocol === "https:";
    const host = bareHost(u);
    const pinned = addrs[0]!;
    const target: ResolvedAddress & { port?: number } = deps.connectTo ? deps.connectTo(pinned, u) : pinned;
    // Lookup epingle : renvoie toujours l'IP validee, jamais de nouvelle resolution.
    const lookup = ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => {
      if (o && o.all) cb(null, [{ address: target.address, family: target.family }]);
      else cb(null, target.address, target.family);
    }) as unknown as LookupFunction;

    // Host explicite = authority de l'URL d'origine (jamais l'IP ni un port de test).
    const hdrs: Record<string, string> = { ...headers, Host: u.host, Connection: "close" };
    if (body !== undefined) hdrs["Content-Length"] = String(Buffer.byteLength(body));
    const lib = isHttps ? https : http;
    const remaining = Math.max(1, deadline - Date.now());
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: () => void = () => {};
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const req = lib.request({
      protocol: u.protocol,
      hostname: host,
      port: target.port ?? (u.port || (isHttps ? 443 : 80)),
      path: `${u.pathname}${u.search}`,
      method,
      headers: hdrs,
      lookup,
      agent: false,
      ...(isHttps && !net.isIP(host) ? { servername: host } : {}),
      ...(isHttps && deps.tls?.ca ? { ca: deps.tls.ca } : {}),
    } as https.RequestOptions, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (c: Buffer) => {
        total += c.length;
        if (total > maxBytes) {
          finish(() => reject(new SafeFetchError("too_large", `>${maxBytes}`)));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => finish(() => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })));
      res.on("error", (e) => finish(() => reject(new SafeFetchError("network", e.message))));
    });
    timer = setTimeout(() => { finish(() => reject(new SafeFetchError("timeout", "deadline"))); req.destroy(); }, remaining);
    onAbort = () => { finish(() => reject(new SafeFetchError("timeout", "aborted"))); req.destroy(); };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    req.on("error", (e) => finish(() => reject(new SafeFetchError("network", e.message))));
    req.end(body);
  });
}

export async function safeOutboundFetch(
  rawUrl: string, opts: SafeFetchOptions = {}, deps: SafeFetchDeps = {},
): Promise<SafeFetchResponse> {
  const resolve = deps.resolve ?? defaultResolve;
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = Math.min(opts.maxRedirects ?? MAX_REDIRECTS, MAX_REDIRECTS);
  const deadline = Date.now() + timeoutMs;

  let u: URL;
  try { u = new URL(String(rawUrl).trim()); } catch { throw new SafeFetchError("invalid", "parse"); }
  let method = (opts.method ?? "GET").toUpperCase();
  let body = opts.body;
  let headers: Record<string, string> = { ...(opts.headers ?? {}) };
  // Jamais de cookie ni de Host force par l'appelant.
  for (const k of Object.keys(headers)) if (/^(cookie|host)$/i.test(k)) delete headers[k];

  for (let hop = 0; ; hop++) {
    const httpsOnly = hop > 0 || !opts.allowHttp;
    const left = deadline - Date.now();
    if (left <= 0) throw new SafeFetchError("timeout", "deadline avant resolution");
    let t: NodeJS.Timeout | undefined;
    let addrs: ResolvedAddress[];
    try {
      addrs = await Promise.race([
        resolveAndValidate(u, httpsOnly, resolve),
        new Promise<never>((_, rej) => { t = setTimeout(() => rej(new SafeFetchError("timeout", "dns")), left); }),
      ]);
    } finally { if (t) clearTimeout(t); }

    const res = await singleRequest(u, addrs, method, headers, body, maxBytes, deadline, opts.signal, deps);

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers["location"];
      if (!loc || typeof loc !== "string") throw new SafeFetchError("redirect", "location absente");
      if (hop >= maxRedirects) throw new SafeFetchError("redirect", "trop de sauts");
      let next: URL;
      try { next = new URL(loc, u); } catch { throw new SafeFetchError("redirect", "location invalide"); }
      if (next.protocol !== "https:") throw new SafeFetchError("redirect", `schema ${next.protocol}`);
      const cross = next.origin !== u.origin;
      const toGet = res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST");
      if (toGet) { method = "GET"; body = undefined; }
      headers = stripForRedirect(headers, cross, toGet);
      u = next;
      continue;
    }

    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      headers: res.headers as Record<string, string | string[] | undefined>,
      body: res.body,
      url: u.toString(),
      redirects: hop,
    };
  }
}

/** Message sur a renvoyer au client pour n'importe quelle erreur sortante. */
export function publicOutboundError(err: unknown): string {
  return err instanceof SafeFetchError ? err.message : PUBLIC_MESSAGES.network;
}
