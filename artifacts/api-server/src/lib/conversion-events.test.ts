/**
 * conversion-events.test.ts — le contrat du seul module qui emet les jalons de
 * conversion vers AI Lab.
 *
 * Ce que ces tests verrouillent : l'emission est en MEILLEUR EFFORT et ne
 * rejette jamais ; rien ne sort — pas meme un appel reseau — quand la mesure
 * n'est pas branchee ou que le jalon est invalide ; la requete porte exactement
 * les cinq champs attendus ; le secret et le `fp_lid` ne fuient pas au journal.
 * Aucun reseau reel : `fetch` est simule et la configuration est posee avec des
 * valeurs fictives, restaurees apres chaque test.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

vi.mock("./logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

import {
  stableEventId, jalonValide, conversionConfiguree, emitConversionEvent, envoyerJalon,
  SYNTHETIC_FP_LIDS, type ConversionEvent,
} from "./conversion-events.js";
import { logger } from "./logger.js";

/** Valeurs fictives : aucune ne designe un service ni un secret reel. */
const URL_FICTIVE = "https://ai-lab.invalid/jalons";
const SECRET_FICTIF = "secret-factice-de-jalons-de-test-0";
/** Exactement la longueur minimale admise, pour en eprouver la borne. */
const SECRET_32 = "secret-factice-de-32-caracteres!";
const FP_LID = "FpLidFactice_000000001";
const FP_LID_SYNTHETIQUE = [...SYNTHETIC_FP_LIDS][0] ?? "";

const jalon = (p: Partial<ConversionEvent> = {}): ConversionEvent => ({
  eventId: "jalon:0123456789abcdef", stage: "signup", source: "saas",
  fpLid: FP_LID, occurredAt: "2026-11-20T08:30:00.000Z", ...p,
});

function configurer(url = URL_FICTIVE, secret = SECRET_FICTIF): void {
  vi.stubEnv("AI_LAB_CONVERSION_URL", url);
  vi.stubEnv("CONVERSION_EVENT_SECRET", secret);
  vi.stubEnv("AI_LAB_CONVERSION_TIMEOUT_MS", "1500");
}

let appels: RequestInit[] = [];
let cibles: string[] = [];

/** Remplace `fetch` par une reponse — ou une panne — decidee par le test. */
function brancherFetch(repondre: () => Promise<Response>) {
  const faux = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    cibles.push(String(url)); appels.push(init ?? {});
    return repondre();
  });
  vi.stubGlobal("fetch", faux);
  return faux;
}
const repond = (status: number, corps: string) =>
  brancherFetch(async () => new Response(corps, { status }));

/** Tout ce que le module a journalise, a plat. */
const journal = () => [logger.debug, logger.info, logger.warn, logger.error]
  .flatMap((f) => vi.mocked(f).mock.calls).map((a) => JSON.stringify(a)).join(" | ");

beforeEach(() => {
  appels = []; cibles = [];
  vi.clearAllMocks(); configurer();
});

afterEach(() => {
  vi.unstubAllGlobals(); vi.unstubAllEnvs();
});

describe("stableEventId derive un identifiant stable sans divulguer le jeton", () => {
  it("rend le prefixe et 32 caracteres hexadecimaux, sans trace du jeton d'origine", () => {
    const jeton = "jeton-de-test-a-ne-pas-divulguer";
    expect(stableEventId("signup", jeton)).toMatch(/^signup:[0-9a-f]{32}$/);
    expect(stableEventId("signup", jeton)).not.toContain(jeton);
    expect(stableEventId("trial", "jeton-de-test")).toBe(stableEventId("trial", "jeton-de-test"));
    expect(stableEventId("trial", "jeton-de-test-a")).not.toBe(stableEventId("trial", "jeton-de-test-b"));
  });
});

describe("jalonValide refuse localement ce qu'AI Lab refuserait", () => {
  it("accepte un fp_lid de 22 caracteres, un eventId de 8 a 128 et un horodatage", () => {
    expect(FP_LID).toHaveLength(22);
    expect(jalonValide(jalon())).toBe(true);
    expect(jalonValide(jalon({ eventId: "a".repeat(8) }))).toBe(true);
    expect(jalonValide(jalon({ eventId: "a".repeat(128) }))).toBe(true);
  });
  it("refuse un fp_lid mal forme, un eventId hors bornes, un horodatage absent", () => {
    expect(jalonValide(jalon({ fpLid: "" }))).toBe(false);
    expect(jalonValide(jalon({ fpLid: "trop-court" }))).toBe(false);
    expect(jalonValide(jalon({ fpLid: `${FP_LID}X` }))).toBe(false);
    expect(jalonValide(jalon({ fpLid: "FpLidFactice.000000001" }))).toBe(false);
    expect(jalonValide(jalon({ eventId: "a".repeat(7) }))).toBe(false);
    expect(jalonValide(jalon({ eventId: "a".repeat(129) }))).toBe(false);
    expect(jalonValide(jalon({ occurredAt: "" }))).toBe(false);
  });
  it("refuse un fp_lid synthetique, qui ne doit jamais quitter le SaaS", () => {
    expect(FP_LID_SYNTHETIQUE).toHaveLength(22);
    expect(jalonValide(jalon({ fpLid: FP_LID_SYNTHETIQUE }))).toBe(false);
  });
});

