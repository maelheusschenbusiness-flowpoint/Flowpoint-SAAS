import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import {
  canonicalGatewayMessage,
  createGatewayHandler,
} from "./worker.mjs";

const SECRET = "test-only-gateway-secret-with-at-least-32-characters";
const BACKEND = "https://flowpoint-marketing-staging.onrender.com";
const ORIGIN = "https://marketing-staging.flowpoint.pro";
const EDGE_IP = "198.51.100.42";
const FORGED_IP = "203.0.113.77";
const NOW = 1_800_000_000_000;

function request(path, {
  method = path.endsWith("/quota") ? "GET" : "POST",
  headers = {},
  body,
} = {}) {
  return new Request(`https://audit.flowpoint.pro${path}`, {
    method,
    headers: {
      Origin: ORIGIN,
      "CF-Connecting-IP": EDGE_IP,
      "X-Forwarded-For": FORGED_IP,
      Forwarded: `for=${FORGED_IP}`,
      "X-Real-IP": FORGED_IP,
      "X-Flowpoint-Gateway-Signature": "attacker-controlled",
      ...headers,
    },
    ...(body === undefined ? {} : { body }),
  });
}

function env(overrides = {}) {
  return {
    PUBLIC_AUDIT_GATEWAY_SECRET: SECRET,
    BACKEND_ORIGIN: BACKEND,
    PUBLIC_SITE_ORIGIN: ORIGIN,
    ...overrides,
  };
}

function signatureFor(headers, method, path, bodyDigest) {
  const timestamp = headers.get("x-flowpoint-gateway-timestamp");
  const nonce = headers.get("x-flowpoint-gateway-nonce");
  const clientIp = headers.get("x-flowpoint-gateway-client-ip");
  const origin = headers.get("origin");
  const message = canonicalGatewayMessage({
    method,
    path,
    timestamp,
    nonce,
    clientIp,
    origin,
    bodyDigest,
  });
  return createHmac("sha256", SECRET).update(message).digest("hex");
}

test("POST audit signs the Cloudflare client IP, body, path, and nonce", async () => {
  let forwarded;
  const handle = createGatewayHandler({
    now: () => NOW,
    nonce: () => "a".repeat(32),
    fetchImpl: async (outbound) => {
      forwarded = outbound;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Set-Cookie": "fp_public_audit_visitor=test; HttpOnly; SameSite=Lax",
        },
      });
    },
  });
  const body = JSON.stringify({ url: "https://example.com/" });
  const response = await handle(
    request("/api/public-audit", {
      headers: { "Content-Type": "application/json" },
      body,
    }),
    env(),
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(response.headers.get("access-control-allow-credentials"), "true");
  assert.match(response.headers.get("set-cookie"), /HttpOnly/);
  assert.equal(forwarded.url, `${BACKEND}/api/public-audit`);
  assert.equal(forwarded.headers.get("x-flowpoint-gateway-client-ip"), EDGE_IP);
  assert.equal(forwarded.headers.get("x-flowpoint-gateway-nonce"), "a".repeat(32));
  assert.equal(forwarded.headers.get("x-forwarded-for"), null);
  assert.equal(forwarded.headers.get("forwarded"), null);
  assert.equal(forwarded.headers.get("x-real-ip"), null);
  assert.notEqual(
    forwarded.headers.get("x-flowpoint-gateway-signature"),
    "attacker-controlled",
  );

  const hexBodyDigest = createHash("sha256").update(body).digest("hex");
  assert.equal(
    forwarded.headers.get("x-flowpoint-gateway-signature"),
    signatureFor(forwarded.headers, "POST", "/api/public-audit", hexBodyDigest),
  );
});

test("quota GET carries cookies and only reaches the exact quota endpoint", async () => {
  let forwarded;
  const handle = createGatewayHandler({
    now: () => NOW,
    nonce: () => "b".repeat(32),
    fetchImpl: async (outbound) => {
      forwarded = outbound;
      return new Response("{}", { status: 200 });
    },
  });
  const response = await handle(
    request("/api/public-audit/quota", {
      headers: { Cookie: "fp_public_audit_visitor=signed-cookie" },
    }),
    env(),
  );

  assert.equal(response.status, 200);
  assert.equal(forwarded.url, `${BACKEND}/api/public-audit/quota`);
  assert.equal(
    forwarded.headers.get("cookie"),
    "fp_public_audit_visitor=signed-cookie",
  );
  assert.equal(forwarded.method, "GET");
});

test("staging requests use the staging origin without widening production CORS", async () => {
  let forwarded;
  const stagingOrigin = "https://marketing-staging.flowpoint.pro";
  const handle = createGatewayHandler({
    fetchImpl: async (outbound) => {
      forwarded = outbound;
      return new Response("{}", { status: 200 });
    },
  });
  const response = await handle(
    new Request("https://audit-staging.flowpoint.pro/api/public-audit/quota", {
      headers: {
        Origin: stagingOrigin,
        "CF-Connecting-IP": EDGE_IP,
      },
    }),
    env({ PUBLIC_SITE_ORIGIN: stagingOrigin }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), stagingOrigin);
  assert.equal(forwarded.headers.get("origin"), stagingOrigin);

  const rejectedRenderOrigin = await handle(
    new Request("https://audit-staging.flowpoint.pro/api/public-audit/quota", {
      headers: {
        Origin: "https://flowpoint-marketing-staging.onrender.com",
        "CF-Connecting-IP": EDGE_IP,
      },
    }),
    env({ PUBLIC_SITE_ORIGIN: stagingOrigin }),
  );
  assert.equal(rejectedRenderOrigin.status, 403);

  const rejectedProductionOrigin = await handle(
    new Request("https://audit.flowpoint.pro/api/public-audit/quota", {
      headers: {
        Origin: "https://flowpoint.pro",
        "CF-Connecting-IP": EDGE_IP,
      },
    }),
    env({ PUBLIC_SITE_ORIGIN: stagingOrigin }),
  );
  assert.equal(rejectedProductionOrigin.status, 403);
});

