/**
 * SSRF : plages speciales que l'ancien classifieur de url-fetcher laissait passer (16/12/2026).
 * Chaque adresse ci-dessous permet d'atteindre, ou de viser, un reseau non public : NAT64 vers
 * 169.254.169.254, 6to4/Teredo (encapsulation IPv4), documentation, discard-only, relais 6to4.
 * Elles doivent etre refusees par le classifieur ET par pinnedRequest (moniteurs, crawler, agents).
 */
import { describe, it, expect, vi } from "vitest";
import { isPrivateIpv4Address, isPrivateIpv6Address, pinnedRequest } from "./url-fetcher.js";

const BLOQUEES_V6 = [
  "64:ff9b::a9fe:a9fe",          // NAT64 bien connu -> 169.254.169.254
  "64:ff9b::7f00:1",             // NAT64 -> 127.0.0.1
  "64:ff9b::808:808",            // NAT64 vers une IPv4 publique : bloque aussi (pas de NAT64 cote serveur)
  "64:ff9b:1::a00:1",            // NAT64 local (RFC 8215)
  "2002:a9fe:a9fe::1",           // 6to4 -> 169.254.169.254
  "2002:808:808::1",             // 6to4 vers IPv4 publique : encapsulation, bloquee
  "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
  "2001::1",                     // Teredo (forme compressee)
  "2001:db8::1",                 // documentation
  "2001:0db8:85a3::8a2e:370:7334", // documentation (forme non compressee)
  "3fff::1",                     // documentation (RFC 9637)
  "100::1",                      // discard-only
  "2001:2::1",                   // benchmarking
  "2001:10::1",                  // ORCHID
];
const PUBLIQUES_V6 = ["2606:4700:4700::1111", "2a00:1450:4007:80b::200e", "2001:4860:4860::8888"];

describe("url-fetcher : plages speciales IPv6", () => {
  it.each(BLOQUEES_V6)("%s est refusee par le classifieur", (a) => {
    expect(isPrivateIpv6Address(a)).toBe(true);
  });
  it.each(PUBLIQUES_V6)("%s (publique) reste autorisee", (a) => {
    expect(isPrivateIpv6Address(a)).toBe(false);
  });
});

describe("url-fetcher : relais 6to4 IPv4", () => {
  it("192.88.99.0/24 est refuse, bornes comprises", () => {
    for (const a of ["192.88.99.0", "192.88.99.1", "192.88.99.255"]) expect(isPrivateIpv4Address(a)).toBe(true);
  });
  it("les voisins publics restent autorises", () => {
    for (const a of ["192.88.98.255", "192.88.100.0", "8.8.8.8"]) expect(isPrivateIpv4Address(a)).toBe(false);
  });
});

describe("pinnedRequest : aucune connexion vers une plage speciale", () => {
  it.each([...BLOQUEES_V6.slice(0, 6), "192.88.99.1"])("resolution vers %s : refus avant toute connexion", async (a) => {
    const resolve = vi.fn(async () => [{ address: a, family: a.includes(":") ? 6 : 4 }]);
    await expect(pinnedRequest("https://moniteur.example.com/", new AbortController().signal, { resolve })).rejects.toThrow(/SSRF bloqu/);
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});
