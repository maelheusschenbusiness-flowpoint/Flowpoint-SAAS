import { beforeEach, describe, expect, it, vi } from "vitest";

/** pinnedRequest est simulé : aucun test de ce fichier n'ouvre de connexion réseau réelle. */
const pinnedRequestMock = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error("pinnedRequest ne doit pas être appelé");
  }),
);
vi.mock("./url-fetcher.js", async importOriginal => {
  // Les classifieurs d'adresses restent les vrais : seule la requête réseau est simulée.
  const actual = await importOriginal<typeof import("./url-fetcher.js")>();
  return { ...actual, pinnedRequest: pinnedRequestMock };
});

import { literalIpv6RejectionReason, postWebhookPinned, validatePublicHttpsWebhook } from "./webhook-url-safety.js";

const IPV6_NON_SUPPORTEE = "Les adresses IPv6 littérales ne sont pas prises en charge pour les webhooks";

describe("validatePublicHttpsWebhook", () => {
  const publicDns = async () => ["93.184.216.34"];
  it("accepts a public HTTPS URL", async () => {
    expect(await validatePublicHttpsWebhook("https://hooks.example.com/abc", publicDns))
      .toMatchObject({ ok: true, url: "https://hooks.example.com/abc" });
  });
  it.each([
    "http://hooks.example.com",
    "https://localhost/hook",
    "https://127.0.0.1/hook",
    "https://10.0.0.8/hook",
    "https://user:pass@hooks.example.com/hook",
  ])("rejects unsafe target %s", async url => {
    expect((await validatePublicHttpsWebhook(url, publicDns)).ok).toBe(false);
  });
  it("rejects DNS names resolving to private addresses", async () => {
    expect((await validatePublicHttpsWebhook("https://hooks.example.com", async () => ["93.184.216.34", "192.168.1.2"])).ok).toBe(false);
  });
});

/**
 * Régression : sur la base, url.hostname gardait les crochets, isIP() rendait 0 et l'hôte
 * crocheté partait au résolveur DNS ; le refus dépendait de l'échec de cette résolution
 * (« Le nom d’hôte ne peut pas être résolu »). Résultat observé sur la base pour les deux cas
 * particuliers : IPv6 avec identifiant de zone entre crochets → refus « URL invalide » (URL non
 * analysable) ; IPv6 sans crochets → literalIpv6RejectionReason n'existe pas (TypeError).
 */
describe("literal IPv6 webhook targets", () => {
  const PROTO = "https:";
  /** Construit l'URL de test sans écrire de littéral « schéma + hôte crocheté ». */
  const webhookUrl = (address: string) => `${PROTO}//[${address}]/hook`;
  const literalesIpv6 = [
    "2606:4700:4700::1111",
    "::1",
    "::",
    "fd00::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:0:0:1",
    "FD00::1",
    "2606:4700:4700::ABCD",
    "2606:4700:4700:0000:0000:0000:0000:1111",
  ];

  beforeEach(() => {
    pinnedRequestMock.mockClear();
  });

  it.each(literalesIpv6)("rejects the bracketed literal IPv6 %s before any DNS call", async address => {
    const resolve = vi.fn(async () => ["93.184.216.34"]);
    expect(await validatePublicHttpsWebhook(webhookUrl(address), resolve))
      .toEqual({ ok: false, error: IPV6_NON_SUPPORTEE });
    expect(resolve).not.toHaveBeenCalled();
    expect(pinnedRequestMock).not.toHaveBeenCalled();
  });

  it.each([...literalesIpv6, "fe80::1%eth0", "fe80::1%25eth0"])(
    "rejects the bracket-less literal IPv6 %s at the hostname form check",
    address => {
      expect(literalIpv6RejectionReason(address)).toBe(IPV6_NON_SUPPORTEE);
    },
  );

  it("decides on the raw hostname form, without stripping any zone identifier", () => {
    // Aucune normalisation avant la décision : une écriture zonée ou partielle est refusée telle quelle.
    expect(literalIpv6RejectionReason("[fe80::1%25eth0]")).toBe(IPV6_NON_SUPPORTEE);
    expect(literalIpv6RejectionReason("[2606:4700:4700::1111")).toBe(IPV6_NON_SUPPORTEE);
    // IPv4 et noms d'hôte (ni crochet ni « : ») restent inchangés : la surface réseau est la même.
    expect(literalIpv6RejectionReason("93.184.216.34")).toBeNull();
    expect(literalIpv6RejectionReason("hooks.example.com")).toBeNull();
  });

  it("rejects a zone-identified literal IPv6 URL without DNS call or connection", async () => {
    const resolve = vi.fn(async () => ["93.184.216.34"]);
    const result = await validatePublicHttpsWebhook(webhookUrl("fe80::1%25eth0"), resolve);
    expect(result.ok).toBe(false);
    // URL analysable → message IPv6 ; sinon le refus d'URL invalide existant s'applique.
    if (!result.ok) expect([IPV6_NON_SUPPORTEE, "URL invalide"]).toContain(result.error);
    expect(resolve).not.toHaveBeenCalled();
    expect(pinnedRequestMock).not.toHaveBeenCalled();
    expect(literalIpv6RejectionReason("fe80::1%25eth0")).toBe(IPV6_NON_SUPPORTEE);
  });

  it("postWebhookPinned refuses a literal IPv6 target without resolver or request", async () => {
    const resolve = vi.fn(async () => ["93.184.216.34"]);
    expect(await postWebhookPinned(webhookUrl("2606:4700:4700::1111"), {
      headers: { "content-type": "application/json" },
      body: "{}",
      resolve,
    })).toEqual({ ok: false, error: IPV6_NON_SUPPORTEE });
    expect(resolve).not.toHaveBeenCalled();
    expect(pinnedRequestMock).not.toHaveBeenCalled();
  });

  it("keeps hostnames resolving to public IPv6 accepted (unchanged network surface)", async () => {
    const resolve = vi.fn(async () => ["2606:4700:4700::1111"]);
    expect(await validatePublicHttpsWebhook("https://hooks.example.com/hook", resolve))
      .toMatchObject({ ok: true, addresses: ["2606:4700:4700::1111"] });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["10.0.0.8"],
    ["fd00::1"],
  ])("refuses on the delivery path a valid hostname resolving to %s", async address => {
    const resolve = vi.fn(async () => [address]);
    expect(await postWebhookPinned("https://hooks.example.com/hook", {
      headers: { "content-type": "application/json" },
      body: "{}",
      resolve,
    })).toEqual({ ok: false, error: "L’hôte doit résoudre uniquement vers des adresses publiques" });
    expect(resolve).toHaveBeenCalledTimes(1);
    // Le contrôle de forme ne vaut pas autorisation : le nom d'hôte est syntaxiquement valide.
    expect(literalIpv6RejectionReason("hooks.example.com")).toBeNull();
    expect(pinnedRequestMock).not.toHaveBeenCalled();
  });
});
