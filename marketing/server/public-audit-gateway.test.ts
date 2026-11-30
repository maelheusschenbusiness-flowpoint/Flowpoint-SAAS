import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import type { Request } from "express";
import test from "node:test";
import {
  createPublicAuditGatewayVerifier,
  PublicAuditGatewayAuthError,
  PublicAuditGatewayUnavailableError,
} from "./public-audit-gateway";

const SECRET = "test-only-gateway-secret-with-at-least-32-characters";
const NOW = 1_800_000_000_000;
const IP = "198.51.100.42";
const NONCE = "a".repeat(32);
const ORIGIN = "https://flowpoint.pro";
const PATH = "/api/public-audit";
const BODY = Buffer.from(JSON.stringify({ url: "https://example.com/" }));

function digestBody(body: Buffer) {
  return createHash("sha256").update(body).digest("hex");
}

function makeRequest({
  method = "POST",
  path = PATH,
  body = BODY,
  timestamp = String(NOW),
  nonce = NONCE,
  clientIp = IP,
  origin = ORIGIN,
  signature,
  rawBody = body,
}: {
  method?: string;
  path?: string;
  body?: Buffer;
  timestamp?: string;
  nonce?: string;
  clientIp?: string;
  origin?: string;
  signature?: string;
  rawBody?: Buffer;
} = {}): Request {
  const bodyDigest = digestBody(rawBody);
  const message = [
    "flowpoint-public-audit-gateway",
    "v1",
    method,
    path,
    timestamp,
    nonce,
    clientIp,
    origin,
    bodyDigest,
  ].join("\n");
  const signed = signature ?? createHmac("sha256", SECRET).update(message).digest("hex");
  const headers: Record<string, string> = {
    origin,
    "x-flowpoint-gateway-version": "v1",
    "x-flowpoint-gateway-timestamp": timestamp,
    "x-flowpoint-gateway-nonce": nonce,
    "x-flowpoint-gateway-client-ip": clientIp,
    "x-flowpoint-gateway-signature": signed,
    // A private Render caller may send arbitrary copies of these.
    "cf-connecting-ip": "203.0.113.77",
    "x-forwarded-for": "192.0.2.55",
  };
  return {
    method,
    originalUrl: path,
    url: path,
    headers,
    rawBody,
    get(name: string) {
      return headers[name.toLowerCase()];
    },
  } as unknown as Request;
}

test("valid signature authenticates the edge IP and consumes the nonce", async () => {
  const consumed = new Set<string>();
  const verifier = createPublicAuditGatewayVerifier({
    getSecret: () => SECRET,
    now: () => NOW,
    consumeNonce: async (nonce) => {
      if (consumed.has(nonce)) return false;
      consumed.add(nonce);
      return true;
    },
  });

  const req = makeRequest();
  const verified = await verifier(req);
  assert.equal(verified.clientIp, IP);
  assert.equal(
    (req as Request & { publicAuditClientIp?: string }).publicAuditClientIp,
    IP,
  );
  assert.deepEqual([...consumed], [NONCE]);
});

test("staging signatures require only the separately configured staging origin", async () => {
  const stagingOrigin = "https://flowpoint-marketing-staging.onrender.com";
  const verifier = createPublicAuditGatewayVerifier({
    getSecret: () => SECRET,
    getAllowedOrigin: () => stagingOrigin,
    now: () => NOW,
    consumeNonce: async () => true,
  });
  const req = makeRequest({ origin: stagingOrigin });
  assert.equal((await verifier(req)).clientIp, IP);

  await assert.rejects(
    verifier(makeRequest()),
    PublicAuditGatewayAuthError,
  );
});

test("forged CF-Connecting-IP and X-Forwarded-For cannot select quota identity", async () => {
  const verifier = createPublicAuditGatewayVerifier({
    getSecret: () => SECRET,
    now: () => NOW,
    consumeNonce: async () => true,
  });

  const req = makeRequest();
  assert.equal(req.get("cf-connecting-ip"), "203.0.113.77");
  assert.equal(req.get("x-forwarded-for"), "192.0.2.55");
  assert.equal((await verifier(req)).clientIp, IP);

  const forgedHeader = makeRequest();
  (forgedHeader.headers as Record<string, string>)[
    "x-flowpoint-gateway-client-ip"
  ] = "203.0.113.77";
  await assert.rejects(verifier(forgedHeader), PublicAuditGatewayAuthError);
});

test("rejects a mutated client IP, body, path, method, or signature", async () => {
  const verifier = createPublicAuditGatewayVerifier({
    getSecret: () => SECRET,
    now: () => NOW,
    consumeNonce: async () => true,
  });
  const signed = makeRequest();
  const cases = [
    makeRequest({ clientIp: "203.0.113.77", signature: signed.get("x-flowpoint-gateway-signature") }),
    makeRequest({ rawBody: Buffer.from('{"url":"https://attacker.example"}'), signature: signed.get("x-flowpoint-gateway-signature") }),
    makeRequest({ path: "/api/public-audit/quota", method: "GET", rawBody: Buffer.alloc(0), signature: signed.get("x-flowpoint-gateway-signature") }),
    makeRequest({ method: "GET", signature: signed.get("x-flowpoint-gateway-signature") }),
    makeRequest({ signature: "0".repeat(64) }),
  ];

  for (const req of cases) {
    await assert.rejects(verifier(req), PublicAuditGatewayAuthError);
  }
});

test("rejects expired and future-dated signatures before nonce consumption", async () => {
  let consumeCalls = 0;
  const verifier = createPublicAuditGatewayVerifier({
    getSecret: () => SECRET,
    now: () => NOW,
    consumeNonce: async () => {
      consumeCalls += 1;
      return true;
    },
  });

  await assert.rejects(
    verifier(makeRequest({ timestamp: String(NOW - 60_001) })),
    PublicAuditGatewayAuthError,
  );
  await assert.rejects(
    verifier(makeRequest({ timestamp: String(NOW + 5_001) })),
    PublicAuditGatewayAuthError,
  );
  assert.equal(consumeCalls, 0);
});

test("rejects reuse of a valid signed nonce", async () => {
  const consumed = new Set<string>();
  const verifier = createPublicAuditGatewayVerifier({
    getSecret: () => SECRET,
    now: () => NOW,
    consumeNonce: async (nonce) => {
      if (consumed.has(nonce)) return false;
      consumed.add(nonce);
      return true;
    },
  });
  const signed = makeRequest();

  await verifier(signed);
  await assert.rejects(verifier(makeRequest()), PublicAuditGatewayAuthError);
});

test("fails closed when the gateway secret is missing or too short", async () => {
  for (const secret of [undefined, "", "short"]) {
    const verifier = createPublicAuditGatewayVerifier({
      getSecret: () => secret,
      now: () => NOW,
      consumeNonce: async () => true,
    });
    await assert.rejects(
      verifier(makeRequest()),
      PublicAuditGatewayUnavailableError,
    );
  }
});

test("signature fixtures use SHA-256 body digests", () => {
  const empty = digestBody(Buffer.alloc(0));
  const nonEmpty = digestBody(BODY);
  assert.notEqual(empty, nonEmpty);
  assert.equal(empty.length, 64);
});
