import assert from "node:assert/strict";
import test from "node:test";
import type { Request } from "express";
import {
  PublicAuditUnavailableError,
  resolvePublicAuditNetworkIp,
} from "./public-audit-quota";

function request(
  headers: Record<string, string | undefined>,
  ip = "203.0.113.99",
): Request {
  return {
    publicAuditClientIp: headers["x-verified-public-audit-ip"],
    ip,
    get(name: string) {
      return headers[name.toLowerCase()];
    },
  } as unknown as Request;
}

test("network IP uses only the verified gateway identity", () => {
  const req = request({
    "x-verified-public-audit-ip": "198.51.100.42",
    "cf-connecting-ip": "203.0.113.77",
    "x-forwarded-for": "203.0.113.77, 192.0.2.10",
  });

  assert.equal(resolvePublicAuditNetworkIp(req), "198.51.100.42");
});

test("network IP normalizes IPv4-mapped IPv6 values", () => {
  const req = request({
    "x-verified-public-audit-ip": "::ffff:198.51.100.42",
  });

  assert.equal(resolvePublicAuditNetworkIp(req), "198.51.100.42");
});

test("network IP rejects unverified Cloudflare, XFF, and Express IP headers", () => {
  for (const header of [
    undefined,
    "",
    "not-an-ip",
    "198.51.100.1, 192.0.2.1",
  ]) {
    const req = request(
      {
        "x-verified-public-audit-ip": header,
        "cf-connecting-ip": "198.51.100.42",
        "x-forwarded-for": "198.51.100.42",
      },
      "198.51.100.43",
    );

    assert.throws(
      () => resolvePublicAuditNetworkIp(req),
      PublicAuditUnavailableError,
    );
  }
});
