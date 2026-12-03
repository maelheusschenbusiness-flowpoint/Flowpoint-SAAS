import type { Request, Response } from "express";
import {
  closePublicAuditQuotaPool,
  PublicAuditQuotaError,
  releasePublicAuditSlot,
  reservePublicAudit,
} from "./public-audit-quota";

const ip = process.env.PUBLIC_AUDIT_TEST_IP;
const testScope = process.env.PUBLIC_AUDIT_TEST_SCOPE;
if (!ip || !testScope) {
  throw new Error("The isolated quota worker is missing its test inputs.");
}

const request = {
  headers: {},
  publicAuditClientIp: ip,
  ip: "203.0.113.99",
  secure: true,
  get(name: string) {
    if (name.toLowerCase() === "cf-connecting-ip") return ip;
    return undefined;
  },
} as unknown as Request;

const responseHeaders: Record<string, string> = {};
const response = {
  append(name: string, value: string) {
    responseHeaders[name.toLowerCase()] = value;
    return response;
  },
} as unknown as Response;

async function run(): Promise<void> {
  try {
    const reservation = await reservePublicAudit(request, response, testScope);
    await releasePublicAuditSlot(reservation.slotId, reservation.leaseId);
    const cookie = responseHeaders["set-cookie"]?.split(";")[0];
    const visitorId = cookie?.split("=")[1]?.split(".")[0];
    console.log(JSON.stringify({ outcome: "allowed", visitorId }));
  } catch (error) {
    if (error instanceof PublicAuditQuotaError && error.kind === "network") {
      console.log(JSON.stringify({ outcome: "network-limit" }));
    } else {
      console.error(
        error instanceof Error
          ? `Isolated quota worker failed: ${error.name}: ${error.message}`
          : "Isolated quota worker failed with an unknown error.",
      );
      process.exitCode = 1;
    }
  } finally {
    await closePublicAuditQuotaPool();
  }
}

void run();
