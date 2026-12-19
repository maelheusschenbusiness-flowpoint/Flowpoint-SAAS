import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const styles = readFileSync(
  "client/src/components/home/flowpoint-landing/PublicAuditWidget.css",
  "utf8",
);
const landingStyles = readFileSync(
  "client/src/components/home/flowpoint-landing/LandingV2.css",
  "utf8",
);
const widgetSource = readFileSync(
  "client/src/components/home/flowpoint-landing/PublicAuditWidget.tsx",
  "utf8",
);
const pricingSource = readFileSync("client/src/pages/Pricing.tsx", "utf8");
const planSource = readFileSync("shared/public-audit.ts", "utf8");
const recommendationSource = readFileSync("server/public-audit-report.ts", "utf8");
const landingSource = readFileSync(
  "client/src/components/home/flowpoint-landing/LandingV2.tsx",
  "utf8",
);

test("audit form and report switch to a single-column layout on narrow screens", () => {
  const mobileRules = styles.match(
    /@media \(max-width: 640px\) \{([\s\S]*?)\n\}/,
  )?.[1];
  assert.ok(mobileRules, "a narrow-screen layout should be defined");
  assert.match(mobileRules, /\.fp-audit__input-row\s*\{\s*flex-direction:\s*column;/);
  assert.match(mobileRules, /\.fp-audit__input-row button\s*\{\s*width:\s*100%;/);
  assert.match(mobileRules, /\.fp-audit__category-list\s*\{\s*grid-template-columns:\s*1fr;/);
  assert.match(mobileRules, /\.fp-audit__recommendation\s*\{[^}]*flex-direction:\s*column;/);
  assert.match(mobileRules, /\.fp-audit__plan-comparison\s*\{\s*grid-template-columns:\s*1fr;/);
  assert.match(mobileRules, /\.fp-audit__plan-links\s*\{\s*display:\s*grid;/);
});

test("audit controls keep keyboard focus and respect reduced-motion settings", () => {
  assert.match(styles, /\.fp-audit :is\(button, a, summary\):focus-visible/);
  // The URL input is outlined once, by its wrapper (no duplicate focus ring).
  assert.match(styles, /\.fp-audit__input-wrap:focus-within \{[^}]*box-shadow/);
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)/);
});

test("audit results show evidence coverage, problem severity, and all plan CTAs", () => {
  assert.match(widgetSource, /report\.coverage\.measuredChecks/);
  assert.match(widgetSource, /action\.severity/);
  assert.match(widgetSource, /action\.evidence/);
  assert.match(widgetSource, /action\.impact/);
  assert.match(widgetSource, /action\.reason/);
  assert.match(widgetSource, /report\.recommendation\.comparisonPlans\.map/);
  assert.match(widgetSource, /View recommended plan/);
  assert.match(widgetSource, /href=\{report\.recommendation\.href\}/);
  assert.match(widgetSource, /translate="yes"/);
  assert.doesNotMatch(widgetSource, /signin\.html\?plan=/);
  assert.match(pricingSource, /id=\{`plan-\$\{plan\.name\.toLowerCase\(\)\}`\}/);
  assert.match(planSource, /href: "\/pricing#plan-standard"/);
  assert.match(planSource, /href: "\/pricing#plan-pro"/);
  assert.match(planSource, /href: "\/pricing#plan-ultra"/);
  assert.match(recommendationSource, /href: "\/pricing"/);
});

test("audit requests use the optional same-site gateway with credentials", () => {
  assert.match(landingSource, /VITE_PUBLIC_AUDIT_GATEWAY_URL/);
  assert.match(landingSource, /credentials:\s*"include"/);
  assert.match(landingSource, /publicAuditUrl\("\/api\/public-audit\/quota"\)/);
  assert.match(landingSource, /publicAuditUrl\("\/api\/public-audit"\)/);
});

test("homepage hero glow stays within the viewport", () => {
  const heroGlow = landingStyles.match(/\.fp2-hero::before\s*\{([^}]+)\}/)?.[1];
  assert.ok(heroGlow, "the hero glow should remain defined");
  assert.match(heroGlow, /\bright:\s*0(?:px)?\s*;/);
});
