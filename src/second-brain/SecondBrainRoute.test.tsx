import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { BrainClientError, type BrainSnapshot, type ProjectRecord } from "./api/client";
import { SecondBrainRoute } from "./SecondBrainRoute";

const snapshot = (name = "Source project"): BrainSnapshot => ({
  health: { index: "ready" },
  projects: [
    {
      id: "project-source",
      name,
      owner: "Ada",
      status: "active",
      priority: "high",
      outcome: "Render canonical source state",
    },
  ],
  activities: [],
  dependencies: [],
  metrics: {
    activeProjects: 1,
    readyActivities: 0,
    blockedActivities: 0,
    overdueActivities: 0,
    completedActivities: 0,
    cancelledActivities: 0,
  },
  calendarItems: [],
  automations: [],
  capabilities: [],
});

function clientHarness(options?: {
  snapshots?: Array<{ snapshot: BrainSnapshot; revision: string; correlationId: string }>;
  saveProject?: (project: ProjectRecord, revision: string) => Promise<ProjectRecord>;
}) {
  const snapshots = options?.snapshots ?? [
    { snapshot: snapshot(), revision: "source-revision", correlationId: "load-1" },
  ];
  return {
    snapshot: vi.fn(async () => snapshots.shift() ?? snapshots.at(-1)!),
    saveProject: vi.fn(options?.saveProject ?? (async (project) => project)),
  };
}

describe("SecondBrainRoute", () => {
  it("loads the source snapshot, saves a local draft with the current revision, then renders the server-authoritative snapshot", async () => {
    const user = userEvent.setup();
    const client = clientHarness({
      snapshots: [
        { snapshot: snapshot("Source project"), revision: "source-revision", correlationId: "load-1" },
        { snapshot: snapshot("Saved by Brain Core"), revision: "saved-revision", correlationId: "load-2" },
      ],
    });
    render(<SecondBrainRoute client={client} />);

    expect(await screen.findByText("Source project")).toBeInTheDocument();
    expect(screen.getByText("Revision: source-revision")).toBeInTheDocument();

    await user.clear(screen.getByLabelText("Project name"));
    await user.type(screen.getByLabelText("Project name"), "Local draft");
    await user.click(screen.getByRole("button", { name: "Save project" }));

    await waitFor(() =>
      expect(client.saveProject).toHaveBeenCalledWith(
        expect.objectContaining({ id: "project-source", name: "Local draft" }),
        "source-revision",
      ),
    );
    expect(await screen.findByText("Saved by Brain Core")).toBeInTheDocument();
    expect(screen.getByText("Revision: saved-revision")).toBeInTheDocument();
  });

  it("retains the last source state when a typed save failure occurs", async () => {
    const user = userEvent.setup();
    const client = clientHarness({
      saveProject: async () => {
        throw new BrainClientError("Revision changed elsewhere", "REVISION_CONFLICT", "save-error-1");
      },
    });
    render(<SecondBrainRoute client={client} />);

    expect(await screen.findByText("Source project")).toBeInTheDocument();
    await user.clear(screen.getByLabelText("Project name"));
    await user.type(screen.getByLabelText("Project name"), "Unsaved draft");
    await user.click(screen.getByRole("button", { name: "Save project" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("REVISION_CONFLICT: Revision changed elsewhere");
    expect(screen.getByText("Source project")).toBeInTheDocument();
    expect(client.snapshot).toHaveBeenCalledTimes(1);
  });

  it("reports typed load failure without fabricating a dashboard", async () => {
    const client = {
      snapshot: vi.fn(async () => {
        throw new BrainClientError("Index must be rebuilt", "INDEX_STALE", "load-error-1");
      }),
      saveProject: vi.fn(),
    };
    render(<SecondBrainRoute client={client} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("INDEX_STALE: Index must be rebuilt");
    expect(screen.queryByText("Source project")).not.toBeInTheDocument();
  });
});
