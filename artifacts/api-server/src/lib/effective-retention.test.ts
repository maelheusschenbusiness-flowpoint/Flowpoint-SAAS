import { describe, expect, it } from "vitest";
import { effectiveRetentionDays } from "./plans.js";

describe("effectiveRetentionDays", () => {
  it("donne la retention du plan sans pack", () => {
    expect(effectiveRetentionDays("standard", {})).toBe(30);
    expect(effectiveRetentionDays("pro", {})).toBe(90);
    expect(effectiveRetentionDays("ultra", {})).toBe(365);
  });
  it("retention90d releve Standard a 90 jours", () => {
    expect(effectiveRetentionDays("standard", { retention90d: true })).toBe(90);
  });
  it("retention365d releve Standard et Pro a 365 jours, et prime sur retention90d", () => {
    expect(effectiveRetentionDays("standard", { retention365d: true })).toBe(365);
    expect(effectiveRetentionDays("pro", { retention90d: true, retention365d: true })).toBe(365);
  });
  it("ne reduit jamais la retention d'un plan superieur", () => {
    expect(effectiveRetentionDays("ultra", { retention90d: true })).toBe(365);
  });
  it("plan inconnu : repli Standard", () => {
    expect(effectiveRetentionDays("???", {})).toBe(30);
  });
});
