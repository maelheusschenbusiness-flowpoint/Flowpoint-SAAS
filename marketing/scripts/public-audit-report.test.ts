import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import type { PublicAuditReport } from "../shared/public-audit";

// Bundles the widget (React included, CSS ignored) so it can be rendered to static markup without a DOM.
const root = path.resolve(import.meta.dirname, "..");
const bundled = buildSync({
  stdin: {
    contents: `
      import React from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import Widget from "./client/src/components/home/flowpoint-landing/PublicAuditWidget";
      export function render(props) { return renderToStaticMarkup(React.createElement(Widget, props)); }
    `,
    resolveDir: root,
    loader: "tsx",
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
  loader: { ".css": "empty" },
  alias: { "@shared": path.join(root, "shared") },
  logLevel: "silent",
});
const mod: { exports: { render: (props: Record<string, unknown>) => string } } = { exports: { render: () => "" } };
new Function("module", "exports", "require", bundled.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url));
const render = mod.exports.render;

const CATEGORIES = [
  ["seo", "SEO"], ["performance", "Performance"], ["accessibility", "Accessibility"], ["security", "Security & Trust"],
  ["mobile", "Mobile Experience"], ["conversion", "Conversion & UX"], ["technical", "Technical Health"], ["content", "Content Quality"],
] as const;
const STATUSES = ["passed", "failed", "warning", "not_measured"] as const;

// TEST fixture: one check per status in every category.
function testReport(overallScore: number | null = 72): PublicAuditReport {
  const categories = CATEGORIES.map(([key, title]) => ({
    key, title, score: 72, status: "partial" as const,
    coverage: { measuredChecks: 3, totalChecks: 4 },
    summary: `TEST summary ${title}`,
    checks: STATUSES.map((status) => ({
      id: `${key}-${status}`, title: `TEST ${title} ${status}`, status, severity: "medium" as const,
      evidence: `TEST evidence ${status}`, explanation: "TEST explanation", impact: "TEST impact",
      recommendation: "TEST recommendation", priority: 3, difficulty: "easy" as const,
    })),
  }));
  return {
    url: "https://example.test/", finalUrl: "https://example.test/", checkedAt: "2026-01-01T10:00:00.000Z",
    overallScore,
    coverage: { measuredChecks: 24, totalChecks: 32, scoredCategories: 8, totalCategories: 8 },
    categories,
    actionPlan: [{ title: "TEST action", category: "SEO", priority: 1, severity: "high", evidence: "TEST detected", explanation: "TEST why", impact: "TEST impact", difficulty: "moderate", reason: "TEST reason" }],
    recommendation: { status: "recommended", plan: "Standard", priceEur: 29, reasons: ["TEST reason"], features: ["Automated SEO audits"], href: "/pricing#plan-standard",
      comparisonPlans: [{ plan: "Standard", priceEur: 29, href: "/pricing#plan-standard", monthlyLimits: { audits: 30, monitors: 10, pdfReports: 30 }, features: [] }] },
    quota: { remaining: 2, limit: 3, resetAt: "2026-01-02T00:00:00.000Z" },
  };
}

const base = {
  variant: "hero", onSubmit: async () => undefined, isLoading: false, report: null, error: null,
  quotaRemaining: 2, quota: { remaining: 2, limit: 3, resetAt: "2026-01-02T00:00:00.000Z" },
  signupHref: "https://app.flowpoint.pro/signin.html", onSignupClick: () => undefined,
};

test("initial state keeps the pre-launch markup (no active layout, no report)", () => {
  const html = render(base);
  assert.doesNotMatch(html, /fp-audit--active/);
  assert.doesNotMatch(html, /fp-report/);
  assert.match(html, /Run free audit/);
});

test("report renders the circular gauge with an accessible value", () => {
  const html = render({ ...base, report: testReport(72) });
  assert.match(html, /class="fp-audit fp-audit--hero fp-audit--active"/);
  assert.match(html, /role="img" aria-label="Overall score 72 out of 100, Fair"/);
  assert.match(html, /<svg[^>]*aria-hidden="true"/);
  assert.match(html, /fp-gauge__value/);
});

