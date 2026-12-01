import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SecondBrainDashboard } from "./SecondBrainDashboard";
import type { BrainSnapshot } from "./api/client";

const snapshot: BrainSnapshot = {
  health: { index: "ready" },
  projects: [
    {
      id: "project-website",
      name: "Launch the local dashboard",
      owner: "Marta",
      status: "active",
      priority: "high",
      deadline: "2026-12-10",
      nextReviewAt: "2026-12-02",
      outcome: "A trustworthy view of local work",
    },
  ],
  activities: [
    {
      id: "activity-schema",
      projectId: "project-website",
      title: "Confirm project schema",
      status: "completed",
      evidence: "schema-check.md",
    },
    {
      id: "activity-dashboard",
      projectId: "project-website",
      title: "Build dashboard",
      status: "ready",
    },
    {
      id: "activity-qa",
      projectId: "project-website",
      title: "Run acceptance review",
      status: "blocked",
    },
  ],
  dependencies: [
    { id: "edge-1", sourceId: "activity-schema", targetId: "activity-qa", kind: "blocking" },
  ],
  metrics: {
    activeProjects: 1,
    readyActivities: 1,
    blockedActivities: 1,
    overdueActivities: 0,
    completedActivities: 1,
    cancelledActivities: 0,
  },
  calendarItems: [{ id: "calendar-1", title: "Review project scope", startsAt: "09:00" }],
  automations: [
    {
      id: "automation-1",
      name: "Refresh local index",
      enabled: true,
      schedule: "Daily at 08:00",
      retryPolicy: "Retry once",
      lastRun: "Succeeded today",
      nextRun: "Tomorrow at 08:00",
    },
  ],
  capabilities: [
    {
      id: "local-index",
      provider: "Brain Core",
      source: "local capability registry",
      authState: "not_required",
      readScopes: ["projects:read"],
      writeScopes: [],
      operations: ["read"],
      health: "ready",
    },
  ],
};

describe("SecondBrainDashboard", () => {
  it("creates a ficha through the supplied client and exposes source-derived metrics", async () => {
    const user = userEvent.setup();
    const onSaveProject = vi.fn().mockResolvedValue(undefined);
    render(<SecondBrainDashboard snapshot={snapshot} onSaveProject={onSaveProject} />);

    expect(screen.getByText("Launch the local dashboard")).toBeInTheDocument();
    expect(screen.getByText("1 active project")).toBeInTheDocument();
    expect(screen.getByText("1 ready activity")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "New project" }));
    await user.type(screen.getByLabelText("Project name"), "Document local recovery");
    await user.type(screen.getByLabelText("Outcome"), "A tested recovery path");
    await user.click(screen.getByRole("button", { name: "Save project" }));

    expect(onSaveProject).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Document local recovery",
        outcome: "A tested recovery path",
        status: "planned",
      }),
    );
    expect(await screen.findByText("Document local recovery")).toBeInTheDocument();
  });

  it("keeps ready, blocked, and dependency state visible without treating a related edge as blocking", () => {
    render(<SecondBrainDashboard snapshot={snapshot} onSaveProject={vi.fn()} />);

    expect(screen.getByText("Build dashboard")).toBeInTheDocument();
    expect(screen.getByText("Ready")).toBeInTheDocument();
    expect(screen.getByText("Run acceptance review")).toBeInTheDocument();
    expect(screen.getByText("Blocked by: Confirm project schema")).toBeInTheDocument();
    expect(screen.getByText("Confirm project schema → Run acceptance review")).toBeInTheDocument();
  });

  it("separates a calendar commitment from automation policy and reports unavailable capability truthfully", () => {
    render(<SecondBrainDashboard snapshot={snapshot} onSaveProject={vi.fn()} />);

    expect(screen.getByRole("region", { name: "Calendar commitments" })).toHaveTextContent(
      "Review project scope",
    );
    expect(screen.getByRole("region", { name: "Automations" })).toHaveTextContent(
      "Refresh local index",
    );
    expect(screen.getByText("No matching connector is available")).toBeInTheDocument();
    expect(screen.getByText("local capability registry")).toBeInTheDocument();
  });

  it("reports source validation errors as a non-ready health state", () => {
    render(
      <SecondBrainDashboard
        snapshot={{ ...snapshot, health: { index: "stale", sourceErrorCount: 1 } }}
        onSaveProject={vi.fn()}
      />,
    );

    expect(screen.getByRole("region", { name: "Brain Core health" })).toHaveTextContent(
      "1 source validation error blocks safe metrics",
    );
  });
});
