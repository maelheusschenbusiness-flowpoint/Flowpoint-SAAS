import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import ipaddr from "ipaddr.js";
import type { Request } from "express";
import { consumePublicAuditGatewayNonce } from "./public-audit-quota";

const PUBLIC_MARKETING_ORIGIN = "https://flowpoint.pro";
const SIGNATURE_VERSION = "v1";
const MAX_SIGNATURE_AGE_MS = 60_000;
const MAX_FUTURE_SKEW_MS = 5_000;

type RawBodyRequest = Request & {
  rawBody?: Buffer;
  publicAuditClientIp?: string;
};

export class PublicAuditGatewayAuthError extends Error {}

export class PublicAuditGatewayUnavailableError extends Error {}

export type PublicAuditGatewayVerifier = (
  req: Request,
) => Promise<{ clientIp: string }>;

type GatewayVerifierOptions = {
  getSecret?: () => string | undefined;
  getAllowedOrigin?: () => string | undefined;
  consumeNonce?: (nonce: string) => Promise<boolean>;
  now?: () => number;
};

function isValidHex(value: string | undefined, expectedLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length === expectedLength &&
    /^[a-f0-9]+$/i.test(value)
  );
}

function isValidOrigin(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.origin === value &&
      parsed.pathname === "/" &&
      parsed.search === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
}

function digestBody(req: RawBodyRequest, method: string): string {
  if (method === "GET") return createHash("sha256").update(Buffer.alloc(0)).digest("hex");
  return createHash("sha256")
    .update(req.rawBody ?? Buffer.alloc(0))
    .digest("hex");
}

function canonicalMessage(input: {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  clientIp: string;
  origin: string;
  bodyDigest: string;
}): string {
  return [
    "flowpoint-public-audit-gateway",
    SIGNATURE_VERSION,
    input.method,
    input.path,
    input.timestamp,
    input.nonce,
    input.clientIp,
    input.origin,
    input.bodyDigest,
  ].join("\n");
}

export function createPublicAuditGatewayVerifier(
  options: GatewayVerifierOptions = {},
): PublicAuditGatewayVerifier {
  const getSecret = options.getSecret ?? (() => process.env.PUBLIC_AUDIT_GATEWAY_SECRET);
  const getAllowedOrigin =
    options.getAllowedOrigin ??
    (() =>
      process.env.PUBLIC_AUDIT_GATEWAY_SITE_ORIGIN ?? PUBLIC_MARKETING_ORIGIN);
  const consumeNonce = options.consumeNonce ?? consumePublicAuditGatewayNonce;
  const now = options.now ?? Date.now;

  return async (request) => {
    const req = request as RawBodyRequest;
    const secret = getSecret();
    const allowedOrigin = getAllowedOrigin();
    if (!secret || secret.length < 32) {
      throw new PublicAuditGatewayUnavailableError();
    }
    if (!isValidOrigin(allowedOrigin)) {
      throw new PublicAuditGatewayUnavailableError();
    }

    const version = req.get("x-flowpoint-gateway-version");
    const timestamp = req.get("x-flowpoint-gateway-timestamp");
    const nonce = req.get("x-flowpoint-gateway-nonce");
    const clientIpHeader = req.get("x-flowpoint-gateway-client-ip");
    const signature = req.get("x-flowpoint-gateway-signature");
    const origin = req.get("origin");

    if (
      version !== SIGNATURE_VERSION ||
      !timestamp ||
      !/^\d{13}$/.test(timestamp) ||
      !isValidHex(nonce, 32) ||
      !isValidHex(signature, 64) ||
      !clientIpHeader ||
      clientIpHeader.length > 64 ||
      clientIpHeader.includes(",") ||
      clientIpHeader !== clientIpHeader.trim() ||
      /[\r\n]/.test(clientIpHeader) ||
      origin !== allowedOrigin
    ) {
      throw new PublicAuditGatewayAuthError();
    }

    const parsedTimestamp = Number(timestamp);
    const currentTime = now();
    if (
      !Number.isSafeInteger(parsedTimestamp) ||
      currentTime - parsedTimestamp > MAX_SIGNATURE_AGE_MS ||
      parsedTimestamp - currentTime > MAX_FUTURE_SKEW_MS
    ) {
      throw new PublicAuditGatewayAuthError();
    }

    let clientIp: string;
    try {
      clientIp = ipaddr.process(clientIpHeader).toString();
    } catch {
      throw new PublicAuditGatewayAuthError();
    }

    const path = req.originalUrl || req.url;
    const bodyDigest = digestBody(req, req.method);
    const message = canonicalMessage({
      method: req.method,
      path,
      timestamp,
      nonce,
      clientIp: clientIpHeader,
      origin,
      bodyDigest,
    });
    const expected = createHmac("sha256", secret).update(message).digest();
    const supplied = Buffer.from(signature, "hex");
    if (
      expected.length !== supplied.length ||
      !timingSafeEqual(expected, supplied)
    ) {
      throw new PublicAuditGatewayAuthError();
    }

    try {
      if (!(await consumeNonce(nonce))) {
        throw new PublicAuditGatewayAuthError();
      }
    } catch (error) {
      if (error instanceof PublicAuditGatewayAuthError) throw error;
      throw new PublicAuditGatewayUnavailableError();
    }

    req.publicAuditClientIp = clientIp;
    return { clientIp };
  };
}

export const verifyPublicAuditGatewayRequest =
  createPublicAuditGatewayVerifier();
