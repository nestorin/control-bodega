import type { ActivityRecord, DependencyRecord } from "../../api/client";

interface DependencyGraphProps {
  activities: ActivityRecord[];
  dependencies: DependencyRecord[];
}

export function DependencyGraph({ activities, dependencies }: DependencyGraphProps) {
  const labelFor = (id: string) =>
    activities.find((activity) => activity.id === id)?.title ?? "Unknown activity";
  return (
    <section
      aria-labelledby="dependency-graph-title"
      className="rounded-xl border border-slate-700 bg-slate-900 p-5"
    >
      <h2 id="dependency-graph-title" className="text-lg font-semibold">
        Dependency graph
      </h2>
      <ul className="mt-4 space-y-2 text-sm text-slate-200">
        {dependencies.map((dependency) => (
          <li key={dependency.id} className="rounded-md bg-slate-800 px-3 py-2">
            {labelFor(dependency.sourceId)} → {labelFor(dependency.targetId)}{" "}
            <span className="text-slate-400">({dependency.kind})</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
