import type { ActivityRecord, DependencyRecord } from "../../api/client";

interface ActivityBoardProps {
  activities: ActivityRecord[];
  dependencies: DependencyRecord[];
}

export function ActivityBoard({ activities, dependencies }: ActivityBoardProps) {
  const titleFor = (id: string) =>
    activities.find((activity) => activity.id === id)?.title ?? "Unknown activity";
  const blockersFor = (activityId: string) =>
    dependencies.filter((edge) => edge.kind === "blocking" && edge.targetId === activityId);

  return (
    <section
      aria-labelledby="activity-board-title"
      className="rounded-xl border border-slate-700 bg-slate-900 p-5"
    >
      <h2 id="activity-board-title" className="text-lg font-semibold">
        Activity board
      </h2>
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        {activities.map((activity) => {
          const blockers = blockersFor(activity.id);
          return (
            <article key={activity.id} className="rounded-lg border border-slate-700 p-3">
              <h3 className="font-medium">{activity.title}</h3>
              <p className="mt-2 text-sm font-semibold text-cyan-200">
                {activity.status === "ready" ? "Ready" : activity.status}
              </p>
              {blockers.length > 0 && (
                <p className="mt-2 text-sm text-amber-200">
                  Blocked by: {blockers.map((blocker) => titleFor(blocker.sourceId)).join(", ")}
                </p>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
