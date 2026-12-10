import { beforeEach, describe, expect, it, vi } from "vitest";

const pinnedRequest = vi.hoisted(() => vi.fn());
vi.mock("./url-fetcher.js", async () => {
  const actual = await vi.importActual<typeof import("./url-fetcher.js")>("./url-fetcher.js");
  return { ...actual, pinnedRequest };
});

import { IPV6_LITERAL_WEBHOOK_ERROR, postWebhookPinned, validatePublicHttpsWebhook } from "./webhook-url-safety.js";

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

/** Cible webhook composée à partir d'un hôte de test (aucun hôte réel n'est écrit en dur). */
const SCHEME = "https:";
const webhookUrl = (host: string) => `${SCHEME}//${host}/hook`;

/**
 * Les destinations webhook en IPv6 littérale ne sont pas prises en charge : refus
 * explicite, avant toute résolution DNS et toute tentative de connexion.
 */
describe("validatePublicHttpsWebhook — IPv6 littérales", () => {
  let resolveCalls: string[];
  const spyResolve = async (hostname: string) => {
    resolveCalls.push(hostname);
    return ["93.184.216.34"];
  };
  beforeEach(() => {
    resolveCalls = [];
    pinnedRequest.mockReset();
  });

  it.each([
    ["publique", "2606:4700:4700::1111"],
    ["boucle locale", "::1"],
    ["non spécifiée", "::"],
    ["unique local", "fd00::1"],
    ["lien-local", "fe80::1"],
    ["multicast", "ff02::1"],
    ["IPv4 mappée (pointée)", "::ffff:127.0.0.1"],
    ["IPv4 mappée (hexadécimale)", "::ffff:7f00:1"],
    ["forme développée", "0:0:0:0:0:0:0:1"],
    ["majuscules", "2606:4700:4700::AAAA"],
    ["majuscules (lien-local)", "FE80::1"],
    ["zéros de tête", "fe80:0000:0000:0000:0000:0000:0000:0001"],
    ["zéros de tête (publique)", "2606:4700:4700:0000:0000:0000:0000:1111"],
  ])("refuse une IPv6 littérale %s sans résolution DNS", async (_label, address) => {
    const res = await validatePublicHttpsWebhook(webhookUrl(`[${address}]`), spyResolve);
    expect(res).toEqual({ ok: false, error: IPV6_LITERAL_WEBHOOK_ERROR });
    expect(resolveCalls).toEqual([]);
  });

  /**
   * Une forme que `new URL` refuse (identifiant de zone, IPv6 sans crochets) est
   * écartée dès l'analyse : le refus reste total et sans résolution DNS, mais le
   * message est alors « URL invalide ». L'assertion couvre exactement les deux
   * issues possibles, sans jamais accepter l'adresse.
   */
  const attendu = (raw: string) => {
    try { new URL(raw); } catch { return { ok: false, error: "URL invalide" }; }
    return { ok: false, error: IPV6_LITERAL_WEBHOOK_ERROR };
  };

  it("refuse une IPv6 littérale avec identifiant de zone si l'URL est analysable", async () => {
    const raw = webhookUrl("[fe80::1%25eth0]");
    expect(await validatePublicHttpsWebhook(raw, spyResolve)).toEqual(attendu(raw));
    expect(resolveCalls).toEqual([]);
  });

  it("refuse une IPv6 littérale sans crochets sans résolution DNS", async () => {
    const raw = webhookUrl("2606:4700:4700::1111");
    expect(await validatePublicHttpsWebhook(raw, spyResolve)).toEqual(attendu(raw));
    expect(resolveCalls).toEqual([]);
  });

  it("laisse inchangé le traitement des noms d'hôte", async () => {
    expect(await validatePublicHttpsWebhook(webhookUrl("hooks.example.com"), spyResolve))
      .toMatchObject({ ok: true });
    expect(resolveCalls).toEqual(["hooks.example.com"]);
  });
});

describe("postWebhookPinned — IPv6 littérales", () => {
  let resolveCalls: string[];
  const spyResolve = async (hostname: string) => {
    resolveCalls.push(hostname);
    return ["93.184.216.34"];
  };
  beforeEach(() => {
    resolveCalls = [];
    pinnedRequest.mockReset();
    pinnedRequest.mockResolvedValue({ statusCode: 200, incomingMessage: { destroy: () => {} } });
  });

  it.each([
    "[2606:4700:4700::1111]",
    "[::1]",
    "[::ffff:127.0.0.1]",
    "[fd00::1]",
  ])("refuse l'hôte %s sans résolveur ni requête épinglée", async host => {
    const res = await postWebhookPinned(webhookUrl(host), {
      headers: { "content-type": "application/json" },
      body: "{}",
      resolve: spyResolve,
    });
    expect(res).toEqual({ ok: false, error: IPV6_LITERAL_WEBHOOK_ERROR });
    expect(resolveCalls).toEqual([]);
    expect(pinnedRequest).not.toHaveBeenCalled();
  });

  it("envoie toujours vers un nom d'hôte public (contrôle du simulacre de requête)", async () => {
    const res = await postWebhookPinned(webhookUrl("hooks.example.com"), {
      headers: { "content-type": "application/json" },
      body: "{}",
      resolve: spyResolve,
    });
    expect(res).toMatchObject({ ok: true, statusCode: 200 });
    expect(resolveCalls).toEqual(["hooks.example.com"]);
    expect(pinnedRequest).toHaveBeenCalledTimes(1);
  });
});
