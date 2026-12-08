import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dashboards = [
  ["source", resolve(process.cwd(), "../../src/frontend/dashboard.js")],
  ["served", resolve(process.cwd(), "../flowpoint-export/dashboard.js")],
] as const;

describe("Panneau Previsions : Ultra OU add-on aiForecasting actif", () => {
  it.each(dashboards)("utilise me.addons.aiForecasting (%s)", (_n, path) => {
    const d = readFileSync(path, "utf8");
    expect(d).toContain("const _fcEntitled = isUltra || !!(STATE.me?.addons?.aiForecasting);");
    expect(d).toContain("${_fcEntitled && _hasForecast");
    expect(d).toContain("Forecasting Lab — Ultra ou add-on AI Forecasting requis");
  });

  it("les deux dashboards ont le meme bloc", () => {
    const [a, b] = dashboards.map(([, p]) => readFileSync(p, "utf8")) as [string, string];
    const pick = (s: string) => s.slice(s.indexOf("const _fcEntitled"), s.indexOf("const _fcEntitled") + 400);
    expect(pick(a)).toBe(pick(b));
  });
});
