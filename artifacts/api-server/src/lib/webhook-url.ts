import net from "node:net";
import { isPublicIp } from "./public-ip.js";

/**
 * Validation d'une URL de webhook sortant (garde SSRF applicative).
 * Retourne un message d'erreur FR, ou null si l'URL est acceptable.
 * - https obligatoire quand httpsOnly (webhooks avances) ; sinon http/https.
 * - refuse loopback, adresses privees / link-local (IPv4 et IPv6) et noms internes.
 */
export function webhookUrlError(raw: unknown, opts: { httpsOnly?: boolean } = {}): string | null {
  if (typeof raw !== "string" || !raw.trim()) return "URL requise";
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return "URL invalide"; }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && !opts.httpsOnly)) {
    return opts.httpsOnly ? "HTTPS uniquement" : "Protocole non autorisé";
  }
  if (u.username || u.password) return "Identifiants dans l'URL interdits";
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return "URL invalide";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes(":") && !host.includes(".")) {
    return "Adresse interdite";
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224) {
      return "Adresse privée interdite";
    }
  }
  if (host.includes(":")) {
    const h = host.replace(/^::ffff:/, "");
    if (h === "::" || h === "::1" || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return "Adresse privée interdite";
    if (h !== host && /^(0|10|127)\./.test(h)) return "Adresse privée interdite";
  }
  // URL() normalise decimal/octal/hexa/abrege en IPv4 pointee ; on juge l'IP litterale finale.
  if (net.isIP(host) && !isPublicIp(host)) return "Adresse privée interdite";
  if (u.port && !(u.protocol === "https:" ? [443, 8443] : [80, 8080]).includes(Number(u.port))) return "Port non autorisé";
  return null;
}
