import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import express from "express";
import { createServer } from "node:http";
import test from "node:test";
import { createPublicAuditGatewayVerifier } from "./public-audit-gateway";
import {
  isAllowedPublicAuditOrigin,
  registerPublicAuditRoutes,
} from "./public-audit-routes";

const SECRET = "test-only-gateway-secret-with-at-least-32-characters";
const ORIGIN = "https://flowpoint.pro";

test("audit route accepts only its configured site origin behind the signed gateway", () => {
  const stagingOrigin = "https://marketing-staging.flowpoint.pro";
  const backendOrigin = "https://flowpoint-marketing-staging.onrender.com";

  assert.equal(
    isAllowedPublicAuditOrigin(stagingOrigin, backendOrigin, stagingOrigin),
    true,
  );
  assert.equal(
    isAllowedPublicAuditOrigin(backendOrigin, "https://backend.internal", stagingOrigin),
    false,
  );
  assert.equal(
    isAllowedPublicAuditOrigin("https://attacker.example", "https://backend.internal", stagingOrigin),
    false,
  );
  assert.equal(
    isAllowedPublicAuditOrigin("https://flowpoint.pro", "https://backend.internal", stagingOrigin),
    false,
  );
  assert.equal(
    isAllowedPublicAuditOrigin(
      "https://flowpoint.pro",
      "https://backend.internal",
      "https://flowpoint.pro",
    ),
    true,
  );
  assert.equal(
    isAllowedPublicAuditOrigin(
      stagingOrigin,
      "https://backend.internal",
      "http://marketing-staging.flowpoint.pro",
    ),
    false,
  );
});

function signedHeaders({
  method,
  path,
  body = Buffer.alloc(0),
}: {
  method: string;
  path: string;
  body?: Buffer;
}) {
  const timestamp = String(Date.now());
  const nonce = randomUUID().replaceAll("-", "");
  const clientIp = "198.51.100.42";
  const bodyDigest = createHash("sha256").update(body).digest("hex");
  const message = [
    "flowpoint-public-audit-gateway",
    "v1",
    method,
    path,
    timestamp,
    nonce,
    clientIp,
    ORIGIN,
    bodyDigest,
  ].join("\n");
  const signature = createHmac("sha256", SECRET).update(message).digest("hex");
  return {
    "X-Flowpoint-Gateway-Version": "v1",
    "X-Flowpoint-Gateway-Timestamp": timestamp,
    "X-Flowpoint-Gateway-Nonce": nonce,
    "X-Flowpoint-Gateway-Client-IP": clientIp,
    "X-Flowpoint-Gateway-Signature": signature,
    Origin: ORIGIN,
  };
}

test("unauthenticated direct backend calls are denied before audit handlers", async () => {
  const previousEnabled = process.env.PUBLIC_AUDIT_ENABLED;
  process.env.PUBLIC_AUDIT_ENABLED = "false";
  const consumed = new Set<string>();
  const verifier = createPublicAuditGatewayVerifier({
    getSecret: () => SECRET,
    consumeNonce: async (nonce) => {
      if (consumed.has(nonce)) return false;
      consumed.add(nonce);
      return true;
    },
  });
  const app = express();
  app.use(
    express.json({
      verify(req, _res, body) {
        if (req.url.split("?", 1)[0] === "/api/public-audit") {
          (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(body);
        }
      },
    }),
  );
  registerPublicAuditRoutes(app, { verifyGateway: verifier });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const forgedGet = await fetch(`${baseUrl}/api/public-audit/quota`, {
      headers: {
        Origin: ORIGIN,
        "CF-Connecting-IP": "203.0.113.88",
        "X-Forwarded-For": "203.0.113.88",
      },
    });
    assert.equal(forgedGet.status, 401);
    assert.equal((await forgedGet.json()).code, "PUBLIC_AUDIT_UNAUTHENTICATED");

    const forgedPost = await fetch(`${baseUrl}/api/public-audit`, {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "CF-Connecting-IP": "203.0.113.88",
        "X-Forwarded-For": "203.0.113.88",
      },
      body: JSON.stringify({ url: "https://example.com/" }),
    });
    assert.equal(forgedPost.status, 401);

    const validGet = await fetch(`${baseUrl}/api/public-audit/quota`, {
      headers: signedHeaders({
        method: "GET",
        path: "/api/public-audit/quota",
      }),
    });
    assert.equal(validGet.status, 503);
    assert.equal((await validGet.json()).code, "PUBLIC_AUDIT_UNAVAILABLE");

    const requestBody = Buffer.from(JSON.stringify({ url: "https://example.com/" }));
    const validPost = await fetch(`${baseUrl}/api/public-audit`, {
      method: "POST",
      headers: {
        ...signedHeaders({
          method: "POST",
          path: "/api/public-audit",
          body: requestBody,
        }),
        "Content-Type": "application/json",
      },
      body: requestBody,
    });
    assert.equal(validPost.status, 503);
    assert.equal((await validPost.json()).code, "PUBLIC_AUDIT_UNAVAILABLE");
    assert.equal(consumed.size, 2);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    if (previousEnabled === undefined) {
      delete process.env.PUBLIC_AUDIT_ENABLED;
    } else {
      process.env.PUBLIC_AUDIT_ENABLED = previousEnabled;
    }
  }
});
