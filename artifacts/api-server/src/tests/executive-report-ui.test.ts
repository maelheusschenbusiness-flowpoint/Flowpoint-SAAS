import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dashboards = [
  ["source", resolve(process.cwd(), "../../src/frontend/dashboard.js")],
  ["served", resolve(process.cwd(), "../flowpoint-export/dashboard.js")],
] as const;

describe("AI Executive Reporting UI", () => {
  it.each(dashboards)("supports a bounded subject and saved report consultation in the %s dashboard", (_name, path) => {
    const dashboard = readFileSync(path, "utf8");
    expect(dashboard).toContain('id="fp-ai-exec-subject"');
    expect(dashboard).toContain('maxlength="120"');
    expect(dashboard).toContain("JSON.stringify({ subject })");
    expect(dashboard).toContain("window.fpViewExecutiveReport");
    expect(dashboard).toContain("window._fpReportsAPI.downloadPdf(this.dataset.reportId,this.dataset.reportName)");
  });

  it.each(dashboards)("does not show synthetic executive scores when measurements are missing in the %s dashboard", (_name, path) => {
    const dashboard = readFileSync(path, "utf8");
    const start = dashboard.indexOf("const _hasAiExecutive");
    const end = dashboard.indexOf("if (sub === 'seo')", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const executive = dashboard.slice(start, end);
    for (const inventedValue of ["72/100", "74/100", "48/100", "88/100", "2.8x", "+12 clients/mois", "+400 sessions/mois", "+14 pts en 4 mois"]) {
      expect(executive).not.toContain(inventedValue);
    }
  });

  it.each(dashboards)("shows only persisted reports in the %s report overview", (_name, path) => {
    const dashboard = readFileSync(path, "utf8");
    const start = dashboard.indexOf("function renderReports() {");
    const end = dashboard.indexOf("if (sub === 'exec')", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const overview = dashboard.slice(start, end);
    expect(overview).not.toContain("PREVIEW_MODE");
    expect(overview).not.toContain("_DEMO_AR");
    expect(overview).not.toContain("Math.random()");
    expect(overview).toContain("template_key:r.template_key||r.templateKey||null");
  });

  it("keeps the executive and GBP posting blocks identical in both dashboards", () => {
    const [a, b] = dashboards.map(([, path]) => readFileSync(path, "utf8"));
    const block = (s: string) => s.slice(s.indexOf("function renderReports() {"), s.indexOf("if (sub === 'seo')", s.indexOf("function renderReports() {")));
    expect(block(a)).toBe(block(b));
    const gbp = (s: string) => s.slice(s.indexOf("window._fpRenderGBPPostsPanel = function"), s.indexOf("// FP LOCAL MAPS API"));
    expect(gbp(a)).toBe(gbp(b));
  });
});
