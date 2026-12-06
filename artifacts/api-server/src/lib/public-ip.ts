/**
 * Classification d'adresses IP : "publique routable" ou non.
 * Liste blanche pour IPv6 (unicast global 2000::/3 hors plages speciales),
 * liste noire exhaustive pour IPv4. Utilisee par la garde SSRF des webhooks
 * (webhook-url.ts a l'enregistrement, safe-outbound-fetch.ts a la connexion).
 */
import net from "node:net";

/** [adresse, longueur de prefixe] des plages IPv4 non publiques. */
const V4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8],        // "ce reseau"
  ["10.0.0.0", 8],       // prive
  ["100.64.0.0", 10],    // CGNAT
  ["127.0.0.0", 8],      // loopback
  ["169.254.0.0", 16],   // link-local + metadata cloud (169.254.169.254)
  ["172.16.0.0", 12],    // prive
  ["192.0.0.0", 24],     // IETF protocol assignments
  ["192.0.2.0", 24],     // documentation
  ["192.88.99.0", 24],   // 6to4 relay (deprecie)
  ["192.168.0.0", 16],   // prive
  ["198.18.0.0", 15],    // benchmark
  ["198.51.100.0", 24],  // documentation
  ["203.0.113.0", 24],   // documentation
  ["224.0.0.0", 4],      // multicast
  ["240.0.0.0", 4],      // reserve + broadcast
];

export function ipv4ToInt(ip: string): number | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  let n = 0;
  for (let i = 1; i <= 4; i++) {
    const o = Number(m[i]);
    if (o > 255) return null;
    n = n * 256 + o;
  }
  return n;
}

export function isPublicIPv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  for (const [base, bits] of V4_BLOCKED) {
    const b = ipv4ToInt(base)!;
    const size = 2 ** (32 - bits);
    if (n >= b && n < b + size) return false;
  }
  return true;
}

/** Developpe une IPv6 en 8 groupes de 16 bits (null si invalide). */
export function parseIPv6(raw: string): number[] | null {
  let s = raw.toLowerCase().replace(/^\[|\]$/g, "");
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (!net.isIPv6(s)) return null;
  // Suffixe IPv4 embarque (::ffff:1.2.3.4)
  const m = s.match(/^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (m) {
    const n = ipv4ToInt(m[2]);
    if (n === null) return null;
    s = `${m[1]}${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups: string[];
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    groups = [...head, ...Array(fill).fill("0"), ...tail];
  } else groups = head;
  if (groups.length !== 8) return null;
  const out = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

function inV6(g: number[], prefix: number[], bits: number): boolean {
  for (let i = 0; i < 8 && bits > 0; i++, bits -= 16) {
    const take = Math.min(16, bits);
    const mask = (0xffff << (16 - take)) & 0xffff;
    if ((g[i]! & mask) !== (prefix[i]! & mask)) return false;
  }
  return true;
}

export function isPublicIPv6(ip: string): boolean {
  const g = parseIPv6(ip);
  if (!g) return false;
  // IPv4-mapped ::ffff:0:0/96 -> juger l'IPv4 embarquee
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return isPublicIPv4(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`);
  }
  // Liste blanche : unicast global 2000::/3 uniquement (exclut ::, ::1, fc00::/7, fe80::/10,
  // ff00::/8, IPv4-compatible ::a.b.c.d, NAT64 64:ff9b::/96 ...).
  if ((g[0]! & 0xe000) !== 0x2000) return false;
  const special: Array<[number[], number]> = [
    [[0x2001, 0, 0, 0, 0, 0, 0, 0], 23],         // 2001::/23 (Teredo, IETF, ORCHID...)
    [[0x2001, 0xdb8, 0, 0, 0, 0, 0, 0], 32],     // documentation
    [[0x2002, 0, 0, 0, 0, 0, 0, 0], 16],         // 6to4 (embarque une IPv4)
    [[0x3fff, 0, 0, 0, 0, 0, 0, 0], 20],         // documentation
    [[0x2620, 0x4f, 0x8000, 0, 0, 0, 0, 0], 48], // AS112
  ];
  return !special.some(([p, b]) => inV6(g, p, b));
}

/** true uniquement pour une IP litterale (v4/v6) publiquement routable. */
export function isPublicIp(ip: string): boolean {
  const s = ip.replace(/^\[|\]$/g, "");
  if (net.isIPv4(s)) return isPublicIPv4(s);
  if (net.isIPv6(s)) return isPublicIPv6(s);
  return false;
}