describe("conversionConfiguree distingue un environnement branche d'un autre", () => {
  it("non configuree sans URL, avec un secret trop court, ou avec un schema inattendu", () => {
    const court = "secret-factice-trop-court";
    expect(court.length).toBeLessThan(32);
    configurer("", SECRET_FICTIF);
    expect(conversionConfiguree()).toBe(false);
    configurer(URL_FICTIVE, court);
    expect(conversionConfiguree()).toBe(false);
    configurer("ai-lab.invalid/jalons", SECRET_FICTIF);
    expect(conversionConfiguree()).toBe(false);
  });
  it("configuree avec une URL https et un secret de 32 caracteres", () => {
    expect(SECRET_32).toHaveLength(32);
    configurer(URL_FICTIVE, SECRET_32);
    expect(conversionConfiguree()).toBe(true);
  });
});

describe("rien ne sort quand il n'y a rien a envoyer", () => {
  it("not-configured sans configuration, et aucun appel reseau", async () => {
    const faux = repond(200, "{}");
    configurer("", "");
    expect(await envoyerJalon(jalon())).toEqual({ outcome: "not-configured" });
    expect(await emitConversionEvent(jalon())).toBe("not-configured");
    expect(faux).not.toHaveBeenCalled();
  });
  it("invalid-input pour un jalon invalide, et aucun appel reseau", async () => {
    const faux = repond(200, "{}");
    const mauvais = jalon({ fpLid: "pas-un-fp-lid" });
    expect(await envoyerJalon(mauvais)).toEqual({ outcome: "invalid-input" });
    expect(await emitConversionEvent(mauvais)).toBe("invalid-input");
    expect(faux).not.toHaveBeenCalled();
  });
});

describe("l'issue d'un envoi suit la reponse d'AI Lab", () => {
  it("une reponse 2xx vaut sent, et un corps non JSON reste un succes", async () => {
    repond(202, JSON.stringify({ recorded: true }));
    expect(await envoyerJalon(jalon())).toMatchObject({ outcome: "sent", status: 202 });
    expect(await emitConversionEvent(jalon())).toBe("sent");
    repond(200, "merci");
    expect(await envoyerJalon(jalon())).toMatchObject({ outcome: "sent", status: 200 });
  });
  it("une reponse 2xx qui annonce un doublon vaut duplicate", async () => {
    repond(200, JSON.stringify({ duplicate: true }));
    expect(await envoyerJalon(jalon())).toMatchObject({ outcome: "duplicate", status: 200 });
    expect(await emitConversionEvent(jalon())).toBe("duplicate");
  });
  it("une reponse 4xx ou 5xx vaut rejected, avec son statut", async () => {
    repond(400, JSON.stringify({ error: "unknown_fp_lid" }));
    expect(await envoyerJalon(jalon())).toEqual({ outcome: "rejected", status: 400 });
    expect(await emitConversionEvent(jalon())).toBe("rejected");
    repond(503, "service endormi");
    expect(await envoyerJalon(jalon())).toEqual({ outcome: "rejected", status: 503 });
  });
  it("une panne reseau ou un abandon par delai vaut unreachable, sans rejet", async () => {
    brancherFetch(() => Promise.reject(new TypeError("fetch failed")));
    expect(await envoyerJalon(jalon())).toEqual({ outcome: "unreachable" });
    expect(await emitConversionEvent(jalon())).toBe("unreachable");
    brancherFetch(() => Promise.reject(Object.assign(new Error("abandon"), { name: "TimeoutError" })));
    expect(await envoyerJalon(jalon(), 50)).toEqual({ outcome: "unreachable" });
  });
  it("meme un rejet qui n'est pas une Error ne remonte pas a l'appelant", async () => {
    brancherFetch(() => Promise.reject("panne inattendue"));
    await expect(emitConversionEvent(jalon())).resolves.toBe("unreachable");
  });
});

describe("ce qui sort du SaaS : la requete attendue, et rien au journal", () => {
  it("un POST vers l'URL configuree, le secret en en-tete, cinq champs au corps", async () => {
    repond(202, JSON.stringify({ recorded: true }));
    await emitConversionEvent(jalon({ stage: "paid", source: "stripe" }));
    expect(appels).toHaveLength(1);
    expect(cibles[0]).toBe(URL_FICTIVE);
    expect(appels[0]?.method).toBe("POST");
    const entetes = (appels[0]?.headers ?? {}) as Record<string, string>;
    expect(entetes["X-Flowpoint-Event-Secret"]).toBe(SECRET_FICTIF);
    const corps = JSON.parse(String(appels[0]?.body)) as Record<string, unknown>;
    expect(Object.keys(corps).sort()).toEqual(["event_id", "fp_lid", "occurred_at", "source", "stage"]);
    expect(corps).toEqual({
      event_id: "jalon:0123456789abcdef", stage: "paid", source: "stripe",
      fp_lid: FP_LID, occurred_at: "2026-11-20T08:30:00.000Z",
    });
  });
  it("ni le secret ni le fp_lid n'apparaissent au journal, succes comme echec", async () => {
    repond(202, JSON.stringify({ recorded: true }));
    await emitConversionEvent(jalon());
    repond(400, JSON.stringify({ error: "unknown_fp_lid" }));
    await emitConversionEvent(jalon());
    brancherFetch(() => Promise.reject(new TypeError("fetch failed")));
    await emitConversionEvent(jalon());
    const trace = journal();
    expect(trace).not.toBe("");
    expect(trace).not.toContain(SECRET_FICTIF);
    expect(trace).not.toContain(FP_LID);
  });
});