test("rejects unknown paths, query parameters, and unsupported methods", async () => {
  const handle = createGatewayHandler({
    fetchImpl: async () => {
      assert.fail("no unsupported request may reach Render");
    },
  });

  for (const [url, method, expected] of [
    ["https://audit.flowpoint.pro/api/contact", "POST", 404],
    ["https://audit.flowpoint.pro/api/public-audit?debug=1", "POST", 404],
    ["https://audit.flowpoint.pro/api/public-audit/quota", "POST", 405],
  ]) {
    const response = await handle(
      new Request(url, { method, headers: { Origin: ORIGIN } }),
      env(),
    );
    assert.equal(response.status, expected);
  }
});

test("CORS accepts only the marketing origin and permitted preflight headers", async () => {
  const handle = createGatewayHandler({
    fetchImpl: async () => {
      assert.fail("preflight must not reach Render");
    },
  });

  const accepted = await handle(
    request("/api/public-audit", {
      method: "OPTIONS",
      headers: {
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type, accept",
      },
    }),
    env(),
  );
  assert.equal(accepted.status, 204);
  assert.equal(accepted.headers.get("access-control-allow-credentials"), "true");
  assert.equal(
    accepted.headers.get("access-control-allow-methods"),
    "POST, OPTIONS",
  );

  const rejectedOrigin = await handle(
    new Request("https://audit.flowpoint.pro/api/public-audit", {
      method: "OPTIONS",
      headers: {
        Origin: "https://attacker.example",
        "Access-Control-Request-Method": "POST",
      },
    }),
    env(),
  );
  assert.equal(rejectedOrigin.status, 403);

  const rejectedHeader = await handle(
    request("/api/public-audit", {
      method: "OPTIONS",
      headers: {
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "x-forwarded-for",
      },
    }),
    env(),
  );
  assert.equal(rejectedHeader.status, 403);
});

test("forged forwarding headers do not change the signed edge IP", async () => {
  let forwarded;
  const handle = createGatewayHandler({
    nonce: () => "c".repeat(32),
    fetchImpl: async (outbound) => {
      forwarded = outbound;
      return new Response("{}", { status: 200 });
    },
  });

  await handle(
    request("/api/public-audit", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/" }),
    }),
    env(),
  );

  assert.equal(forwarded.headers.get("x-flowpoint-gateway-client-ip"), EDGE_IP);
  assert.notEqual(forwarded.headers.get("x-flowpoint-gateway-client-ip"), FORGED_IP);
  assert.equal(forwarded.headers.get("x-forwarded-for"), null);
});

test("rejects non-FlowPoint audit origins before contacting Render", async () => {
  const handle = createGatewayHandler({
    fetchImpl: async () => {
      assert.fail("requests from other origins must not reach Render");
    },
  });
  const response = await handle(
    new Request("https://audit.flowpoint.pro/api/public-audit/quota", {
      headers: { Origin: "https://attacker.example" },
    }),
    env(),
  );
  assert.equal(response.status, 403);
});

test("rejects missing secrets, invalid backend targets, and oversized bodies", async () => {
  const handle = createGatewayHandler({
    fetchImpl: async () => {
      assert.fail("misconfigured requests must not reach Render");
    },
  });
  const post = request("/api/public-audit", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://example.com/" }),
  });

  assert.equal(
    (await handle(post, env({ PUBLIC_AUDIT_GATEWAY_SECRET: "" }))).status,
    503,
  );
  assert.equal(
    (
      await handle(
        request("/api/public-audit/quota"),
        env({ BACKEND_ORIGIN: "https://127.0.0.1" }),
      )
    ).status,
    503,
  );
  assert.equal(
    (
      await handle(
        request("/api/public-audit", {
          headers: { "Content-Type": "text/plain" },
          body: "not JSON",
        }),
        env(),
      )
    ).status,
    415,
  );

  const oversized = request("/api/public-audit", {
    headers: { "Content-Type": "application/json" },
    body: "x".repeat(8 * 1024 + 1),
  });
  assert.equal((await handle(oversized, env())).status, 413);
});

test("cancels an oversized streamed body before buffering the full request", async () => {
  let cancelled = false;
  const handle = createGatewayHandler({
    fetchImpl: async () => {
      assert.fail("oversized bodies must not reach Render");
    },
  });
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(8 * 1024 + 1));
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = await handle(
    new Request("https://audit.flowpoint.pro/api/public-audit", {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        "CF-Connecting-IP": EDGE_IP,
        "Content-Type": "application/json",
      },
      body,
      duplex: "half",
    }),
    env(),
  );

  assert.equal(response.status, 413);
  assert.equal(cancelled, true);
});

test("does not proxy response cookies or payload metadata incorrectly", async () => {
  const handle = createGatewayHandler({
    fetchImpl: async () =>
      new Response("rate limited", {
        status: 429,
        headers: {
          "Content-Type": "text/plain",
          "Set-Cookie": "fp_public_audit_visitor=signed; HttpOnly; SameSite=Lax",
          "X-Internal-Server": "must-not-leak",
        },
      }),
  });

  const response = await handle(request("/api/public-audit/quota"), env());
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("set-cookie"), "fp_public_audit_visitor=signed; HttpOnly; SameSite=Lax");
  assert.equal(response.headers.get("x-internal-server"), null);
});
