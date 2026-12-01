import type { CapabilityRecord } from "../../api/client";

export function CapabilityPanel({ capabilities }: { capabilities: CapabilityRecord[] }) {
  return (
    <section
      aria-labelledby="capability-title"
      className="rounded-xl border border-slate-700 bg-slate-900 p-5"
    >
      <h2 id="capability-title" className="text-lg font-semibold">
        Capability provenance
      </h2>
      <p className="mt-1 text-sm text-slate-400">
        Unavailable capabilities are reported, never simulated.
      </p>
      <ul className="mt-4 space-y-3">
        {capabilities.map((capability) => (
          <li key={capability.id} className="rounded-md bg-slate-800 px-3 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">{capability.provider}</span>
              <span className="text-sm text-cyan-200">{capability.health}</span>
            </div>
            <p className="mt-2 text-sm text-slate-300">{capability.source}</p>
            <p className="mt-1 text-sm text-slate-400">
              Auth: {capability.authState} · Read: {capability.readScopes.join(", ") || "none"} ·
              Write: {capability.writeScopes.join(", ") || "none"}
            </p>
          </li>
        ))}
      </ul>
      <div
        role="status"
        className="mt-4 rounded-md border border-amber-400/40 bg-amber-200/10 p-3 text-sm text-amber-100"
      >
        <strong>No matching connector is available</strong>
        <br />
        This view cannot perform unsupported operations or external writes.
      </div>
    </section>
  );
}
