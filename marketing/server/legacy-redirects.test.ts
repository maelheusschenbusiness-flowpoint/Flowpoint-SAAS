import test from "node:test";
import assert from "node:assert/strict";
import { LEGACY_REDIRECTS, resolveLegacyRedirect } from "./legacy-redirects";

test("pricing.html and tarifs.html redirect straight to the canonical /pricing, keeping ?lang", () => {
  assert.equal(resolveLegacyRedirect("flowpoint.pro", "/pricing.html", "?lang=fr"), "/pricing?lang=fr");
  assert.equal(resolveLegacyRedirect("flowpoint.pro", "/tarifs.html"), "/pricing");
  assert.equal(resolveLegacyRedirect("flowpoint.pro", "/tarifs.html", "?lang=fr"), "/pricing?lang=fr");
});

test("no redirect chains: every legacy target is final", () => {
  for (const [source, target] of Object.entries(LEGACY_REDIRECTS)) {
    if (/^https?:/.test(target)) continue;
    assert.equal(resolveLegacyRedirect("flowpoint.pro", target), null, `${source} -> ${target}`);
  }
  assert.equal(resolveLegacyRedirect("flowpoint.pro", "/pricing"), null);
  assert.equal(resolveLegacyRedirect("flowpoint.pro", "/tarifs"), null);
});

test("trailing slash is stripped except for root and api", () => {
  assert.equal(resolveLegacyRedirect("flowpoint.pro", "/pricing/"), "/pricing");
  assert.equal(resolveLegacyRedirect("flowpoint.pro", "/"), null);
  assert.equal(resolveLegacyRedirect("flowpoint.pro", "/api/x/"), null);
  assert.equal(resolveLegacyRedirect("flowpoint.pro", "/pricing"), null);
});

test("www host redirects to apex https", () => {
  assert.equal(resolveLegacyRedirect("www.flowpoint.pro", "/about", "?a=1"), "https://flowpoint.pro/about?a=1");
  assert.equal(resolveLegacyRedirect("WWW.flowpoint.pro", "/pricing.html"), "https://flowpoint.pro/pricing");
});

test("other hosts are not redirected to apex", () => {
  assert.equal(resolveLegacyRedirect("marketing-staging.flowpoint.pro", "/about"), null);
  assert.equal(resolveLegacyRedirect("marketing-staging.flowpoint.pro", "/index.html"), "/");
});
