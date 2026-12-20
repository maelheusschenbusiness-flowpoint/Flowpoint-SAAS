import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");
const copies = { export: read("flowpoint-export/dashboard.js"), src: readFileSync(new URL("../../../../src/frontend/dashboard.js", import.meta.url), "utf8") };

describe("AI Content Strategist : cablage du panneau", () => {
  for (const [name, source] of Object.entries(copies)) {
    it(`dashboard.js (${name}) : carte ouvrable, route auto-rendue, garde d'add-on, ouverture`, () => {
      expect(source).toMatch(/key:'aiContentStrategist', openFn:'fpOpenAiContentStrategist'/);
      expect(source).toContain("'ai-content-strategist',");
      expect(source).toContain("window.fpAddonGate(root, 'aiContentStrategist')");
      expect(source).toContain("window.fpOpenAiContentStrategist = function");
    });
  }
  it("le panneau appelle les routes réelles et est chargé par dashboard.html", () => {
    const panel = read("flowpoint-export/ai-content-strategist-addon.js");
    expect(panel).toContain("FP_ADDON_RENDERERS.aiContentStrategist");
    expect(panel).toContain('"/api/content-strategist"');
    expect(panel).toContain('"/api/content-strategist/generate"');
    expect(read("flowpoint-export/dashboard.html")).toContain("ai-content-strategist-addon.js");
  });
  it("pricing.html : carte achetable Pro/Ultra, plus « Bientôt »", () => {
    const pricing = read("flowpoint-export/pricing.html");
    expect(pricing).toContain(`data-addon-key="aiContentStrategist" data-addon-state="available"`);
    expect(pricing).toContain("addToCart(this,'aiContentStrategist',false)");
  });
});
