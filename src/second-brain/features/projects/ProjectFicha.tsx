import { useState, type FormEvent } from "react";
import type { ProjectRecord } from "../../api/client";

interface ProjectFichaProps {
  project?: ProjectRecord;
  onSave: (project: ProjectRecord) => Promise<void> | void;
}

const newProject = (): ProjectRecord => ({
  id: `project-${crypto.randomUUID()}`,
  name: "",
  owner: "Local owner",
  status: "planned",
  priority: "medium",
  outcome: "",
});

export function ProjectFicha({ project, onSave }: ProjectFichaProps) {
  const [draft, setDraft] = useState<ProjectRecord>(project ?? newProject);
  const [saving, setSaving] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true);
    try {
      await onSave(draft);
      if (!project) setDraft(newProject());
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      aria-labelledby="project-ficha-title"
      className="rounded-xl border border-slate-700 bg-slate-900 p-5"
    >
      <h2 id="project-ficha-title" className="text-lg font-semibold">
        {project ? "Project ficha" : "New project ficha"}
      </h2>
      <form className="mt-4 grid gap-4" onSubmit={submit}>
        <label className="grid gap-1 text-sm font-medium">
          Project name
          <input
            value={draft.name}
            required
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            className="rounded-md border border-slate-600 bg-slate-950 px-3 py-2"
          />
        </label>
        <label className="grid gap-1 text-sm font-medium">
          Outcome
          <textarea
            value={draft.outcome}
            required
            onChange={(event) => setDraft({ ...draft, outcome: event.target.value })}
            className="min-h-20 rounded-md border border-slate-600 bg-slate-950 px-3 py-2"
          />
        </label>
        <button
          type="submit"
          disabled={saving}
          className="rounded-md bg-cyan-300 px-4 py-2 font-semibold text-slate-950 disabled:opacity-60"
        >
          {saving ? "Saving…" : "Save project"}
        </button>
      </form>
      {project && (
        <p className="mt-4 text-sm text-slate-300">
          Next review: {project.nextReviewAt ?? "Not scheduled"}
        </p>
      )}
    </section>
  );
}
