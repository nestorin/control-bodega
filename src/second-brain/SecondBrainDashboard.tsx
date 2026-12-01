import { useEffect, useMemo, useState } from "react";
import type { BrainSnapshot, ProjectRecord } from "./api/client";
import { AppShell } from "./components/AppShell";
import { HealthPanel } from "./components/HealthPanel";
import { ActivityBoard } from "./features/activities/ActivityBoard";
import { DependencyGraph } from "./features/activities/DependencyGraph";
import { AutomationPanel } from "./features/automations/AutomationPanel";
import { CalendarPanel } from "./features/calendar/CalendarPanel";
import { CapabilityPanel } from "./features/capabilities/CapabilityPanel";
import { ProjectFicha } from "./features/projects/ProjectFicha";
import { ProjectList } from "./features/projects/ProjectList";

interface SecondBrainDashboardProps {
  snapshot: BrainSnapshot;
  onSaveProject: (project: ProjectRecord) => Promise<void> | void;
}

export function SecondBrainDashboard({ snapshot, onSaveProject }: SecondBrainDashboardProps) {
  const [projects, setProjects] = useState(snapshot.projects);
  const [selectedId, setSelectedId] = useState(snapshot.projects[0]?.id);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    setProjects(snapshot.projects);
    setSelectedId((current) =>
      snapshot.projects.some((project) => project.id === current) ? current : snapshot.projects[0]?.id,
    );
  }, [snapshot.projects]);
  const selectedProject = projects.find((project) => project.id === selectedId);
  const metrics = useMemo(
    () => ({
      active: projects.filter((project) => project.status === "active").length,
      ready: snapshot.activities.filter((activity) => activity.status === "ready").length,
      blocked: snapshot.activities.filter((activity) => activity.status === "blocked").length,
    }),
    [projects, snapshot.activities],
  );

  const saveProject = async (project: ProjectRecord) => {
    try {
      await onSaveProject(project);
      setProjects((current) =>
        current.some((item) => item.id === project.id)
          ? current.map((item) => (item.id === project.id ? project : item))
          : [...current, project],
      );
      setSelectedId(project.id);
      setCreating(false);
    } catch {
      // The route shows the typed failure and preserves the unsaved form draft.
    }
  };

  return (
    <AppShell>
      <div className="grid gap-4 md:grid-cols-4">
        <Metric label="active project" value={metrics.active} />
        <Metric label="ready activity" value={metrics.ready} />
        <Metric label="blocked activity" value={metrics.blocked} />
        <HealthPanel {...snapshot.health} />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)]">
        <ProjectList
          projects={projects}
          selectedId={selectedId}
          onSelect={(id) => {
            setSelectedId(id);
            setCreating(false);
          }}
        />
        <div>
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="mb-3 rounded-md border border-cyan-300 px-4 py-2 text-sm font-semibold text-cyan-100"
          >
            New project
          </button>
          <ProjectFicha
            key={creating ? "new" : selectedProject?.id}
            project={creating ? undefined : selectedProject}
            onSave={saveProject}
          />
        </div>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <ActivityBoard activities={snapshot.activities} dependencies={snapshot.dependencies} />
        <DependencyGraph activities={snapshot.activities} dependencies={snapshot.dependencies} />
        <CalendarPanel items={snapshot.calendarItems} />
        <AutomationPanel automations={snapshot.automations} />
        <div className="lg:col-span-2">
          <CapabilityPanel capabilities={snapshot.capabilities} />
        </div>
      </div>
    </AppShell>
  );
}

function Metric({ label, value }: { label: string; value: number }) {
  return (
    <section className="rounded-xl border border-slate-700 bg-slate-900 p-4">
      <p className="text-2xl font-bold text-cyan-200">
        {value} {label}
        {value === 1 ? "" : "s"}
      </p>
      <p className="mt-1 text-sm text-slate-400">Observed from the local read model</p>
    </section>
  );
}
