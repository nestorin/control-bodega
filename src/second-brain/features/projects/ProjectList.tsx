import type { ProjectRecord } from "../../api/client";

interface ProjectListProps {
  projects: ProjectRecord[];
  selectedId?: string;
  onSelect: (id: string) => void;
}

export function ProjectList({ projects, selectedId, onSelect }: ProjectListProps) {
  return (
    <section
      aria-labelledby="project-list-title"
      className="rounded-xl border border-slate-700 bg-slate-900 p-5"
    >
      <div className="mb-4 flex items-baseline justify-between">
        <h2 id="project-list-title" className="text-lg font-semibold">
          Projects
        </h2>
        <span className="text-sm text-slate-400">{projects.length} total</span>
      </div>
      <ul className="space-y-2">
        {projects.map((project) => (
          <li key={project.id}>
            <button
              type="button"
              onClick={() => onSelect(project.id)}
              aria-pressed={project.id === selectedId}
              className="w-full rounded-lg border border-slate-700 px-3 py-3 text-left transition hover:border-cyan-400 aria-[pressed=true]:border-cyan-300 aria-[pressed=true]:bg-slate-800"
            >
              <span className="block font-medium">{project.name}</span>
              <span className="mt-1 block text-sm text-slate-400">
                {project.status} · {project.priority} priority
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
