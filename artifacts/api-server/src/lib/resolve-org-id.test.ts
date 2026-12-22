import { describe, it, expect } from "vitest";
import type { Request } from "express";
import { resolveOrgId } from "./resolve-org-id.js";

const ORG_A = "11111111-1111-1111-1111-111111111111";
const ORG_B = "22222222-2222-2222-2222-222222222222";

/** Minimal authenticated request: only the fields orgContext middleware attaches. */
const fakeReq = (extra: Record<string, unknown> = {}) =>
  ({ query: {}, headers: {}, ...extra }) as unknown as Request;

/** The error thrown carries a 401 status so callers answer 401. */
const expectUnauthorized = (req: Request) => {
  let caught: unknown;
  try {
    resolveOrgId(req);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error & { status?: number }).status).toBe(401);
};

describe("resolveOrgId", () => {
  it("returns orgContext.orgId when present", () => {
    expect(resolveOrgId(fakeReq({ orgContext: { orgId: ORG_A } }))).toBe(ORG_A);
  });

  it("prefers orgContext.orgId over req.orgId", () => {
    expect(resolveOrgId(fakeReq({ orgContext: { orgId: ORG_A }, orgId: ORG_B }))).toBe(ORG_A);
  });

  it("falls back to req.orgId when there is no orgContext", () => {
    expect(resolveOrgId(fakeReq({ orgId: ORG_B }))).toBe(ORG_B);
  });

  it("falls back to req.orgId when orgContext carries no orgId", () => {
    expect(resolveOrgId(fakeReq({ orgContext: { userId: "utilisateur-factice" }, orgId: ORG_B }))).toBe(ORG_B);
  });

  it("throws 401 when no org id is present at all", () => {
    expectUnauthorized(fakeReq());
  });

  it("throws 401 when req.orgId is empty", () => {
    expectUnauthorized(fakeReq({ orgId: "" }));
  });

  it("throws 401 when orgContext.orgId is empty", () => {
    expectUnauthorized(fakeReq({ orgContext: { orgId: "" } }));
  });

  it("throws 401 when req.orgId is the shared \"default\" bucket", () => {
    expectUnauthorized(fakeReq({ orgId: "default" }));
  });

  it("throws 401 when orgContext.orgId is the shared \"default\" bucket", () => {
    expectUnauthorized(fakeReq({ orgContext: { orgId: "default" } }));
  });

  it("never downgrades to \"default\" when it is the only value available", () => {
    expectUnauthorized(fakeReq({ orgContext: { orgId: "default" }, orgId: "default" }));
  });
});