test("a missing overall score is stated rather than invented", () => {
  const html = render({ ...base, report: testReport(null) });
  assert.match(html, /Overall score not available/);
  assert.match(html, /Not scored/);
});

test("all eight categories are rendered with title, score, summary and coverage", () => {
  const html = render({ ...base, report: testReport() });
  assert.equal((html.match(/class="fp-cat fp-tone--/g) ?? []).length, 8);
  for (const [, title] of CATEGORIES) assert.ok(html.includes(title.replace("&", "&amp;")), title);
  assert.match(html, /3 of 4 checks measured/);
  assert.match(html, /24 of 32 checks measured/);
  assert.match(html, /What was not measured/);
});

test("the four statuses have explicit text labels and icons, not colour alone", () => {
  const html = render({ ...base, report: testReport() });
  for (const label of ["Passed", "Failed", "Warning", "Not measured"]) {
    assert.match(html, new RegExp(`fp-status-badge fp-status-badge--[a-z_]+">${label}<`));
  }
  assert.match(html, /fp-status-icon--failed/);
});

test("check accordions use button + aria-expanded + aria-controls with a matching panel", () => {
  const html = render({ ...base, report: testReport() });
  const toggles = html.match(/<button type="button" class="fp-check__toggle"[^>]*>/g) ?? [];
  assert.equal(toggles.length, 32);
  const first = toggles[0];
  assert.match(first, /aria-expanded="false"/);
  const controls = first.match(/aria-controls="([^"]+)"/)?.[1];
  assert.ok(controls);
  assert.ok(html.includes(`id="${controls}"`));
  assert.match(html, new RegExp(`id="${controls}"[^>]*hidden`));
  assert.match(html, /<h6 class="fp-check__heading"><button/);
});

test("status filters expose pressed state and counts", () => {
  const html = render({ ...base, report: testReport() });
  assert.match(html, /role="group" aria-label="Filter checks by result"/);
  assert.match(html, /aria-pressed="true"[^>]*><span>All checks<\/span><b>32<\/b>/);
});

test("loading shows an honest indeterminate state without any percentage", () => {
  const html = render({ ...base, isLoading: true });
  assert.match(html, /Checking your website/);
  assert.match(html, /role="status"/);
  assert.match(html, /aria-busy="true"/);
  const visibleText = html.replace(/<[^>]*>/g, " ");
  assert.doesNotMatch(visibleText, /\d\s?%/);
  assert.doesNotMatch(html, /aria-valuenow|role="progressbar"/);
});

test("privacy notice, cookie lifetime, IP key and limits stay visible; quota is presented", () => {
  const html = render({ ...base, report: testReport() });
  for (const text of [
    "A signed visitor cookie lasts 48 hours",
    "protected key based on your IP, not your raw IP",
    "3 audits per visitor, 5 per shared public IP and 10 total per UTC day",
    "No signup required",
    "2 of 3 free audits left today",
  ]) assert.ok(html.includes(text), text);
  assert.match(html, /Resets Jan 2, 2026, 12:00 AM UTC/);
});

test("trial CTAs are present, external links never gate the report", () => {
  const html = render({ ...base, report: testReport() });
  assert.equal((html.match(/Start my 14-day trial/g) ?? []).length, 3);
  assert.match(html, /href="https:\/\/app\.flowpoint\.pro\/signin\.html"/);
  // The full report content is in the same render, with no CTA clicked and no form to fill.
  assert.match(html, /Detailed checks/);
  assert.match(html, /Suggested priorities/);
  assert.doesNotMatch(html, /inert|aria-disabled="true"/);
  assert.match(html, /View recommended plan/);
});

test("results announce themselves through a polite live region", () => {
  const html = render({ ...base, report: testReport() });
  assert.match(html, /class="fp-audit__sr" role="status" aria-live="polite"[^>]*>Audit complete\. Overall score 72 out of 100\. 24 of 32 checks measured\./);
  assert.match(html, /<h3 tabindex="-1"/);
});
