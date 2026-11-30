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
    ip,
    get(name: string) {
      return headers[name.toLowerCase()];
    },
  } as unknown as Request;
}

test("network IP uses Render's client header, not Express or forwarded IPs", () => {
  const req = request({
    "cf-connecting-ip": "198.51.100.42",
    "x-forwarded-for": "198.51.100.77, 192.0.2.10",
  });

  assert.equal(resolvePublicAuditNetworkIp(req), "198.51.100.42");
});

test("network IP normalizes IPv4-mapped IPv6 values", () => {
  const req = request({ "cf-connecting-ip": "  ::ffff:198.51.100.42  " });

  assert.equal(resolvePublicAuditNetworkIp(req), "198.51.100.42");
});

test("network IP fails closed without a single valid Render client IP", () => {
  for (const header of [undefined, "", "not-an-ip", "198.51.100.1, 192.0.2.1"]) {
    const req = request(
      {
        "cf-connecting-ip": header,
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
