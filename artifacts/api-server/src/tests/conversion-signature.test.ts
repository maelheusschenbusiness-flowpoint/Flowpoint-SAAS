/**
 * Signature HMAC horodatee des jalons : meme algorithme que le moteur
 * (`src/conversion_signature.py`), corps exact signe, secret jamais envoye seul.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { createHmac } from "node:crypto";

vi.mock("../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { envoyerJalon, signerCorps, SIGNATURE_HEADER } from "../lib/conversion-events.js";

const SECRET = "conversion-test-secret-at-least-32-characters";

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env["AI_LAB_CONVERSION_URL"];
  delete process.env["CONVERSION_EVENT_SECRET"];
});

describe("signature des jalons", () => {
  it("vecteur fixe identique au moteur Python", () => {
    const expected = createHmac("sha256", SECRET).update('1000000.{"a":1}').digest("hex");
    expect(signerCorps(SECRET, '{"a":1}', 1_000_000_000)).toBe(`t=1000000,v1=${expected}`);
  });

  it("chaque envoi signe le corps exact qu'il poste", async () => {
    process.env["AI_LAB_CONVERSION_URL"] = "http://127.0.0.1:1/events/conversion";
    process.env["CONVERSION_EVENT_SECRET"] = SECRET;
    let seen: { body: string; headers: Record<string, string> } | null = null;
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      seen = { body: String(init.body), headers: init.headers as Record<string, string> };
      return new Response("{}", { status: 202 });
    });
    const r = await envoyerJalon({ eventId: "stripe:evt_test_1:paid", stage: "paid", source: "stripe",
      fpLid: "TestLeadFp_0000000009Z", occurredAt: "2026-12-01T10:00:00.000Z" });
    expect(r.outcome).toBe("sent");
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(seen!.headers[SIGNATURE_HEADER]);
    expect(m).not.toBeNull();
    const again = createHmac("sha256", SECRET).update(`${m![1]}.${seen!.body}`).digest("hex");
    expect(m![2]).toBe(again);
    expect(Math.abs(Date.now() / 1000 - Number(m![1]))).toBeLessThan(5);
    // Aucune donnee personnelle dans le corps.
    expect(Object.keys(JSON.parse(seen!.body)).sort())
      .toEqual(["event_id", "fp_lid", "occurred_at", "source", "stage"]);
  });
});
