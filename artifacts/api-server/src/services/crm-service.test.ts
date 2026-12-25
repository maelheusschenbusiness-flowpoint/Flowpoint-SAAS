import { beforeEach, describe, expect, it, vi } from "vitest";

const { connectMock, queryMock, releaseMock, clientMock } = vi.hoisted(() => {
  const query = vi.fn();
  const release = vi.fn();
  const client = { query, release };
  return {
    connectMock: vi.fn(async () => client),
    queryMock: query,
    releaseMock: release,
    clientMock: client,
  };
});

// La lecture passe par withOrgDb (RLS) : la simulation execute le callback sur le faux client lie a l'organisation.
const withOrgDbMock = vi.hoisted(() => vi.fn());
vi.mock("@workspace/db", () => ({
  pool: { connect: connectMock },
  withOrgDb: withOrgDbMock,
}));

import { getCrmStatus, syncCrm } from "./crm-service.js";

describe("CRM service readiness boundaries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connectMock.mockResolvedValue(clientMock as never);
    withOrgDbMock.mockImplementation(async (_org: string, cb: (c: typeof clientMock) => Promise<unknown>) => cb(clientMock));
  });

  it("never returns stored provider tokens in status results", async () => {
    queryMock
      .mockResolvedValueOnce({
        rows: [{
          id: "crm-1",
          provider: "hubspot",
          name: "HubSpot",
          status: "connected",
          created_at: "2026-10-31T10:00:00.000Z",
          access_token: "secret-access-token",
          refresh_token: "secret-refresh-token",
          metadata: { token: "secret-metadata-token" },
        }],
      })
      .mockResolvedValueOnce({
        rows: [{ total_syncs: "0", total_records: null, total_created: null, total_failed: null, avg_duration_ms: null }],
      });

    const result = await getCrmStatus("org-a");

    expect(result.connected).toBe(1);
    expect(JSON.stringify(result)).not.toContain("secret-access-token");
    expect(JSON.stringify(result)).not.toContain("secret-refresh-token");
    expect(JSON.stringify(result)).not.toContain("secret-metadata-token");
    expect(result.integrations[0]).toEqual({
      id: "crm-1",
      provider: "hubspot",
      name: "HubSpot",
      status: "connected",
      created_at: "2026-10-31T10:00:00.000Z",
      implemented: true,
    });
    expect(queryMock.mock.calls[0]?.[0]).not.toContain("SELECT *");
    expect(withOrgDbMock).toHaveBeenCalledOnce();
    expect(withOrgDbMock.mock.calls[0]?.[0]).toBe("org-a");
    expect(connectMock).not.toHaveBeenCalled(); // jamais de connexion privilegiee directe
  });

  it("fails explicitly instead of logging an empty successful sync", async () => {
    await expect(syncCrm("org-a", "hubspot")).rejects.toMatchObject({
      code: "CRM_SYNC_UNAVAILABLE",
    });
    expect(connectMock).not.toHaveBeenCalled();
  });
});
