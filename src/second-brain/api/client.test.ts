import { afterEach, describe, expect, it, vi } from "vitest";
import { BrainClient, BrainClientError } from "./client";

describe("BrainClient", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads the typed local health payload", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        data: { index: "ready" },
        correlationId: "health-1",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(new BrainClient("http://brain.local").health()).resolves.toEqual({
      index: "ready",
    });
    expect(fetchMock).toHaveBeenCalledWith("http://brain.local/health", undefined);
  });

  it("opens a local session before saving a project record with its revision", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ data: { nonce: "session-1" }, correlationId: "session-1" }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: { id: "project-1", name: "Plan recovery" },
          revision: "rev-2",
          correlationId: "save-1",
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new BrainClient("http://brain.local").saveProject(
        {
          id: "project-1",
          name: "Plan recovery",
          owner: "Marta",
          status: "planned",
          priority: "high",
          outcome: "Restore safely",
        },
        "rev-1",
      ),
    ).resolves.toMatchObject({ id: "project-1", name: "Plan recovery" });

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://brain.local/records",
      expect.objectContaining({
        headers: expect.objectContaining({ "X-Brain-Session": "session-1", "If-Match": "rev-1" }),
      }),
    );
    const saveRequest = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(JSON.parse(String(saveRequest.body))).toMatchObject({
      type: "project",
      id: "project-1",
      next_review_at: expect.any(String),
      activities: [],
      dependencies: [],
      calendar_items: [],
      metrics: {},
      evidence: [],
      completion_confirmation: false,
    });
  });

  it("decodes the typed source-backed snapshot with its revision and correlation metadata", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        data: {
          health: { index: "ready" },
          projects: [],
          activities: [],
          dependencies: [],
          metrics: {
            activeProjects: 0,
            readyActivities: 0,
            blockedActivities: 0,
            overdueActivities: 0,
            completedActivities: 0,
            cancelledActivities: 0,
          },
          calendarItems: [],
          automations: [],
          capabilities: [],
        },
        revision: "snapshot-revision",
        correlationId: "snapshot-1",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(new BrainClient("http://brain.local").snapshot()).resolves.toMatchObject({
      correlationId: "snapshot-1",
      revision: "snapshot-revision",
      snapshot: { health: { index: "ready" }, projects: [] },
    });
    expect(fetchMock).toHaveBeenCalledWith("http://brain.local/snapshot", undefined);
  });

  it("maps a typed snapshot failure to BrainClientError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(
          {
            code: "INDEX_STALE",
            message: "The local index is stale",
            fieldErrors: {},
            correlationId: "snapshot-error-1",
          },
          false,
        ),
      ),
    );

    await expect(new BrainClient("http://brain.local").snapshot()).rejects.toEqual(
      new BrainClientError("The local index is stale", "INDEX_STALE", "snapshot-error-1"),
    );
  });
});

function jsonResponse(payload: unknown, ok = true) {
  return { ok, json: async () => payload } as Response;
}
