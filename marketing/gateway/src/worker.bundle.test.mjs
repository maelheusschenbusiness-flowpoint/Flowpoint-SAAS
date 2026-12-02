import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { canonicalGatewayMessage, createGatewayHandler } from "../../dist/gateway/worker.mjs";

const SECRET = "test-only-gateway-secret-with-at-least-32-characters";
const ORIGIN = "https://marketing-staging.flowpoint.pro";
const BACKEND = "https://flowpoint-marketing-staging.onrender.com";
const EDGE_IP = "198.51.100.42";

test("staging Worker config uses the public staging site and fixed Render backend", async () => {
  const config = JSON.parse(
    await readFile(new URL("../../wrangler.jsonc", import.meta.url), "utf8"),
  );
  assert.equal(
    config.env.staging.vars.PUBLIC_SITE_ORIGIN,
    "https://marketing-staging.flowpoint.pro",
  );
  assert.equal(config.env.staging.vars.BACKEND_ORIGIN, BACKEND);
  assert.equal(
    config.env.staging.routes[0].pattern,
    "audit-staging.flowpoint.pro",
  );
  assert.equal(config.env.production.vars.PUBLIC_SITE_ORIGIN, "https://flowpoint.pro");
});

test("compiled Worker bundle proxies only signed audit requests", async () => {
  let upstream;
  const handle = createGatewayHandler({
    now: () => 1_800_000_000_000,
    nonce: () => "d".repeat(32),
    fetchImpl: async (request) => {
      upstream = request;
      return new Response("{}", { status: 200 });
    },
  });
  const body = JSON.stringify({ url: "https://example.com/" });
  const request = new Request("https://audit.flowpoint.pro/api/public-audit", {
    method: "POST",
    headers: {
      Origin: ORIGIN,
      "CF-Connecting-IP": EDGE_IP,
      "X-Forwarded-For": "203.0.113.77",
      "X-Flowpoint-Gateway-Signature": "forged",
      "Content-Type": "application/json",
    },
    body,
  });
  const response = await handle(request, {
    PUBLIC_AUDIT_GATEWAY_SECRET: SECRET,
    BACKEND_ORIGIN: BACKEND,
    PUBLIC_SITE_ORIGIN: ORIGIN,
  });

  assert.equal(response.status, 200);
  assert.equal(upstream.url, `${BACKEND}/api/public-audit`);
  assert.equal(upstream.headers.get("x-flowpoint-gateway-client-ip"), EDGE_IP);
  assert.equal(upstream.headers.get("x-forwarded-for"), null);

  const bodyDigest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(body),
  );
  const bodyDigestHex = Array.from(new Uint8Array(bodyDigest), (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("");
  const message = canonicalGatewayMessage({
    method: "POST",
    path: "/api/public-audit",
    timestamp: upstream.headers.get("x-flowpoint-gateway-timestamp"),
    nonce: upstream.headers.get("x-flowpoint-gateway-nonce"),
    clientIp: EDGE_IP,
    origin: ORIGIN,
    bodyDigest: bodyDigestHex,
  });
  assert.equal(
    upstream.headers.get("x-flowpoint-gateway-signature"),
    createHmac("sha256", SECRET).update(message).digest("hex"),
  );

  const unsupported = await handle(
    new Request("https://audit.flowpoint.pro/api/contact", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body,
    }),
    {
      PUBLIC_AUDIT_GATEWAY_SECRET: SECRET,
      BACKEND_ORIGIN: BACKEND,
      PUBLIC_SITE_ORIGIN: ORIGIN,
    },
  );
  assert.equal(unsupported.status, 404);
});
