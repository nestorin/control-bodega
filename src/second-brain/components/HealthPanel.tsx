interface HealthPanelProps {
  index: "ready" | "stale";
  sourceErrorCount?: number;
}

export function HealthPanel({ index, sourceErrorCount = 0 }: HealthPanelProps) {
  const isReady = index === "ready";
  return (
    <section
      aria-label="Brain Core health"
      className="rounded-xl border border-slate-700 bg-slate-900 p-4"
    >
      <p className="text-sm font-medium text-slate-300">Brain Core index</p>
      <p
        className={
          isReady ? "mt-1 font-semibold text-emerald-300" : "mt-1 font-semibold text-amber-300"
        }
      >
        {isReady
          ? "Ready — source-derived view"
          : sourceErrorCount > 0
            ? `${sourceErrorCount} source validation ${sourceErrorCount === 1 ? "error blocks" : "errors block"} safe metrics`
            : "Stale — rebuild required before relying on metrics"}
      </p>
    </section>
  );
}
