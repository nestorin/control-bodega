import { useState } from "react";
import { SecondBrainDashboard } from "./SecondBrainDashboard";
import type { BrainSnapshot } from "./api/client";

const fixtureProjectId = "project-fixture";
const captureActivityId = "activity-capture";
const verifyActivityId = "activity-verify";
const dependencyId = "dependency-capture-before-verify";

const emptyFixture = (): BrainSnapshot => ({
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
  capabilities: [
    {
      id: "fixture-brain-core",
      provider: "Fixture Brain Core",
      source: "in-memory fixture route",
      authState: "not_required",
      readScopes: ["fixtures:read"],
      writeScopes: [],
      operations: ["read"],
      health: "ready",
    },
  ],
});

/**
 * A hermetic browser fixture for the acceptance flow. It deliberately holds
 * data in React state only: production routes continue to use their existing
 * authentication and persistence boundaries.
 */
export function SecondBrainFixtureRoute() {
  const [snapshot, setSnapshot] = useState<BrainSnapshot>(emptyFixture);
  const hasActivities = snapshot.activities.length > 0;
  const hasDependency = snapshot.dependencies.length > 0;

  const addActivities = () => {
    setSnapshot((current) => ({
      ...current,
      activities: [
        {
          id: captureActivityId,
          projectId: fixtureProjectId,
          title: "Capture fixture evidence",
          status: "ready",
        },
        {
          id: verifyActivityId,
          projectId: fixtureProjectId,
          title: "Run recovery verification",
          status: "blocked",
        },
      ],
    }));
  };

  const addDependency = () => {
    setSnapshot((current) => ({
      ...current,
      dependencies: [
        {
          id: dependencyId,
          sourceId: captureActivityId,
          targetId: verifyActivityId,
          kind: "blocking",
        },
      ],
    }));
  };

  const completePredecessor = () => {
    setSnapshot((current) => ({
      ...current,
      activities: current.activities.map((activity) => {
        if (activity.id === captureActivityId) {
          return { ...activity, status: "completed", evidence: "fixture-proof.md" };
        }
        if (activity.id === verifyActivityId) {
          return { ...activity, status: "ready" };
        }
        return activity;
      }),
    }));
  };

  return (
    <main data-testid="second-brain-fixture-route">
      <p className="sr-only" role="status">
        Fixture-only data. No external service or persistent state is used.
      </p>
      <div className="mx-auto flex max-w-7xl flex-wrap gap-3 px-4 pt-4">
        <button type="button" onClick={addActivities} disabled={hasActivities}>
          Add fixture activities
        </button>
        <button type="button" onClick={addDependency} disabled={!hasActivities || hasDependency}>
          Add blocking dependency
        </button>
        <button type="button" onClick={completePredecessor} disabled={!hasDependency}>
          Complete fixture predecessor
        </button>
      </div>
      <SecondBrainDashboard snapshot={snapshot} onSaveProject={() => undefined} />
    </main>
  );
}
