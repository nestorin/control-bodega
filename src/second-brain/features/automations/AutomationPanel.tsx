import type { AutomationRecord } from "../../api/client";

export function AutomationPanel({ automations }: { automations: AutomationRecord[] }) {
  return (
    <section
      aria-label="Automations"
      className="rounded-xl border border-slate-700 bg-slate-900 p-5"
    >
      <h2 className="text-lg font-semibold">Automations</h2>
      <p className="mt-1 text-sm text-slate-400">
        Policies and run history; no calendar-equivalence is implied.
      </p>
      <ul className="mt-4 space-y-3">
        {automations.map((automation) => (
          <li key={automation.id} className="rounded-md bg-slate-800 px-3 py-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">{automation.name}</span>
              <span
                className={
                  automation.enabled ? "text-sm text-emerald-300" : "text-sm text-slate-400"
                }
              >
                {automation.enabled ? "Enabled" : "Disabled"}
              </span>
            </div>
            <p className="mt-2 text-sm text-slate-300">
              {automation.schedule} · {automation.retryPolicy}
            </p>
            <p className="mt-1 text-sm text-slate-400">
              Last: {automation.lastRun} · Next: {automation.nextRun}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
